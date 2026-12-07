// The web Google flow's three steps through the real HTTP layer (identity LLD §4.7 F-81 to F-83,
// F-88; §5.2, §5.3), against §10.1's in-process fake Google: auth.googleStart, the callback route
// and auth.googleComplete. TP-6.2 (Google configured), TP-6.3, TP-6.4, TP-6.48, plus extra cases
// ending in "x". TP-6.2's and TP-6.3's "Google not configured" cases are in
// googleUnconfigured.test.ts.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, DbHandle } from "../../../src/platform/db/types.js";
import {
  googleIdentityFactory,
  invitationFactory,
  passwordFactory,
  sessionFactory,
  userFactory,
} from "../../factories/identity.js";
import { cookieJar, setCookies, T0 } from "../../support/identity.js";
import {
  ACCESS_COOKIE,
  APP_ORIGIN,
  BINDING_CLEARED,
  BINDING_COOKIE,
  buildGoogleApi,
  challengeRows,
  flowOf,
  googleCallback,
  googleComplete,
  googleStart,
  GOOGLE_SIGNIN_FAILED,
  handoffOf,
  REFRESH_COOKIE,
  REDIRECT_URI,
  runWebFlow,
  s256,
  sha256Bytes,
  TOKEN,
  WEB_CLIENT_ID,
  webSession,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { call, errorOf, nextIp } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";

let g: GoogleApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
const ms = (d: unknown): number => (d as Date).getTime();

beforeAll(async () => {
  g = await buildGoogleApi();
  await g.container.boss.start();
  h = g.testDb.database.handle;
}, 60_000);

afterAll(async () => {
  await g.close();
});

beforeEach(async () => {
  await resetBetweenTests(g.testDb);
  g.clock.set(T0);
  g.fake.reset();
});

/** A user whose Google identity (sub) is linked, with a password. */
async function linkedUser() {
  const user = await userFactory(h);
  await passwordFactory(h, user.id);
  const { sub } = await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
  return { user, sub };
}

/** A started sign_in flow. */
async function started() {
  return flowOf(await googleStart(g, { intent: "sign_in", returnTo: "/" }));
}

/** A started sign_in flow whose callback succeeded for `sub`. */
async function calledBack(sub: string, email: string) {
  const flow = await started();
  const code = g.fake.codeFor({ sub, email, nonce: flow.nonce });
  const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));
  return { flow, handoff };
}

const consumedAt = async (): Promise<unknown> =>
  (await challengeRows(h, "google_web"))[0]?.["consumed_at"];

