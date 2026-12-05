// F-78's burst from full batches through a running general worker (platform LLD A-550, A-551): a backlog on
// a batchSize-10 queue drains at the handler's speed; a batchSize-1 queue still waits the 2 s poll.
// TP-6.18 (a) to (d) and the boss.work options of (e); createPgBoss's options are
// test/unit/queue/createPgBoss.test.ts, defineJob's batchSize test/unit/queue/jobs.test.ts.
// The real clock; the handlers record each job's payload and finish time and take about 10 ms.
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_JOBS, jobRows, registryOf, waitFor, type JobHandler } from "../../support/jobs.js";
import { buildWorkerContainer, type BuiltWorker } from "../../support/worker.js";
import { withTransaction } from "../../../src/platform/db/transaction.js";
import { startWorkers } from "../../../src/platform/queue/workers.js";

// A-226: the worker writes a heartbeat file of its own.
const heartbeatDir = mkdtempSync(path.join(tmpdir(), "budmon-burst-heartbeat-"));

/** Payloads of this value make the burst handler throw (TP-6.18 (d)). */
const THROWS = 202;

describe("TP-6.18: a general worker drains a backlog from full batches (F-70, F-77, F-78, A-550)", () => {
  let built: BuiltWorker;
  let stop: (() => Promise<void>) | undefined;
  /** The options of each boss.work call, by queue name. */
  const workOptions = new Map<string, unknown[]>();
  /** Each job a handler finished: its queue, payload's n and when (epoch ms). */
  const finished: { queue: string; n: number; at: number }[] = [];

  const recording =
    (queue: string): JobHandler =>
    async (payload) => {
      await sleep(10);
      const n = (payload as { n: number }).n;
      if (n === THROWS) throw new Error("planned failure");
      finished.push({ queue, n, at: Date.now() });
      return null;
    };

  beforeAll(async () => {
    built = await buildWorkerContainer("general", {
      registry: registryOf([TEST_JOBS.burst, TEST_JOBS.single]),
    });
    const boss = built.container.queueBoss ?? built.container.boss;
    const workSpy = vi.spyOn(boss, "work");
    const handlers = new Map<string, JobHandler>([
      [TEST_JOBS.burst.name, recording(TEST_JOBS.burst.name)],
      [TEST_JOBS.single.name, recording(TEST_JOBS.single.name)],
    ]);
    const w = await startWorkers(built.container, handlers, {
      heartbeatPath: path.join(heartbeatDir, "heartbeat"),
    });
    stop = () => w.stop();
    for (const args of workSpy.mock.calls) {
      const name = args[0];
      workOptions.set(name, [...(workOptions.get(name) ?? []), args[1]]);
    }
  }, 60_000);

  afterAll(async () => {
    await stop?.();
    await built.close();
    rmSync(heartbeatDir, { recursive: true, force: true });
  });

  /**
   * Enqueues one job per n, one statement each, so created_on (pg-boss's fetch order) follows `ns`.
   * `together` sends them in one transaction instead, so one fetch sees them all (created_on equal).
   */
  async function enqueue(
    queue: typeof TEST_JOBS.burst,
    ns: readonly number[],
    together = false,
  ): Promise<(string | null)[]> {
    const c = built.container;
    if (together) {
      return withTransaction(c.database, async (tx) => {
        const ids: (string | null)[] = [];
        for (const n of ns) ids.push(await c.queue.enqueue(tx, queue, { n }));
        return ids;
      });
    }
    const ids: (string | null)[] = [];
    for (const n of ns) ids.push(await c.queue.enqueue(c.database.handle, queue, { n }));
    return ids;
  }

  const finishedOn = (queue: string, ns: readonly number[]) =>
    finished.filter((f) => f.queue === queue && ns.includes(f.n));

  /** Waits until no job of `queue` is waiting or running. */
  async function idle(queue: string): Promise<void> {
    await waitFor(
      async () =>
        !(await jobRows(built.container.database, queue)).some((r) =>
          ["created", "active"].includes(r.state),
        ),
      40_000,
      `${queue} to be idle`,
    );
  }

  async function stateOf(id: string): Promise<{ state: string; retryCount: number }> {
    const { rows } = await built.container.database.handle.executeSql(
      "SELECT state::text AS state, retry_count FROM pgboss.job WHERE id = $1",
      [id],
    );
    return { state: String(rows[0]?.["state"]), retryCount: Number(rows[0]?.["retry_count"]) };
  }

  it("TP-6.18 (e): boss.work for burst gets batchSize 10, for single batchSize 1; both burstWhenBatchFull true and pollingIntervalSeconds 2; no burstWhenReadyExceeds", () => {
    const burst = workOptions.get(TEST_JOBS.burst.name) ?? [];
    const single = workOptions.get(TEST_JOBS.single.name) ?? [];

    expect(burst).toHaveLength(1);
    expect(single).toHaveLength(1);
    expect(burst[0]).toMatchObject({
      batchSize: 10,
      burstWhenBatchFull: true,
      pollingIntervalSeconds: 2,
    });
    expect(single[0]).toMatchObject({
      batchSize: 1,
      burstWhenBatchFull: true,
      pollingIntervalSeconds: 2,
    });
    expect(burst[0]).not.toHaveProperty("burstWhenReadyExceeds");
    expect(single[0]).not.toHaveProperty("burstWhenReadyExceeds");
  });

  it("TP-6.18 (a): 10 jobs on burst enqueued at once all complete within 3 s (about 18 s at one per 2 s), each exactly once, in creation order", async () => {
    const ns = Array.from({ length: 10 }, (_, i) => i + 1);
    const start = Date.now();

    const ids = await enqueue(TEST_JOBS.burst, ns);
    await waitFor(
      () => Promise.resolve(finishedOn(TEST_JOBS.burst.name, ns).length >= 10),
      40_000,
      "10 jobs to finish",
    );

    const done = finishedOn(TEST_JOBS.burst.name, ns);
    expect(Math.max(...done.map((f) => f.at)) - start).toBeLessThan(3_000);
    expect(done.map((f) => f.n)).toEqual(ns);
    for (const id of ids) expect((await stateOf(id ?? "")).state).toBe("completed");
  }, 60_000);

  it("TP-6.18 (b): after burst has been idle 3 s, a single job on it completes within 3 s", async () => {
    await idle(TEST_JOBS.burst.name);
    await sleep(3_000);
    const start = Date.now();

    await enqueue(TEST_JOBS.burst, [11]);
    await waitFor(
      () => Promise.resolve(finishedOn(TEST_JOBS.burst.name, [11]).length > 0),
      20_000,
      "the single job to finish",
    );

    const done = finishedOn(TEST_JOBS.burst.name, [11]);
    expect(done).toHaveLength(1);
    expect((done[0]?.at ?? Number.POSITIVE_INFINITY) - start).toBeLessThan(3_000);
  }, 60_000);

  it("TP-6.18 (c): 3 jobs on single (batchSize 1) finish at least 1.5 s apart", async () => {
    const ns = [31, 32, 33];

    await enqueue(TEST_JOBS.single, ns);
    await waitFor(
      () => Promise.resolve(finishedOn(TEST_JOBS.single.name, ns).length >= 3),
      40_000,
      "3 single jobs to finish",
    );

    const at = finishedOn(TEST_JOBS.single.name, ns)
      .map((f) => f.at)
      .sort((a, b) => a - b);
    expect(at).toHaveLength(3);
    expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(1_500);
    expect((at[2] ?? 0) - (at[1] ?? 0)).toBeGreaterThanOrEqual(1_500);
  }, 60_000);

  it("TP-6.18 (d): a batch of 3 on burst whose second throws → the first and third completed, the second in retry with retry_count 0 (A-551)", async () => {
    await idle(TEST_JOBS.burst.name);
    const ns = [201, THROWS, 203];

    const [first, second, third] = await enqueue(TEST_JOBS.burst, ns, true);
    await waitFor(
      async () => (await stateOf(second ?? "")).state === "retry",
      20_000,
      "the second job to be retried",
    );
    await waitFor(
      () => Promise.resolve(finishedOn(TEST_JOBS.burst.name, [201, 203]).length >= 2),
      20_000,
      "the first and third to finish",
    );

    expect((await stateOf(first ?? "")).state).toBe("completed");
    expect((await stateOf(third ?? "")).state).toBe("completed");
    // A-551: pg-boss counts the retry when it claims the job again, so 0 until then.
    expect(await stateOf(second ?? "")).toEqual({ state: "retry", retryCount: 0 });
    // Enqueued in one transaction, so created_on ties and A-551's id tie-break is random: no order check.
    const done = finishedOn(TEST_JOBS.burst.name, ns).map((f) => f.n);
    expect(done.sort((a, b) => a - b)).toEqual([201, 203]);
  }, 60_000);
});
