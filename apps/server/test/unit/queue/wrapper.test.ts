// F-76 wrapHandler and JobFailure, with fake jobs. Extra cases TP-6.21x (TP-6.7 and TP-6.17 check
// the same through a running worker). A-297: one disposition per job (perJobResults). IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
//
// A job here is pg-boss's work-handler item with metadata: { id, name, data, retryCount,
// createdOn }. The attempt is taken to be retryCount + 1 (see the open question in the report).
import { fixedClock } from "@budmon/shared";
import { CANARIES, scanForCanaries } from "@budmon/test-support";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BudmonError } from "../../../src/platform/errors/BudmonError.js";
import { observed } from "../../support/api.js";
import { type JobDefinition } from "../../support/jobs.js";
import { JobFailure, wrapHandler } from "../../../src/platform/queue/wrapper.js";

const DEF: JobDefinition<{ n: number }> = {
  name: "test.wrapped",
  role: "general",
  payload: z.object({ n: z.number().int() }),
  retryLimit: 1,
  retryDelaySeconds: 0,
  retryBackoff: false,
  expireInSeconds: 900,
  policy: "standard",
  batchSize: 1,
};

type WorkJob = Parameters<ReturnType<typeof wrapHandler>>[0][number];

function fakeJob(data: unknown, retryCount = 0): WorkJob {
  return {
    id: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
    data: data as WorkJob["data"],
    retryCount,
    createdOn: new Date("2026-10-09T12:00:00Z"),
  };
}

function wrapped(
  handler: (payload: { n: number }) => Promise<unknown>,
  def: JobDefinition<{ n: number }> = DEF,
) {
  const obs = observed();
  const run = wrapHandler(def, handler, {
    logger: obs.overrides.logger,
    metrics: obs.metrics,
    reporter: obs.reporter,
    clock: fixedClock("2026-10-09T12:00:05Z"),
  });
  return { run, obs };
}

/** A-297: the one job's disposition, with its output when it has one. */
async function dispositionOf(
  results: Promise<{ id: string; status: string; output?: Error }[]>,
): Promise<{ id: string; status: string; output?: Error }> {
  const all = await results;
  expect(all).toHaveLength(1);
  const [only] = all;
  if (only === undefined) throw new Error("no disposition");
  return only;
}

/** A failed or dead-lettered job's stored output (a JobFailure). */
async function failureOf(
  results: Promise<{ id: string; status: string; output?: Error }[]>,
  status: "failed" | "deadletter" = "failed",
): Promise<Error> {
  const d = await dispositionOf(results);
  expect(d.status).toBe(status);
  if (d.output === undefined) throw new Error("no output");
  return d.output;
}

async function counterTotal(obs: ReturnType<typeof observed>, name: string): Promise<number> {
  const metric = (await obs.collect()).get(name);
  return (metric?.dataPoints ?? []).reduce(
    (sum, p) => sum + (typeof p.value === "number" ? p.value : 0),
    0,
  );
}