describe("TP-6.2: auth.googleStart (F-81) with Google configured", () => {
  it("TP-6.2: an Origin that isn't an app origin → 400 GOOGLE_SIGNIN_FAILED; no challenge, no binding cookie", async () => {
    const res = await googleStart(g, { intent: "sign_in" }, { origin: "https://evil.ts.net" });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await challengeRows(h, "google_web")).toEqual([]);
    expect(setCookies(res).some((c) => c.startsWith(`${BINDING_COOKIE}=`))).toBe(false);
  });

  it("TP-6.2x: no Origin header → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const res = await googleStart(g, { intent: "sign_in" }, { origin: null });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it('TP-6.2: returnTo "//x" → 400 VALIDATION_FAILED with issue returnTo / invalid_return_to; no challenge', async () => {
    const res = await googleStart(g, { intent: "sign_in", returnTo: "//x" });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual({
      defined: true,
      code: "VALIDATION_FAILED",
      status: 400,
      message: "Validation failed",
      data: {
        issues: [{ path: ["returnTo"], code: "invalid_return_to", message: "Invalid return path" }],
      },
    });
    expect(await challengeRows(h, "google_web")).toEqual([]);
  });

  it("TP-6.2: sign_up with an expired invitation → 410 INVITATION_EXPIRED; no challenge", async () => {
    const { token } = await invitationFactory(h, {
      email: "late@example.com",
      now: NOW.subtract({ hours: 24 * 8 }),
      withToken: true,
    });

    const res = await googleStart(g, {
      intent: "sign_up",
      invitationToken: token ?? "",
      returnTo: "/invite",
    });

    expect(res.status).toBe(410);
    expect(errorOf(res)).toMatchObject({ code: "INVITATION_EXPIRED", status: 410 });
    expect(await challengeRows(h, "google_web")).toEqual([]);
  });

  it("TP-6.2x: sign_up with a malformed invitation token → 400 INVITATION_INVALID", async () => {
    const res = await googleStart(g, {
      intent: "sign_up",
      invitationToken: "bmi_short",
      returnTo: "/invite",
    });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toMatchObject({ code: "INVITATION_INVALID", status: 400 });
  });

  it("TP-6.2: a valid sign_in → the authorization URL with state, nonce and an S256 challenge; the challenge row; the binding cookie (Path=/api/v1, SameSite=Strict)", async () => {
    const res = await googleStart(g, { intent: "sign_in", returnTo: "/settings" });
    const flow = flowOf(res);

    expect(`${flow.url.origin}${flow.url.pathname}`).toBe(g.fake.endpoints.authorization.href);
    expect(Object.fromEntries(flow.url.searchParams)).toEqual({
      client_id: WEB_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "openid email profile",
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: flow.codeChallenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    expect(flow.state).toMatch(TOKEN("bmg"));
    expect(flow.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(flow.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(flow.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(flow.bindingSetCookie).toBe(
      `${BINDING_COOKIE}=${flow.binding}; Path=/api/v1; Max-Age=600; HttpOnly; Secure; SameSite=Strict`,
    );

    const rows = await challengeRows(h, "google_web");
    expect(rows).toHaveLength(1);
    const row = rows[0] ?? {};
    expect(row["token_hash"]).toEqual(sha256Bytes(flow.state));
    expect(row["binding_hash"]).toEqual(sha256Bytes(flow.binding));
    expect(row["secondary_hash"]).toBeNull();
    expect(row["user_id"]).toBeNull();
    expect(row["session_id"]).toBeNull();
    expect(row["invitation_id"]).toBeNull();
    expect(row["consumed_at"]).toBeNull();
    expect(ms(row["expires_at"])).toBe(NOW.add({ minutes: 10 }).epochMilliseconds);
    const data = row["data"] as Record<string, unknown>;
    expect(data).toMatchObject({
      kind: "google_web",
      intent: "sign_in",
      appOrigin: APP_ORIGIN,
      returnTo: "/settings",
      nonce: flow.nonce,
      claims: null,
    });
    expect(s256(String(data["codeVerifier"]))).toBe(flow.codeChallenge);
  });

  it("TP-6.2x: two starts give different states, nonces, challenges and bindings", async () => {
    const a = await started();
    const b = await started();

    expect(new Set([a.state, b.state]).size).toBe(2);
    expect(new Set([a.nonce, b.nonce]).size).toBe(2);
    expect(new Set([a.codeChallenge, b.codeChallenge]).size).toBe(2);
    expect(new Set([a.binding, b.binding]).size).toBe(2);
  });

  it("TP-6.2x: sign_up with a pending invitation → the challenge's invitation_id is that invitation and its intent sign_up", async () => {
    const { invitationId, token } = await invitationFactory(h, {
      email: "new@example.com",
      now: NOW,
      withToken: true,
    });

    flowOf(
      await googleStart(g, {
        intent: "sign_up",
        invitationToken: token ?? "",
        returnTo: "/invite",
      }),
    );

    const row = (await challengeRows(h, "google_web"))[0] ?? {};
    expect(row["invitation_id"]).toBe(invitationId);
    expect(row["data"]).toMatchObject({ intent: "sign_up", returnTo: "/invite" });
  });

  it("TP-6.2x: sign_in with a signed-in caller ignores the principal (S-5): 200, the challenge has no user or session", async () => {
    const user = await userFactory(h);
    const session = await webSession(h, user.id, { now: NOW });

    const res = await g.app.inject({
      method: "POST",
      url: "/api/v1/auth/google/start",
      headers: {
        host: "x.ts.net",
        origin: APP_ORIGIN,
        "x-budmon-client": "web/1",
        "content-type": "application/json",
        cookie: `${ACCESS_COOKIE}=${session.accessToken}`,
      },
      remoteAddress: nextIp(),
      payload: JSON.stringify({ intent: "sign_in", returnTo: "/" }),
    });

    expect(res.statusCode).toBe(200);
    const row = (await challengeRows(h, "google_web"))[0] ?? {};
    expect(row["user_id"]).toBeNull();
    expect(row["session_id"]).toBeNull();
  });
});

describe("TP-6.3: the callback route (F-82, F-88)", () => {
  // A-127: every outcome here is handled, so none reports to Sentry or logs request_failed.
  let reportsBefore = 0;
  let linesBefore = 0;
  beforeEach(() => {
    reportsBefore = g.obs.reporter.events.length;
    linesBefore = g.obs.capture.records().length;
  });
  afterEach(() => {
    expect(g.obs.reporter.events.slice(reportsBefore)).toEqual([]);
    const failed = g.obs.capture
      .records()
      .slice(linesBefore)
      .filter((r) => r["event"] === "request_failed");
    expect(failed).toEqual([]);
  });

  it("TP-6.3: an unknown state → 303 to /sign-in?error=google_failed (relative)", async () => {
    const res = await googleCallback(g, { code: "c", state: `bmg_${"A".repeat(43)}` });

    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe("/sign-in?error=google_failed");
  });

  it("TP-6.3x: no query at all, and a malformed state → /sign-in?error=google_failed", async () => {
    const none = await googleCallback(g, {});
    const malformed = await googleCallback(g, { code: "c", state: "not-a-state" });

    expect(none.status).toBe(303);
    expect(none.headers["location"]).toBe("/sign-in?error=google_failed");
    expect(malformed.headers["location"]).toBe("/sign-in?error=google_failed");
  });

  it("TP-6.3: error=access_denied → O/auth/google#e=cancelled, the challenge consumed, no token request", async () => {
    const flow = await started();

    const res = await googleCallback(g, { error: "access_denied", state: flow.state });

    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=cancelled`);
    expect(ms(await consumedAt())).toBe(NOW.epochMilliseconds);
    expect(g.fake.tokenRequests).toHaveLength(0);
  });

  it("TP-6.3x: the same state again after it was consumed → /sign-in?error=google_failed", async () => {
    const flow = await started();
    await googleCallback(g, { error: "access_denied", state: flow.state });

    const again = await googleCallback(g, {
      code: g.fake.codeFor({ nonce: flow.nonce }),
      state: flow.state,
    });

    expect(again.headers["location"]).toBe("/sign-in?error=google_failed");
  });

  it("TP-6.3x: a state past its 10 minutes (expiresAt + 1 ms) → /sign-in?error=google_failed", async () => {
    const flow = await started();
    g.clock.advance({ minutes: 10, milliseconds: 1 });

    const res = await googleCallback(g, {
      code: g.fake.codeFor({ nonce: flow.nonce }),
      state: flow.state,
    });

    expect(res.headers["location"]).toBe("/sign-in?error=google_failed");
  });

  it("TP-6.3x: no code (and no error) → O/auth/google#e=failed, consumed", async () => {
    const flow = await started();

    const res = await googleCallback(g, { state: flow.state });

    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
    expect(await consumedAt()).not.toBeNull();
  });

  it("TP-6.3x: a code longer than 2048 characters is treated as missing → #e=failed with no token request", async () => {
    const flow = await started();

    const res = await googleCallback(g, { code: "c".repeat(2049), state: flow.state });

    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
    expect(g.fake.tokenRequests).toHaveLength(0);
  });

  it("TP-6.3: the exchange is unavailable (token endpoint 500) → O/auth/google#e=unavailable, consumed", async () => {
    const flow = await started();
    g.fake.answerNextToken(() => Promise.resolve(Response.json({}, { status: 500 })));

    const res = await googleCallback(g, { code: "any", state: flow.state });

    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=unavailable`);
    expect(await consumedAt()).not.toBeNull();
  });

  it("TP-6.3x: invalid_grant → O/auth/google#e=failed, consumed", async () => {
    const flow = await started();

    const res = await googleCallback(g, { code: "unknown-code", state: flow.state });

    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
    expect(await consumedAt()).not.toBeNull();
  });

  it("TP-6.3: a nonce mismatch → O/auth/google#e=failed, consumed", async () => {
    const flow = await started();
    const code = g.fake.codeFor({ sub: "s-1", email: "a@example.com", nonce: "another-nonce" });

    const res = await googleCallback(g, { code, state: flow.state });

    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
    expect(await consumedAt()).not.toBeNull();
  });

  it("TP-6.3x: an ID token for another audience → #e=failed", async () => {
    const flow = await started();
    const code = g.fake.codeFor({ nonce: flow.nonce, aud: "x.apps.googleusercontent.com" });

    const res = await googleCallback(g, { code, state: flow.state });

    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
  });

  it("TP-6.3: success → 303 O/auth/google#h=bmh_…, no Set-Cookie, Cache-Control no-store, Referrer-Policy no-referrer, empty body; the challenge stays unconsumed with the hand-off hash, the claims and a 2-minute expiry; the token request carries the code and the flow's verifier", async () => {
    const flow = await started();
    const code = g.fake.codeFor({
      sub: "s-77",
      email: "Mona@Example.com",
      name: "Mona",
      nonce: flow.nonce,
    });

    const res = await googleCallback(g, { code, state: flow.state });
    const handoff = handoffOf(res);

    expect(handoff).toMatch(TOKEN("bmh"));
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.body).toBe("");
    const row = (await challengeRows(h, "google_web"))[0] ?? {};
    expect(row["consumed_at"]).toBeNull();
    expect(row["secondary_hash"]).toEqual(sha256Bytes(handoff));
    expect(ms(row["expires_at"])).toBe(NOW.add({ minutes: 2 }).epochMilliseconds);
    expect((row["data"] as Record<string, unknown>)["claims"]).toMatchObject({
      sub: "s-77",
      email: "Mona@Example.com",
      emailVerified: true,
      name: "Mona",
    });
    expect(g.fake.tokenRequests).toHaveLength(1);
    const form = g.fake.tokenRequests[0]?.form;
    expect(form?.get("code")).toBe(code);
    expect(s256(form?.get("code_verifier") ?? "")).toBe(flow.codeChallenge);
  });

  it("TP-6.3: 61 callbacks from one IP within 10 minutes: the 61st → /sign-in?error=rate_limited (relative)", async () => {
    const ip = nextIp();
    const locations: string[] = [];
    for (let i = 0; i < 61; i += 1) {
      const res = await googleCallback(g, { code: "c", state: `bmg_${"B".repeat(43)}` }, ip);
      locations.push(String(res.headers["location"]));
    }

    expect(locations.slice(0, 60).every((l) => l === "/sign-in?error=google_failed")).toBe(true);
    expect(locations[60]).toBe("/sign-in?error=rate_limited");
  });

  it("TP-6.3: logs hold no code or state value; the request log records the route template, never the query string; google_callback lines carry the outcomes", async () => {
    const before = g.obs.capture.records().length;
    const ok = await started();
    const okCode = g.fake.codeFor({ sub: "s-log", email: "log@example.com", nonce: ok.nonce });
    await googleCallback(g, { code: okCode, state: ok.state });
    const cancelled = await started();
    await googleCallback(g, { error: "access_denied", state: cancelled.state });
    const failed = await started();
    const failedCode = g.fake.codeFor({ nonce: "wrong" });
    await googleCallback(g, { code: failedCode, state: failed.state });
    const down = await started();
    g.fake.answerNextToken(() => Promise.resolve(Response.json({}, { status: 503 })));
    await googleCallback(g, { code: "down-code", state: down.state });

    const records = g.obs.capture.records().slice(before);
    const text = JSON.stringify(records);
    for (const secret of [okCode, failedCode, "down-code", ok.state, cancelled.state]) {
      expect(text).not.toContain(secret);
    }
    for (const secret of [failed.state, down.state, ok.nonce]) expect(text).not.toContain(secret);
    const callbackLines = records.filter((r) => r["route"] === "/api/v1/auth/google/callback");
    expect(callbackLines).toHaveLength(4);
    for (const line of callbackLines)
      expect(line).toMatchObject({ event: "http_request", status: 303 });
    expect(
      records.filter((r) => r["event"] === "google_callback").map((r) => r["outcome"]),
    ).toEqual(["ok", "cancelled", "failed", "unavailable"]);
  });
});

describe("TP-6.4: auth.googleComplete (F-83)", () => {
  it("TP-6.4: without the binding cookie → 400 GOOGLE_SIGNIN_FAILED; the binding cookie cleared", async () => {
    const { user, sub } = await linkedUser();
    const { handoff } = await calledBack(sub, user.email);

    const res = await googleComplete(g, handoff, { binding: null });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
  });

  it("TP-6.4: with a wrong binding cookie → 400 GOOGLE_SIGNIN_FAILED; cleared", async () => {
    const { user, sub } = await linkedUser();
    const { handoff } = await calledBack(sub, user.email);

    const res = await googleComplete(g, handoff, { binding: "A".repeat(43) });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
  });

  it("TP-6.4: 2 min + 1 ms after the callback → 400 GOOGLE_SIGNIN_FAILED; cleared", async () => {
    const { user, sub } = await linkedUser();
    const { flow, handoff } = await calledBack(sub, user.email);
    g.clock.advance({ minutes: 2, milliseconds: 1 });

    const res = await googleComplete(g, handoff, { binding: flow.binding });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
  });

  it("TP-6.4x: just inside the 2 minutes (expiresAt − 1 ms) the hand-off still completes", async () => {
    const { user, sub } = await linkedUser();
    const { flow, handoff } = await calledBack(sub, user.email);
    g.clock.set(NOW.add({ minutes: 2 }).subtract({ milliseconds: 1 }));

    const res = await googleComplete(g, handoff, { binding: flow.binding });

    expect(res.status, res.body).toBe(200);
  });

  it("TP-6.4: twice: the first signs in (200, session cookies, binding cleared); the second → 400 GOOGLE_SIGNIN_FAILED, cleared", async () => {
    const { user, sub } = await linkedUser();
    const { flow, handoff } = await calledBack(sub, user.email);

    const first = await googleComplete(g, handoff, { binding: flow.binding });
    const second = await googleComplete(g, handoff, { binding: flow.binding });

    expect(first.status, first.body).toBe(200);
    expect(first.json()).toEqual({
      status: "signed_in",
      tokens: null,
      recoveryCodesLeft: null,
      returnTo: "/",
    });
    const jar = cookieJar(first);
    expect(jar[ACCESS_COOKIE]).toMatch(TOKEN("bma"));
    expect(jar[REFRESH_COOKIE]).toMatch(TOKEN("bmr"));
    expect(setCookies(first)).toContain(BINDING_CLEARED);
    expect(ms(await consumedAt())).toBe(NOW.epochMilliseconds);

    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(second)).toContain(BINDING_CLEARED);
  });

  it("TP-6.4: a link hand-off completed on auth.googleComplete → 400 GOOGLE_SIGNIN_FAILED; cleared; nothing linked", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await webSession(h, user.id, { now: NOW });
    const flow = flowOf(await googleStart(g, { intent: "link", returnTo: "/" }, { session }));
    const code = g.fake.codeFor({ sub: "s-link", email: user.email, nonce: flow.nonce });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));

    const res = await googleComplete(g, handoff, { binding: flow.binding, path: "auth" });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
    expect(
      (await h.executeSql("SELECT count(*)::int AS n FROM google_identities")).rows[0]?.["n"],
    ).toBe(0);
  });

  it("TP-6.4x: a sign_in hand-off completed on me.googleComplete → 400 GOOGLE_SIGNIN_FAILED; cleared", async () => {
    const { user, sub } = await linkedUser();
    const session = await webSession(h, user.id, { now: NOW });
    const { flow, handoff } = await calledBack(sub, user.email);

    const res = await googleComplete(g, handoff, { binding: flow.binding, session, path: "me" });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
  });

  it("TP-6.4x: a hand-off that isn't a bmh_ token → 400 GOOGLE_SIGNIN_FAILED; cleared", async () => {
    const flow = await started();

    const res = await googleComplete(g, "bmh_short", { binding: flow.binding });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
  });

  it("TP-6.4x: the returnTo given at start comes back with the outcome", async () => {
    const { user, sub } = await linkedUser();

    const { complete } = await runWebFlow(g, {
      intent: "sign_in",
      returnTo: "/settings/security",
      claims: { sub, email: user.email },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toMatchObject({ status: "signed_in", returnTo: "/settings/security" });
  });

  it("TP-6.4x: cookie delivery needs the web client: auth.googleComplete with X-Budmon-Client android/1 → 403 FORBIDDEN; the binding cookie cleared (F-83 step 4)", async () => {
    const { user, sub } = await linkedUser();
    const { flow, handoff } = await calledBack(sub, user.email);

    const res = await g.app.inject({
      method: "POST",
      url: "/api/v1/auth/google/complete",
      headers: {
        host: "x.ts.net",
        "x-budmon-client": "android/1",
        "content-type": "application/json",
        cookie: `${BINDING_COOKIE}=${flow.binding}`,
      },
      remoteAddress: nextIp(),
      payload: JSON.stringify({ handoff, tokenDelivery: "cookie" }),
    });

    expect(res.statusCode).toBe(403);
    expect((JSON.parse(res.body) as { code: string }).code).toBe("FORBIDDEN");
    expect([res.headers["set-cookie"]].flat()).toContain(BINDING_CLEARED);
  });

  it("TP-6.4x: cookie delivery needs the web client: me.googleComplete with X-Budmon-Client android/1 → 403 FORBIDDEN; the binding cookie cleared; nothing linked (F-83 step 4)", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const web = await webSession(h, user.id, { now: NOW });
    const android = await sessionFactory(h, { userId: user.id, now: NOW });
    const flow = flowOf(await googleStart(g, { intent: "link", returnTo: "/" }, { session: web }));
    const code = g.fake.codeFor({ sub: "s-link", email: user.email, nonce: flow.nonce });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));

    const res = await call(
      g.app,
      "POST",
      "/me/google/complete",
      { handoff, tokenDelivery: "cookie" },
      {
        client: "android/1",
        headers: {
          authorization: `Bearer ${android.accessToken}`,
          cookie: `${BINDING_COOKIE}=${flow.binding}`,
        },
      },
    );

    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect(setCookies(res)).toContain(BINDING_CLEARED);
    expect(
      (await h.executeSql("SELECT count(*)::int AS n FROM google_identities")).rows[0]?.["n"],
    ).toBe(0);
  });
});

