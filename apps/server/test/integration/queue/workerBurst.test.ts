// F-78's burst through a running general worker (platform LLD A-549): a backlog drains without the
// 2 s wait between jobs, and an idle queue still answers within one poll. TP-6.18 (a), (b) and the
// boss.work options of (c); createPgBoss's per-mode options are in test/unit/queue/createPgBoss.test.ts.
// The real clock; the handler records each job's payload and finish time and takes about 10 ms.
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_JOBS, jobRows, registryOf, waitFor, type JobHandler } from "../../support/jobs.js";
import { buildWorkerContainer, type BuiltWorker } from "../../support/worker.js";
import { startWorkers } from "../../../src/platform/queue/workers.js";

// A-226: the worker writes a heartbeat file of its own.
const heartbeatDir = mkdtempSync(path.join(tmpdir(), "budmon-burst-heartbeat-"));

describe("TP-6.18: a general worker drains a backlog in a burst (F-77, F-78, A-549)", () => {
  let built: BuiltWorker;
  let stop: (() => Promise<void>) | undefined;
  /** The options of each boss.work call for the test queue. */
  let workOptions: unknown[] = [];
  /** Each finished job: its payload's n and when it finished (epoch ms). */
  const finished: { n: number; at: number }[] = [];

  beforeAll(async () => {
    built = await buildWorkerContainer("general", { registry: registryOf([TEST_JOBS.ok]) });
    const boss = built.container.queueBoss ?? built.container.boss;
    const workSpy = vi.spyOn(boss, "work");
    const handlers = new Map<string, JobHandler>([
      [
        TEST_JOBS.ok.name,
        async (payload) => {
          await sleep(10);
          finished.push({ n: (payload as { n: number }).n, at: Date.now() });
          return null;
        },
      ],
    ]);
    const w = await startWorkers(built.container, handlers, {
      heartbeatPath: path.join(heartbeatDir, "heartbeat"),
    });
    stop = () => w.stop();
    workOptions = workSpy.mock.calls
      .filter((args) => args[0] === TEST_JOBS.ok.name)
      .map((args) => args[1] as unknown);
  }, 60_000);

  afterAll(async () => {
    await stop?.();
    await built.close();
    rmSync(heartbeatDir, { recursive: true, force: true });
  });

  const enqueue = (n: number) =>
    built.container.queue.enqueue(built.container.database.handle, TEST_JOBS.ok, { n });

  it("TP-6.18 (c): boss.work is called with burstWhenReadyExceeds 1, batchSize 1 and pollingIntervalSeconds 2", () => {
    expect(workOptions).toHaveLength(1);
    expect(workOptions[0]).toMatchObject({
      burstWhenReadyExceeds: 1,
      batchSize: 1,
      pollingIntervalSeconds: 2,
    });
  });

  it("TP-6.18 (a): 10 jobs enqueued at once all complete within 10 s (about 18 s at one per 2 s), each exactly once", async () => {
    const start = Date.now();
    const ns = Array.from({ length: 10 }, (_, i) => i + 1);

    for (const n of ns) await enqueue(n);
    await waitFor(() => Promise.resolve(finished.length >= 10), 40_000, "10 jobs to finish");

    const last = Math.max(...finished.map((f) => f.at));
    expect(last - start).toBeLessThan(10_000);
    expect(finished.map((f) => f.n).sort((a, b) => a - b)).toEqual(ns);
    const rows = await jobRows(built.container.database, TEST_JOBS.ok.name);
    expect(rows.filter((r) => r.state === "completed")).toHaveLength(10);
  }, 60_000);

  it("TP-6.18 (b): after the queue has been idle 5 s, a single job completes within 3 s", async () => {
    const pending = async () =>
      (await jobRows(built.container.database, TEST_JOBS.ok.name)).some((r) =>
        ["created", "retry", "active"].includes(r.state),
      );
    await waitFor(async () => !(await pending()), 40_000, "the queue to be idle");
    await sleep(5_000);
    const before = finished.length;
    const start = Date.now();

    await enqueue(11);
    await waitFor(
      () => Promise.resolve(finished.length > before),
      20_000,
      "the single job to finish",
    );

    const done = finished.find((f) => f.n === 11);
    expect((done?.at ?? Number.POSITIVE_INFINITY) - start).toBeLessThan(3_000);
    expect(finished.filter((f) => f.n === 11)).toHaveLength(1);
  }, 60_000);
});
