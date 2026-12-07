// Linking, confirming with and disconnecting Google while signed in (identity LLD §4.7 F-81, F-83,
// F-86 link and confirm, F-87; §5.3; HLD J-19, J-20, D-7, D-13) over HTTP, against §10.1's fake
// Google. TP-6.8, TP-6.9 (each with A-129's unverified case), TP-6.11, plus extra cases ending in
// "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import {
  banFactory,
  googleIdentityFactory,
  passwordFactory,
  sessionFactory,
  userFactory,
} from "../../factories/identity.js";
import { setCookies, T0 } from "../../support/identity.js";
import {
  BINDING_CLEARED,
  buildGoogleApi,
  challengeRows,
  confirmationRequired,
  flowOf,
  googleAccountMismatch,
  googleCallback,
  googleComplete,
  googleIdentityOf,
  googleStart,
  GOOGLE_ACCOUNT_IN_USE,
  GOOGLE_ACCOUNT_NOT_ALLOWED,
  GOOGLE_OTHER_ACCOUNT_LINKED,
  GOOGLE_SIGNIN_FAILED,
  handoffOf,
  runWebFlow,
  sessionsOf,
  webSession,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { call, errorOf } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { bearer, emailJobs, securityEvents } from "../../support/twoStep.js";

let g: GoogleApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
/** Confirmed 11 minutes ago: past CONFIRM_VALIDITY (10 min), so step-up is needed. */
const STALE = NOW.subtract({ minutes: 11 });
const NOW_S = Math.floor(NOW.epochMilliseconds / 1000);
const wire = (i: Temporal.Instant): string => i.toString({ fractionalSecondDigits: 3 });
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
  g.fake.reset();
  g.clock.set(T0);
});

const kinds = async (userId: string): Promise<string[]> =>
  (await securityEvents(h, userId)).map((e) => e.kind);

/** A password user U with web sessions A (confirmed at `confirmedAt`) and B. */
async function passwordUserOnTwoSessions(confirmedAt: Temporal.Instant = NOW) {
  const user = await userFactory(h);
  await passwordFactory(h, user.id);
  const a = await webSession(h, user.id, { now: NOW, confirmedAt });
  const b = await webSession(h, user.id, { now: NOW });
  return { user, a, b };
}