describe("TP-6.48: an unexpected failure inside the callback (F-82 throwing, F-88; A-127)", () => {
  const CALLBACK = "/api/v1/auth/google/callback";
  let migrator: Database;

  beforeAll(() => {
    migrator = g.testDb.connectAs("budmon_migrator");
  });

  afterAll(async () => {
    await migrator.close();
  });

  /** A BEFORE UPDATE trigger on auth_challenges raising 'tp_6_48' when `condition` holds. */
  async function failUpdatesWhen(condition: string): Promise<void> {
    await migrator.handle.executeSql(
      `CREATE FUNCTION tp_6_48_fail() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF ${condition} THEN RAISE EXCEPTION 'tp_6_48'; END IF;
         RETURN NEW;
       END $$`,
    );
    await migrator.handle.executeSql(
      "CREATE TRIGGER tp_6_48 BEFORE UPDATE ON auth_challenges FOR EACH ROW EXECUTE FUNCTION tp_6_48_fail()",
    );
  }

  async function dropTrigger(): Promise<void> {
    await migrator.handle.executeSql("DROP TRIGGER IF EXISTS tp_6_48 ON auth_challenges");
    await migrator.handle.executeSql("DROP FUNCTION IF EXISTS tp_6_48_fail()");
  }

  /** A started sign_in flow's callback with a fake Google code; the response, the new events and lines. */
  async function failingCallback() {
    const flow = await started();
    const code = g.fake.codeFor({ sub: "s-48", email: "tp648@example.com", nonce: flow.nonce });
    const reportsBefore = g.obs.reporter.events.length;
    const linesBefore = g.obs.capture.records().length;

    const res = await googleCallback(g, { code, state: flow.state });

    return {
      flow,
      code,
      res,
      events: g.obs.reporter.events.slice(reportsBefore),
      lines: g.obs.capture.records().slice(linesBefore),
    };
  }

  /** TP-6.48's common expectations: the redirect, one report, one request_failed line, no secrets. */
  function expectReportedRedirect(out: Awaited<ReturnType<typeof failingCallback>>): void {
    const { res, events, lines, code, flow } = out;
    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe("/sign-in?error=google_failed");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.body).toBe("");

    expect(events).toHaveLength(1);
    const event = events[0] ?? {};
    const tags = (event["tags"] ?? {}) as Record<string, unknown>;
    expect(tags["route"]).toBe(CALLBACK);
    expect(tags["error_key"]).toBe("INTERNAL");
    expect(tags["request_id"]).toMatch(/^[0-9a-f]{32}$/);
    expect(event["user"]).toBeUndefined();

    const failed = lines.filter((l) => l["event"] === "request_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      level: "error",
      errorKey: "INTERNAL",
      requestId: tags["request_id"],
      route: CALLBACK,
    });
    expect(lines.filter((l) => l["event"] === "google_callback")).toEqual([]);

    const text = JSON.stringify(events) + JSON.stringify(lines);
    for (const secret of [code, flow.state]) expect(text).not.toContain(secret);
  }

  it("TP-6.48 (a): transaction 1 (the claim) fails → 303 /sign-in?error=google_failed, one INTERNAL report, one request_failed line, no google_callback line, no code or state; Google's token endpoint not called", async () => {
    await failUpdatesWhen("NEW.secondary_hash IS DISTINCT FROM OLD.secondary_hash");
    try {
      const out = await failingCallback();

      expectReportedRedirect(out);
      expect(g.fake.tokenRequests).toHaveLength(0);
    } finally {
      await dropTrigger();
    }
  });

  it("TP-6.48 (b): transaction 2 (setCallbackResult) fails → the same redirect, report and line; the token endpoint called once; the row's claims still null", async () => {
    await failUpdatesWhen("OLD.secondary_hash IS NOT NULL AND NEW.data IS DISTINCT FROM OLD.data");
    try {
      const out = await failingCallback();

      expectReportedRedirect(out);
      expect(g.fake.tokenRequests).toHaveLength(1);
      const row = (await challengeRows(h, "google_web"))[0] ?? {};
      expect((row["data"] as Record<string, unknown>)["claims"]).toBeNull();
    } finally {
      await dropTrigger();
    }
  });
});
