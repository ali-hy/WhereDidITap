// The privacy canary suite (identity LLD §10.1). TP-5.12: a canary user requests a reset (and an
// unknown canary address does too), previews and completes it with a canary password, then changes
// the password to another canary password, through the real HTTP layer. Logs, spans, metrics,
// error reports and the jobs' data and output hold no canary, no reset token and no session token.
import { createRequire } from "node:module";
import { CANARIES, scanForCanaries } from "@budmon/test-support";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityApi } from "../support/identity.js";
import type { InMemoryTelemetry } from "../support/telemetry.js";

let telemetry: InMemoryTelemetry;
let shutdown: () => Promise<void>;
let api: IdentityApi | undefined;

/** Canary passwords: long enough, not common, without the email's local part. */
const CANARY_PASSWORD = `${CANARIES.message} long pass`;
const CANARY_RESET_PASSWORD = `${CANARIES.message} reset pass`;
const CANARY_CHANGED_PASSWORD = `${CANARIES.message} third pass`;

beforeAll(async () => {
  const { inMemoryTelemetry } = await import("../support/telemetry.js");
  telemetry = inMemoryTelemetry();
  const { startTelemetry } = await import("../../src/platform/observability/otel.js");
  const started = startTelemetry(
    { service: "api", release: "v1.2.3", environment: "test" },
    {
      onDrop: vi.fn(),
      traceExporter: telemetry.traceExporter,
      metricReader: telemetry.metricReader,
    },
  );
  let stopped: Promise<void> | undefined;
  shutdown = () => (stopped ??= started.shutdown());
  createRequire(import.meta.url)("pg");

  const { buildIdentityApi } = await import("../support/identity.js");
  api = await buildIdentityApi();
  await api.container.boss.start();
}, 120_000);

afterAll(async () => {
  await api?.close();
  await shutdown();
});

describe("TP-5.12: password reset and change leak no canary", () => {
  it("TP-5.12: request (known and unknown canary emails), preview, reset and change: nothing captured holds a canary, the reset token or a session token", async () => {
    const { userFactory, passwordFactory, resetFactory } = await import("../factories/identity.js");
    const { call } = await import("../support/identityHttp.js");
    const { cookieJar } = await import("../support/identity.js");
    if (api === undefined) throw new Error("the API wasn't built");
    const built = api;
    const h = built.testDb.database.handle;
    const now = built.clock.now();
    const user = await userFactory(h, { email: CANARIES.email, displayName: CANARIES.payee });
    await passwordFactory(
      h,
      user.id,
      await built.container.identity.deps.hasher.hash(CANARY_PASSWORD),
    );
    const { token } = await resetFactory(h, { userId: user.id, now, withToken: true });
    if (token === null) throw new Error("no reset token");
    const WEB = { client: "web/1" };

    const requested = await call(built.app, "POST", "/auth/password-reset/request", {
      email: CANARIES.email,
    });
    const requestedUnknown = await call(built.app, "POST", "/auth/password-reset/request", {
      email: `${CANARIES.message}@example.invalid`,
    });
    const previewed = await call(built.app, "POST", "/auth/password-reset/preview", { token });
    const resetDone = await call(built.app, "POST", "/auth/password-reset/confirm", {
      token,
      newPassword: CANARY_RESET_PASSWORD,
      tokenDelivery: "body",
    });
    expect(resetDone.status).toBe(200);
    const tokens = (resetDone.json() as { tokens: { accessToken: string; refreshToken: string } })
      .tokens;
    const changed = await call(
      built.app,
      "POST",
      "/me/password/change",
      { newPassword: CANARY_CHANGED_PASSWORD, signOutOthers: true },
      { headers: { authorization: `Bearer ${tokens.accessToken}` } },
    );
    // A reused link and a cookie-delivered attempt (errors are logged too).
    const reused = await call(
      built.app,
      "POST",
      "/auth/password-reset/confirm",
      { token, newPassword: CANARY_RESET_PASSWORD, tokenDelivery: "cookie" },
      WEB,
    );
    await shutdown();

    // The requests ran as intended.
    expect(requested.status).toBe(200);
    expect(requestedUnknown.status).toBe(200);
    expect(previewed.status).toBe(200);
    expect(resetDone.status).toBe(200);
    expect(changed.status).toBe(200);
    expect(reused.status).toBe(400);
    expect(Object.keys(cookieJar(reused))).toEqual([]);

    const jobs = (
      await h.executeSql("SELECT name, data, output FROM pgboss.job WHERE name LIKE 'identity.%'")
    ).rows;
    const sources = [
      { name: "logs", text: built.obs.capture.lines().join("\n") },
      { name: "reports", text: JSON.stringify(built.obs.reporter.events) },
      {
        name: "spans",
        text: JSON.stringify(
          telemetry.traceExporter.spans.map((s) => ({
            name: s.name,
            attributes: s.attributes,
            events: s.events,
            status: s.status,
          })),
        ),
      },
      { name: "metrics", text: telemetry.metricsText() },
      {
        name: "container metrics",
        text: JSON.stringify([...(await built.obs.collect()).values()]),
      },
      { name: "jobs", text: JSON.stringify(jobs) },
    ];
    expect(scanForCanaries(sources, CANARIES)).toEqual([]);

    const long = [token, tokens.accessToken, tokens.refreshToken];
    const longHits = sources.flatMap((source) =>
      long.flatMap((value) =>
        value.length > 0 && source.text.includes(value) ? [{ source: source.name, value }] : [],
      ),
    );
    expect(longHits).toEqual([]);
  }, 120_000);
});