describe("TP-6.21x: wrapHandler (F-76)", () => {
  it("TP-6.21x: the handler gets the parsed payload and a context; its return value is discarded", async () => {
    const handler = vi.fn(() => Promise.resolve({ secret: CANARIES.token }));
    const { run } = wrapped(handler);

    await expect(run([fakeJob({ n: 3 })])).resolves.toEqual([
      { id: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a0b", status: "completed" },
    ]);

    expect(handler).toHaveBeenCalledTimes(1);
    const [payload, ctx] = handler.mock.calls[0] as unknown as [
      unknown,
      { jobId: string; attempt: number; signal: unknown; logger: unknown },
    ];
    expect(payload).toEqual({ n: 3 });
    expect(ctx.jobId).toBe("0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a0b");
    expect(ctx.attempt).toBe(1);
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
  });

  it("TP-6.21x: a success records jobs_processed_total and job_duration_seconds", async () => {
    const { run, obs } = wrapped(() => Promise.resolve(undefined));

    await run([fakeJob({ n: 1 })]);

    const metrics = await obs.collect();
    expect(metrics.get("jobs_processed_total")?.dataPoints.length).toBeGreaterThan(0);
    expect(metrics.get("job_duration_seconds")?.dataPoints.length).toBeGreaterThan(0);
  });

  it("TP-6.21x: a thrown Error becomes a JobFailure with message 'Error', frames only, no other own properties; job_failed is logged; it's reported", async () => {
    const { run, obs } = wrapped(() =>
      Promise.reject(Object.assign(new Error(CANARIES.message), { payee: CANARIES.payee })),
    );

    const failure = await failureOf(run([fakeJob({ n: 1 })]));

    expect(failure).toBeInstanceOf(JobFailure);
    expect(failure.message).toBe("Error");
    expect(Object.getOwnPropertyNames(failure).sort()).toEqual(["message", "stack"]);
    expect(failure.stack?.startsWith("JobFailure: Error")).toBe(true);
    const lines = obs.capture.records().filter((l) => l["event"] === "job_failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ jobName: DEF.name, attempt: 1, errorClass: "Error" });
    expect(obs.reporter.events).toHaveLength(1);
    expect(
      scanForCanaries(
        [
          { name: "failure", text: `${failure.message}\n${failure.stack ?? ""}` },
          { name: "log", text: obs.capture.text() },
          { name: "report", text: JSON.stringify(obs.reporter.events) },
        ],
        CANARIES,
      ),
    ).toEqual([]);
  });

  it("TP-6.21x: a BudmonError fails with its key and isn't reported", async () => {
    const { run, obs } = wrapped(() =>
      Promise.reject(new BudmonError("CONFLICT", 409, "Conflict")),
    );

    const failure = await failureOf(run([fakeJob({ n: 1 })]));

    expect(failure.message).toBe("CONFLICT");
    expect(obs.reporter.events).toHaveLength(0);
  });

  it("TP-6.21x (A-297): a payload that doesn't parse is dead-lettered on its first attempt without calling the handler, and holds no data", async () => {
    const handler = vi.fn(() => Promise.resolve(undefined));
    const { run, obs } = wrapped(handler);

    const failure = await failureOf(run([fakeJob({ n: CANARIES.payee })]), "deadletter");

    expect(handler).not.toHaveBeenCalled();
    expect(failure.message).toBe("JobPayloadInvalidError");
    expect(failure.message).not.toContain(CANARIES.payee);
    const lines = obs.capture.records().filter((l) => l["event"] === "job_failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ outcome: "dead_lettered" });
    expect(await counterTotal(obs, "jobs_dead_lettered_total")).toBe(1);
    expect(scanForCanaries([{ name: "log", text: obs.capture.text() }], CANARIES)).toEqual([]);
  });

  it("TP-6.21x: the last attempt's failure increments jobs_dead_lettered_total; an earlier one doesn't", async () => {
    const first = wrapped(() => Promise.reject(new Error("x")));
    await failureOf(first.run([fakeJob({ n: 1 }, 0)]));
    expect(await counterTotal(first.obs, "jobs_dead_lettered_total")).toBe(0);

    const last = wrapped(() => Promise.reject(new Error("x")));
    await failureOf(last.run([fakeJob({ n: 1 }, 1)]));
    expect(await counterTotal(last.obs, "jobs_dead_lettered_total")).toBe(1);
  });
});

// ---- TP-6.19 (A-552): settle each job as its handler returns; skip aborted jobs ----

type Settle = (job: { id: string; retryCount: number }) => Promise<void>;

const BATCH_IDS = [
  "0190a0b0-1c2d-7e3f-8a4b-000000000001",
  "0190a0b0-1c2d-7e3f-8a4b-000000000002",
  "0190a0b0-1c2d-7e3f-8a4b-000000000003",
];

/** Three jobs n 1..3, created a second apart (so the wrapper runs them in this order). */
function batchOf3(
  signals: (AbortSignal | undefined)[] = [],
  retryCounts: number[] = [],
): WorkJob[] {
  return BATCH_IDS.map((id, i) => ({
    id,
    data: { n: i + 1 },
    retryCount: retryCounts[i] ?? 0,
    createdOn: new Date(Date.UTC(2026, 9, 9, 12, 0, i)),
    ...(signals[i] === undefined ? {} : { signal: signals[i] }),
  }));
}

function wrappedWithSettle(handler: (payload: { n: number }) => Promise<unknown>, settle?: Settle) {
  const obs = observed();
  const run = wrapHandler(DEF, handler, {
    logger: obs.overrides.logger,
    metrics: obs.metrics,
    reporter: obs.reporter,
    clock: fixedClock("2026-10-09T12:00:05Z"),
    ...(settle === undefined ? {} : { settle }),
  });
  return { run, obs };
}

async function processedTotal(obs: ReturnType<typeof observed>, state: string): Promise<number> {
  const points = (await obs.collect()).get("jobs_processed_total")?.dataPoints ?? [];
  return points
    .filter((p) => (p.attributes as Record<string, unknown>)["job_state"] === state)
    .reduce((sum, p) => sum + (typeof p.value === "number" ? p.value : 0), 0);
}

describe("TP-6.19: wrapHandler's settle and aborted jobs (F-76, A-552)", () => {
  it("TP-6.19 (U-a): three jobs → settle(job) is called for each right after its handler and awaited before the next handler starts; three completed dispositions", async () => {
    const events: string[] = [];
    const settle = vi.fn<Settle>(async (job) => {
      events.push(`settle ${job.id.slice(-1)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`settled ${job.id.slice(-1)}`);
    });
    const { run } = wrappedWithSettle(async ({ n }) => {
      events.push(`start ${String(n)}`);
      await Promise.resolve();
      events.push(`end ${String(n)}`);
    }, settle);

    const results = await run(batchOf3());

    expect(events).toEqual([
      "start 1",
      "end 1",
      "settle 1",
      "settled 1",
      "start 2",
      "end 2",
      "settle 2",
      "settled 2",
      "start 3",
      "end 3",
      "settle 3",
      "settled 3",
    ]);
    expect(settle.mock.calls.map(([job]) => ({ id: job.id, retryCount: job.retryCount }))).toEqual(
      BATCH_IDS.map((id) => ({ id, retryCount: 0 })),
    );
    expect(results).toEqual(BATCH_IDS.map((id) => ({ id, status: "completed" })));
  });

  it("TP-6.19 (U-b): the second job's signal aborted before the batch → jobs 1 and 3 handled and completed; job 2 failed with JobFailure('aborted'), its handler not called, one job_skipped log; no report and no dead-letter count", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const handler = vi.fn<(payload: { n: number }) => Promise<undefined>>(() =>
      Promise.resolve(undefined),
    );
    // Job 2 is on its last attempt (retryCount 1, retryLimit 1): a skip still isn't a dead-letter.
    const { run, obs } = wrappedWithSettle(handler, () => Promise.resolve());

    const results = await run(batchOf3([undefined, aborted.signal], [0, 1, 0]));

    expect(handler.mock.calls.map(([p]) => p.n)).toEqual([1, 3]);
    expect(results.map((r) => ({ id: r.id, status: r.status }))).toEqual([
      { id: BATCH_IDS[0], status: "completed" },
      { id: BATCH_IDS[1], status: "failed" },
      { id: BATCH_IDS[2], status: "completed" },
    ]);
    const output = results[1]?.output;
    expect(output).toBeInstanceOf(JobFailure);
    expect(output?.message).toBe("aborted");
    expect(output?.stack).toBe("JobFailure: aborted");
    const skipped = obs.capture.records().filter((l) => l["event"] === "job_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ level: "info", jobName: DEF.name, attempt: 2 });
    expect(obs.capture.records().filter((l) => l["event"] === "job_failed")).toHaveLength(0);
    expect(obs.reporter.events).toHaveLength(0);
    expect(await counterTotal(obs, "jobs_dead_lettered_total")).toBe(0);
    expect(await processedTotal(obs, "failed")).toBe(1);
    expect(await processedTotal(obs, "completed")).toBe(2);
  });

  it("TP-6.19 (U-c): settle throws for the first job → a job_settle_failed warning; jobs 2 and 3 still handled; all three completed", async () => {
    const settle = vi.fn<Settle>((job) =>
      job.id === BATCH_IDS[0] ? Promise.reject(new Error("connection reset")) : Promise.resolve(),
    );
    const handler = vi.fn<(payload: { n: number }) => Promise<undefined>>(() =>
      Promise.resolve(undefined),
    );
    const { run, obs } = wrappedWithSettle(handler, settle);

    const results = await run(batchOf3());

    const warnings = obs.capture.records().filter((l) => l["event"] === "job_settle_failed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: "warn",
      jobName: DEF.name,
      attempt: 1,
      errorClass: "Error",
    });
    expect(handler.mock.calls.map(([p]) => p.n)).toEqual([1, 2, 3]);
    expect(settle).toHaveBeenCalledTimes(3);
    expect(results).toEqual(BATCH_IDS.map((id) => ({ id, status: "completed" })));
  });

  it("TP-6.19 (U-d): no settle (batch size 1) → the batch runs and completes as before, nothing settled", async () => {
    const settle = vi.fn<Settle>(() => Promise.resolve());
    const handler = vi.fn<(payload: { n: number }) => Promise<undefined>>(() =>
      Promise.resolve(undefined),
    );
    const { run } = wrappedWithSettle(handler);

    const results = await run(batchOf3());

    expect(handler).toHaveBeenCalledTimes(3);
    expect(settle).not.toHaveBeenCalled();
    expect(results).toEqual(BATCH_IDS.map((id) => ({ id, status: "completed" })));
  });

  it("TP-6.19ax: a handler that throws isn't settled (settle completes the job); the others are", async () => {
    const settle = vi.fn<Settle>(() => Promise.resolve());
    const { run } = wrappedWithSettle(
      ({ n }) => (n === 2 ? Promise.reject(new Error("x")) : Promise.resolve(undefined)),
      settle,
    );

    const results = await run(batchOf3());

    expect(settle.mock.calls.map(([job]) => job.id)).toEqual([BATCH_IDS[0], BATCH_IDS[2]]);
    expect(results.map((r) => r.status)).toEqual(["completed", "failed", "completed"]);
  });

  it("TP-6.19bx: an aborted job isn't settled", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const settle = vi.fn<Settle>(() => Promise.resolve());
    const { run } = wrappedWithSettle(() => Promise.resolve(undefined), settle);

    await run(batchOf3([undefined, aborted.signal]));

    expect(settle.mock.calls.map(([job]) => job.id)).toEqual([BATCH_IDS[0], BATCH_IDS[2]]);
  });

  it("TP-6.19cx: a stop that aborts the batch's shared signal during job 1 → jobs 2 and 3 skipped (each signal is checked before its handler)", async () => {
    const stop = new AbortController();
    const handler = vi.fn<(payload: { n: number }) => Promise<undefined>>(() => {
      stop.abort();
      return Promise.resolve(undefined);
    });
    const { run, obs } = wrappedWithSettle(handler, () => Promise.resolve());

    const results = await run(batchOf3([stop.signal, stop.signal, stop.signal]));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(results.map((r) => [r.status, r.output?.message])).toEqual([
      ["completed", undefined],
      ["failed", "aborted"],
      ["failed", "aborted"],
    ]);
    expect(obs.capture.records().filter((l) => l["event"] === "job_skipped")).toHaveLength(2);
  });
});