describe("TP-6.8: linking Google (me.googleStart link, me.googleComplete)", () => {
  it("TP-6.8: me.googleStart(link) without step-up → 403 CONFIRMATION_REQUIRED { factor: password }; no challenge", async () => {
    const { a } = await passwordUserOnTwoSessions(STALE);

    const res = await googleStart(
      g,
      { intent: "link", returnTo: "/settings/security" },
      { session: a },
    );

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(confirmationRequired("password"));
    expect(await challengeRows(h, "google_web")).toEqual([]);
  });

  it("TP-6.8: with step-up → the authorization URL; the challenge holds U and session A", async () => {
    const { user, a } = await passwordUserOnTwoSessions();

    const flow = flowOf(
      await googleStart(g, { intent: "link", returnTo: "/settings/security" }, { session: a }),
    );

    expect(flow.url.searchParams.get("state")).toBe(flow.state);
    expect(flow.url.searchParams.has("login_hint")).toBe(false);
    const row = (await challengeRows(h, "google_web"))[0] ?? {};
    expect(row["user_id"]).toBe(user.id);
    expect(row["session_id"]).toBe(a.sessionId);
    expect(row["data"]).toMatchObject({ intent: "link", returnTo: "/settings/security" });
  });

  it("TP-6.8: completing A's flow from session B → 400 GOOGLE_SIGNIN_FAILED; cleared; nothing linked", async () => {
    const { user, a, b } = await passwordUserOnTwoSessions();
    const flow = flowOf(await googleStart(g, { intent: "link", returnTo: "/" }, { session: a }));
    const code = g.fake.codeFor({ sub: "s-link", email: user.email, nonce: flow.nonce });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));

    const res = await googleComplete(g, handoff, { binding: flow.binding, session: b });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(setCookies(res)).toContain(BINDING_CLEARED);
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
  });

  it("TP-6.8: completing from A → { status: linked, returnTo }; the identity stored; google_linked recorded and emailed; no session revoked", async () => {
    const { user, a } = await passwordUserOnTwoSessions();

    const { complete } = await runWebFlow(g, {
      intent: "link",
      returnTo: "/settings/security",
      session: a,
      claims: { sub: "s-link", email: "My.Google@Example.com" },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toEqual({ status: "linked", returnTo: "/settings/security" });
    expect(setCookies(complete)).toContain(BINDING_CLEARED);
    const identity = await googleIdentityOf(h, user.id);
    expect(identity).toMatchObject({
      google_sub: "s-link",
      email_at_link: "my.google@example.com",
    });
    expect(ms(identity?.["linked_at"])).toBe(NOW.epochMilliseconds);
    expect(await kinds(user.id)).toEqual(["google_linked"]);
    const jobs = await emailJobs(g, "google_linked");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.refId).toBe(user.id);
    expect((await sessionsOf(h, user.id)).every((s) => s["revoked_at"] === null)).toBe(true);
  });

  it("TP-6.8: linking the same sub again → { status: linked } as a no-op: one identity, no second event or email", async () => {
    const { user, a } = await passwordUserOnTwoSessions();
    await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW, sub: "s-same" });

    const { complete } = await runWebFlow(g, {
      intent: "link",
      session: a,
      claims: { sub: "s-same", email: user.email },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toEqual({ status: "linked", returnTo: "/" });
    expect(await kinds(user.id)).toEqual([]);
    expect(await emailJobs(g, "google_linked")).toEqual([]);
  });

  it("TP-6.8: a sub linked to someone else → 409 GOOGLE_ACCOUNT_IN_USE; nothing linked for U", async () => {
    const { user, a } = await passwordUserOnTwoSessions();
    const other = await userFactory(h);
    await googleIdentityFactory(h, {
      userId: other.id,
      email: other.email,
      now: NOW,
      sub: "s-other",
    });

    const { complete } = await runWebFlow(g, {
      intent: "link",
      session: a,
      claims: { sub: "s-other", email: other.email },
    });

    expect(complete.status).toBe(409);
    expect(errorOf(complete)).toEqual(GOOGLE_ACCOUNT_IN_USE);
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
  });

  it("TP-6.8: U already linked to another Google account → 409 GOOGLE_OTHER_ACCOUNT_LINKED; U's identity unchanged", async () => {
    const { user, a } = await passwordUserOnTwoSessions();
    await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
      sub: "s-first",
    });

    const { complete } = await runWebFlow(g, {
      intent: "link",
      session: a,
      claims: { sub: "s-second", email: "second@example.com" },
    });

    expect(complete.status).toBe(409);
    expect(errorOf(complete)).toEqual(GOOGLE_OTHER_ACCOUNT_LINKED);
    expect((await googleIdentityOf(h, user.id))?.["google_sub"]).toBe("s-first");
  });

  it("TP-6.8: a Google account whose email is banned → 403 GOOGLE_ACCOUNT_NOT_ALLOWED; nothing linked", async () => {
    const { user, a } = await passwordUserOnTwoSessions();
    await banFactory(h, { email: "banned-google@example.com", now: NOW });

    const { complete } = await runWebFlow(g, {
      intent: "link",
      session: a,
      claims: { sub: "s-banned", email: "banned-google@example.com" },
    });

    expect(complete.status).toBe(403);
    expect(errorOf(complete)).toEqual(GOOGLE_ACCOUNT_NOT_ALLOWED);
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
  });

  it("TP-6.8x: an unverified Google email still links (only sign_in checks verification)", async () => {
    const { user, a } = await passwordUserOnTwoSessions();

    const { complete } = await runWebFlow(g, {
      intent: "link",
      session: a,
      claims: { sub: "s-unverified", email: "unverified@example.com", emailVerified: false },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toMatchObject({ status: "linked" });
    expect((await googleIdentityOf(h, user.id))?.["google_sub"]).toBe("s-unverified");
  });

  it("TP-6.8 (A-129): another user V without Google, fresh step-up, claims emailVerified false with an email no user has → { status: linked }; email_at_link = that email; google_linked recorded and emailed", async () => {
    const v = await userFactory(h);
    await passwordFactory(h, v.id);
    const session = await webSession(h, v.id, { now: NOW, confirmedAt: NOW });

    const { complete } = await runWebFlow(g, {
      intent: "link",
      returnTo: "/settings/security",
      session,
      claims: { sub: "s-v-unverified", email: "Nobody.Has@Example.com", emailVerified: false },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toEqual({ status: "linked", returnTo: "/settings/security" });
    expect(await googleIdentityOf(h, v.id)).toMatchObject({
      google_sub: "s-v-unverified",
      email_at_link: "nobody.has@example.com",
    });
    expect(await kinds(v.id)).toEqual(["google_linked"]);
    const jobs = await emailJobs(g, "google_linked");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.refId).toBe(v.id);
  });

  it("TP-6.8x: me.googleStart without a session → 401 UNAUTHENTICATED", async () => {
    const res = await call(
      g.app,
      "POST",
      "/me/google/start",
      { intent: "link", returnTo: "/" },
      { client: "web/1", headers: { origin: "https://x.ts.net" } },
    );

    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
  });
});

describe("TP-6.9: confirming with Google (me.googleStart confirm)", () => {
  /** A Google-only user with web session S confirmed 11 minutes ago. */
  async function googleOnlyUser() {
    const user = await userFactory(h);
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: "linked.google@example.com",
      now: NOW,
    });
    const session = await webSession(h, user.id, {
      now: NOW,
      confirmedAt: STALE,
      authMethod: "google",
    });
    return { user, sub, session };
  }

  it("TP-6.9: starting confirm for a user with no linked Google → 400 GOOGLE_ACCOUNT_MISMATCH with data {} (no email key, A-123); no challenge", async () => {
    const other = await userFactory(h);
    await passwordFactory(h, other.id);
    const session = await webSession(h, other.id, { now: NOW });

    const res = await googleStart(g, { intent: "confirm", returnTo: "/" }, { session });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual({
      defined: true,
      code: "GOOGLE_ACCOUNT_MISMATCH",
      status: 400,
      message: "Wrong Google account",
      data: {},
    });
    expect(await challengeRows(h, "google_web")).toEqual([]);
  });

  it("TP-6.9x: starting confirm sends login_hint = the linked Google email, with no step-up needed", async () => {
    const { session } = await googleOnlyUser();

    const flow = flowOf(await googleStart(g, { intent: "confirm", returnTo: "/x" }, { session }));

    expect(flow.url.searchParams.get("login_hint")).toBe("linked.google@example.com");
  });

  it("TP-6.9: claims with another sub → 400 GOOGLE_ACCOUNT_MISMATCH { email: the linked email }; the session not confirmed", async () => {
    const { user, session } = await googleOnlyUser();

    const { complete } = await runWebFlow(g, {
      intent: "confirm",
      session,
      claims: { sub: "s-somebody-else", email: "else@example.com" },
    });

    expect(complete.status).toBe(400);
    expect(errorOf(complete)).toEqual(googleAccountMismatch("linked.google@example.com"));
    expect(ms((await sessionsOf(h, user.id))[0]?.["confirmed_at"])).toBe(STALE.epochMilliseconds);
  });

  it("TP-6.9: an ID token issued 6 minutes ago (iat) → 400 GOOGLE_SIGNIN_FAILED; not confirmed", async () => {
    const { user, sub, session } = await googleOnlyUser();

    const { complete } = await runWebFlow(g, {
      intent: "confirm",
      session,
      claims: { sub, email: "linked.google@example.com", iat: NOW_S - 360, exp: NOW_S + 3000 },
    });

    expect(complete.status).toBe(400);
    expect(errorOf(complete)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(ms((await sessionsOf(h, user.id))[0]?.["confirmed_at"])).toBe(STALE.epochMilliseconds);
  });

  it("TP-6.9: valid → { status: confirmed, confirmedUntil: now + 10 min, returnTo }; the session's confirmed_at = now", async () => {
    const { user, sub, session } = await googleOnlyUser();

    const { complete } = await runWebFlow(g, {
      intent: "confirm",
      returnTo: "/settings/security/two-step",
      session,
      claims: { sub, email: "linked.google@example.com" },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toEqual({
      status: "confirmed",
      confirmedUntil: wire(NOW.add({ minutes: 10 })),
      returnTo: "/settings/security/two-step",
    });
    expect(ms((await sessionsOf(h, user.id))[0]?.["confirmed_at"])).toBe(NOW.epochMilliseconds);
  });

  it("TP-6.9 (A-129): valid with emailVerified false → { status: confirmed } (confirm matches by sub only); the session's confirmed_at = now", async () => {
    const { user, sub, session } = await googleOnlyUser();

    const { complete } = await runWebFlow(g, {
      intent: "confirm",
      returnTo: "/settings/security",
      session,
      claims: { sub, email: "linked.google@example.com", emailVerified: false },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toEqual({
      status: "confirmed",
      confirmedUntil: wire(NOW.add({ minutes: 10 })),
      returnTo: "/settings/security",
    });
    expect(ms((await sessionsOf(h, user.id))[0]?.["confirmed_at"])).toBe(NOW.epochMilliseconds);
  });

  it("TP-6.9x: after confirming, a sensitive action no longer needs step-up (me.twoStepSetup → 200)", async () => {
    const { sub, session } = await googleOnlyUser();
    await runWebFlow(g, {
      intent: "confirm",
      session,
      claims: { sub, email: "linked.google@example.com" },
    });

    const res = await call(
      g.app,
      "POST",
      "/me/two-step/setup",
      {},
      {
        client: "web/1",
        headers: { cookie: `__Secure-budmon_at=${session.accessToken}` },
      },
    );

    expect(res.status, res.body).toBe(200);
  });
});

describe("TP-6.11: disconnecting Google (F-87)", () => {
  const disconnect = (accessToken: string) =>
    call(g.app, "POST", "/me/google/disconnect", {}, { headers: bearer(accessToken) });

  it("TP-6.11: a linked user with a password, with step-up → { ok: true }; the identity removed; google_unlinked recorded and emailed; no session revoked", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
    const session = await sessionFactory(h, { userId: user.id, now: NOW });
    const other = await sessionFactory(h, { userId: user.id, now: NOW });

    const res = await disconnect(session.accessToken);

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
    expect(await kinds(user.id)).toEqual(["google_unlinked"]);
    const jobs = await emailJobs(g, "google_unlinked");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.refId).toBe(user.id);
    const sessions = await sessionsOf(h, user.id);
    expect(sessions.map((s) => s["id"]).sort()).toEqual(
      [session.sessionId, other.sessionId].sort(),
    );
    expect(sessions.every((s) => s["revoked_at"] === null)).toBe(true);
  });

  it("TP-6.11: a linked Google-only user, with step-up → 409 PASSWORD_REQUIRED; the identity kept", async () => {
    const user = await userFactory(h);
    await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
    const session = await sessionFactory(h, { userId: user.id, now: NOW, authMethod: "google" });

    const res = await disconnect(session.accessToken);

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual({
      defined: true,
      code: "PASSWORD_REQUIRED",
      status: 409,
      message: "Password required",
    });
    expect(await googleIdentityOf(h, user.id)).toBeDefined();
    expect(await kinds(user.id)).toEqual([]);
  });

  it("TP-6.11: a user with no linked Google, with step-up → 404 NOT_FOUND", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW });

    const res = await disconnect(session.accessToken);

    expect(res.status).toBe(404);
    expect(errorOf(res).code).toBe("NOT_FOUND");
    expect(await kinds(user.id)).toEqual([]);
  });

  it("TP-6.11x: without step-up → 403 CONFIRMATION_REQUIRED (factor password for a password user, google for a Google-only one); nothing removed", async () => {
    const withPassword = await userFactory(h);
    await passwordFactory(h, withPassword.id);
    await googleIdentityFactory(h, {
      userId: withPassword.id,
      email: withPassword.email,
      now: NOW,
    });
    const s1 = await sessionFactory(h, { userId: withPassword.id, now: NOW, confirmedAt: STALE });
    const googleOnly = await userFactory(h);
    await googleIdentityFactory(h, { userId: googleOnly.id, email: googleOnly.email, now: NOW });
    const s2 = await sessionFactory(h, { userId: googleOnly.id, now: NOW, confirmedAt: STALE });

    const a = await disconnect(s1.accessToken);
    const b = await disconnect(s2.accessToken);

    expect(errorOf(a)).toEqual(confirmationRequired("password"));
    expect(errorOf(b)).toEqual(confirmationRequired("google"));
    expect(await googleIdentityOf(h, withPassword.id)).toBeDefined();
  });
});
