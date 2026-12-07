// The privacy canary suite (identity LLD §10.1). TP-6.12: Google sign-in with a canary Google email
// and name, through the whole web flow (start, callback, complete; an automatic link, then an
// unknown account) and the Android flow (nonce, ID token), over the real HTTP layer with §10.1's
// fake Google, whose token endpoint also answers with the canary access token. Logs, spans,
// metrics, error reports and the jobs' data and output hold no canary and none of the flow's
// secrets (ID tokens, codes, states, nonces, hand-offs, bindings, issued session tokens); the
// callback's request log line holds the route template only.
import { createRequire } from "node:module";
import { CANARIES, scanForCanaries } from "@budmon/test-support";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { GoogleApi } from "../support/identityGoogle.js";
import type { InMemoryTelemetry } from "../support/telemetry.js";

let telemetry: InMemoryTelemetry;
let shutdown: () => Promise<void>;
let g: GoogleApi | undefined;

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

  const { buildGoogleApi } = await import("../support/identityGoogle.js");
  g = await buildGoogleApi();
  await g.container.boss.start();
}, 120_000);

afterAll(async () => {
  await g?.close();
  await shutdown();
});

describe("TP-6.12: Google sign-in leaks no canary", () => {
  it("TP-6.12: the web flow (an automatic link, then an unknown account) and the Android flow with a canary Google email: nothing captured holds a canary or a flow secret; the callback's log line is the route template", async () => {
    const { userFactory, passwordFactory } = await import("../factories/identity.js");
    const { cookieJar } = await import("../support/identity.js");
    const google = await import("../support/identityGoogle.js");
    if (g === undefined) throw new Error("the API wasn't built");
    const built = g;
    const h = built.testDb.database.handle;
    const user = await userFactory(h, { email: CANARIES.email, displayName: CANARIES.payee });
    await passwordFactory(h, user.id);
    const secrets: string[] = [];
    const claims = { sub: "canary-sub-7f3a", email: CANARIES.email, name: CANARIES.payee };

    /** One web flow whose token endpoint answers with the canary access token. */
    async function webFlow(flowClaims: typeof claims) {
      const flow = google.flowOf(await google.googleStart(built, { intent: "sign_in" }));
      const idToken = built.fake.idToken({ ...flowClaims, nonce: flow.nonce });
      built.fake.answerNextToken(() =>
        Promise.resolve(
          Response.json({
            access_token: CANARIES.token,
            expires_in: 3599,
            id_token: idToken,
            scope: "openid email profile",
            token_type: "Bearer",
          }),
        ),
      );
      const code = `4/canary-code-${CANARIES.message}`;
      const callback = await google.googleCallback(built, { code, state: flow.state });
      const handoff = google.handoffOf(callback);
      const complete = await google.googleComplete(built, handoff, { binding: flow.binding });
      secrets.push(idToken, code, flow.state, flow.nonce, flow.binding, handoff);
      return complete;
    }

    // Web: verified canary email of a user without Google → linked and signed in.
    const linked = await webFlow(claims);
    const jar = cookieJar(linked);
    secrets.push(jar[google.ACCESS_COOKIE] ?? "", jar[google.REFRESH_COOKIE] ?? "");
    // Web: an unknown (canary-derived) account → GOOGLE_ACCOUNT_UNKNOWN { email }.
    const unknown = await webFlow({
      sub: "canary-sub-unknown",
      email: `other.${CANARIES.email}`,
      name: CANARIES.payee,
    });
    // Android: the linked account signs in with an ID token.
    const android = await google.runAndroidFlow(built, {
      intent: "sign_in",
      claims,
    });
    const androidTokens = (
      android.res.json() as {
        tokens: { accessToken: string; refreshToken: string };
      }
    ).tokens;
    secrets.push(
      android.idToken,
      android.nonce,
      androidTokens.accessToken,
      androidTokens.refreshToken,
    );
    await shutdown();

    // The requests ran as intended.
    expect(linked.status, linked.body).toBe(200);
    expect(unknown.status).toBe(404);
    expect(android.res.status, android.res.body).toBe(200);
    for (const secret of secrets) expect(secret.length).toBeGreaterThan(8);

    const jobs = (
      await h.executeSql("SELECT name, data, output FROM pgboss.job WHERE name LIKE 'identity.%'")
    ).rows;
    const records = built.obs.capture.records();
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
    const secretHits = sources.flatMap((source) =>
      secrets.flatMap((secret, i) =>
        source.text.includes(secret) ? [{ source: source.name, secret: i }] : [],
      ),
    );
    expect(secretHits).toEqual([]);

    // The callback's request log lines: the route template, no query string.
    const callbackLines = records.filter(
      (r) => r["event"] === "http_request" && String(r["route"]).includes("/auth/google/callback"),
    );
    expect(callbackLines).toHaveLength(2);
    for (const line of callbackLines) {
      expect(line["route"]).toBe("/api/v1/auth/google/callback");
      expect(JSON.stringify(line)).not.toContain("?");
      expect(JSON.stringify(line)).not.toContain("state=");
    }
    const callbackSpans = telemetry.traceExporter.spans.filter((s) =>
      JSON.stringify(s.attributes).includes("/auth/google/callback"),
    );
    expect(callbackSpans.length).toBeGreaterThan(0);
    for (const span of callbackSpans) {
      expect(JSON.stringify({ name: span.name, attributes: span.attributes })).not.toContain(
        "state=",
      );
    }
  }, 120_000);
});
