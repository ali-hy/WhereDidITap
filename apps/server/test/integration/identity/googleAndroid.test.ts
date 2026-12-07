// The Android Google flow (identity LLD §4.7 F-84, F-85, F-86; §5.2, §5.3): a nonce, then an ID
// token from Credential Manager (aud = the web client, azp = an Android client), over HTTP against
// §10.1's fake Google's keys. TP-6.10, TP-6.49 (a) and (c), plus extra cases ending in "x".
// TP-6.10's "no Android IDs configured" case and TP-6.49 (b), (d) are in
// googleUnconfigured.test.ts.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import {
  googleIdentityFactory,
  invitationFactory,
  passwordFactory,
  sessionFactory,
  userFactory,
} from "../../factories/identity.js";
import { fakeGoogle, T0 } from "../../support/identity.js";
import {
  ANDROID_CLIENT_ID,
  androidIdToken,
  buildGoogleApi,
  challengeRows,
  confirmationRequired,
  googleAndroid,
  googleIdentityOf,
  googleNonce,
  GOOGLE_SIGNIN_FAILED,
  GOOGLE_UNAVAILABLE,
  runAndroidFlow,
  sessionsOf,
  sha256Bytes,
  TOKEN,
  WEB_CLIENT_ID,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { errorOf } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";

let g: GoogleApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
const STALE = NOW.subtract({ minutes: 11 });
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

/** A user with a linked Google identity. */
async function linkedUser() {
  const user = await userFactory(h);
  const { sub } = await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
  return { user, sub };
}

describe("TP-6.10: auth.googleNonce and auth.googleAndroid (F-84, F-85)", () => {
  it("TP-6.10x: auth.googleNonce stores a google_nonce challenge: sha256(nonce), intent, no user, 10 minutes", async () => {
    const res = await googleNonce(g, "sign_in");

    expect(res.status, res.body).toBe(200);
    const { nonce, expiresAt } = res.json() as { nonce: string; expiresAt: string };
    expect(nonce.length).toBeGreaterThanOrEqual(43);
    expect(expiresAt).toBe(wire(NOW.add({ minutes: 10 })));
    const rows = await challengeRows(h, "google_nonce");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["token_hash"]).toEqual(sha256Bytes(nonce));
    expect(rows[0]?.["user_id"]).toBeNull();
    expect(rows[0]?.["session_id"]).toBeNull();
    expect(rows[0]?.["data"]).toMatchObject({ kind: "google_nonce", intent: "sign_in" });
    expect(ms(rows[0]?.["expires_at"])).toBe(NOW.add({ minutes: 10 }).epochMilliseconds);
  });

  it('TP-6.10: nonce → an ID token with azp = the Android client → signed in, tokens in the body, returnTo "/" (A-123), an android google session; the nonce consumed', async () => {
    const { user, sub } = await linkedUser();

    const { res } = await runAndroidFlow(g, {
      intent: "sign_in",
      claims: { sub, email: user.email },
    });

    expect(res.status, res.body).toBe(200);
    const body = res.json() as {
      status: string;
      tokens: { accessToken: string; refreshToken: string } | null;
    };
    expect(body).toMatchObject({ status: "signed_in", recoveryCodesLeft: null, returnTo: "/" });
    expect(body.tokens?.accessToken).toMatch(TOKEN("bma"));
    expect(body.tokens?.refreshToken).toMatch(TOKEN("bmr"));
    const sessions = await sessionsOf(h, user.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      auth_method: "google",
      delivery: "bearer",
      client_kind: "android",
    });
    expect((await challengeRows(h, "google_nonce"))[0]?.["consumed_at"]).not.toBeNull();
  });

  it("TP-6.10: reusing the nonce → 400 GOOGLE_SIGNIN_FAILED; one session only", async () => {
    const { user, sub } = await linkedUser();
    const { idToken, res: first } = await runAndroidFlow(g, {
      intent: "sign_in",
      claims: { sub, email: user.email },
    });

    const again = await googleAndroid(g, { idToken });

    expect(first.status).toBe(200);
    expect(again.status).toBe(400);
    expect(errorOf(again)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await sessionsOf(h, user.id)).toHaveLength(1);
  });

  it("TP-6.10: a me nonce (from me.googleNonce) used on auth.googleAndroid → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const { user, sub } = await linkedUser();
    const session = await sessionFactory(h, { userId: user.id, now: NOW, authMethod: "google" });
    const nonceRes = await googleNonce(g, "confirm", { session });
    expect(nonceRes.status, nonceRes.body).toBe(200);
    const { nonce } = nonceRes.json() as { nonce: string };

    const res = await googleAndroid(g, {
      idToken: androidIdToken(g, { sub, email: user.email, nonce }),
    });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it("TP-6.10: azp = the web client → 400 GOOGLE_SIGNIN_FAILED (only Android clients are authorized parties)", async () => {
    const { user, sub } = await linkedUser();
    const { nonce } = (await googleNonce(g, "sign_in")).json() as { nonce: string };

    const res = await googleAndroid(g, {
      idToken: g.fake.idToken({
        sub,
        email: user.email,
        nonce,
        aud: WEB_CLIENT_ID,
        azp: WEB_CLIENT_ID,
      }),
    });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await sessionsOf(h, user.id)).toEqual([]);
  });

  it("TP-6.10x: a nonce that was never issued, and one past its 10 minutes → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const { user, sub } = await linkedUser();
    const { nonce } = (await googleNonce(g, "sign_in")).json() as { nonce: string };

    const unknown = await googleAndroid(g, {
      idToken: androidIdToken(g, { sub, email: user.email, nonce: "never-issued-nonce" }),
    });
    g.clock.advance({ minutes: 10, milliseconds: 1 });
    const late = await googleAndroid(g, {
      idToken: androidIdToken(g, { sub, email: user.email, nonce }),
    });

    expect(errorOf(unknown)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(errorOf(late)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it("TP-6.10: the JWKS endpoint unreachable → 503 GOOGLE_UNAVAILABLE with the nonce still unconsumed; once the keys load again the same token signs in (A-123)", async () => {
    const { user, sub } = await linkedUser();
    const { nonce } = (await googleNonce(g, "sign_in")).json() as { nonce: string };
    const idToken = androidIdToken(g, { sub, email: user.email, nonce });
    g.fake.failJwks(new TypeError("fetch failed"));

    const res = await googleAndroid(g, { idToken });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
    const rows = await challengeRows(h, "google_nonce");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["consumed_at"]).toBeNull();
    expect(await sessionsOf(h, user.id)).toEqual([]);

    g.fake.failJwks(null);
    const retry = await googleAndroid(g, { idToken });

    expect(retry.status, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ status: "signed_in" });
  });

  it("TP-6.10: a sign_up nonce with the token of an invitation that expired → 410 INVITATION_EXPIRED; no ticket", async () => {
    const { token } = await invitationFactory(h, {
      email: "droid-late@example.com",
      now: NOW,
      withToken: true,
      expiresAt: NOW.add({ minutes: 5 }),
    });
    const { nonce } = (await googleNonce(g, "sign_up")).json() as { nonce: string };
    g.clock.advance({ minutes: 6 });

    const res = await googleAndroid(g, {
      idToken: androidIdToken(g, { sub: "s-late", email: "droid-late@example.com", nonce }),
      invitationToken: token ?? "",
    });

    expect(res.status).toBe(410);
    expect(errorOf(res)).toMatchObject({ defined: true, code: "INVITATION_EXPIRED", status: 410 });
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });

  it("TP-6.10x: an ID token that doesn't verify (signed by another key) → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const { nonce } = (await googleNonce(g, "sign_in")).json() as { nonce: string };
    const forger = fakeGoogle({ clock: g.clock, clientId: WEB_CLIENT_ID, kid: g.fake.kid });

    const res = await googleAndroid(g, {
      idToken: forger.idToken({ nonce, azp: ANDROID_CLIENT_ID, aud: WEB_CLIENT_ID }),
    });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it("TP-6.10x: sign_up: a nonce for sign_up and the invitation token → a sign-up ticket bound to that invitation", async () => {
    const { invitationId, token } = await invitationFactory(h, {
      email: "droid@example.com",
      now: NOW,
      withToken: true,
    });

    const { res } = await runAndroidFlow(g, {
      intent: "sign_up",
      invitationToken: token ?? "",
      claims: { sub: "s-droid", email: "droid@example.com", name: "Droid Person" },
    });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      status: "sign_up",
      googleEmail: "droid@example.com",
      suggestedName: "Droid Person",
    });
    const ticket = (res.json() as { signUpTicket: string }).signUpTicket;
    expect(ticket).toMatch(TOKEN("bmt"));
    const row = (await challengeRows(h, "google_signup"))[0];
    expect(row?.["invitation_id"]).toBe(invitationId);
  });

  it("TP-6.10x: sign_up with a revoked invitation → 410 INVITATION_REVOKED (checked at completion); no ticket", async () => {
    const { token } = await invitationFactory(h, {
      email: "droid2@example.com",
      now: NOW,
      withToken: true,
      revokedAt: NOW,
    });

    const { res } = await runAndroidFlow(g, {
      intent: "sign_up",
      invitationToken: token ?? "",
      claims: { sub: "s-droid2", email: "droid2@example.com" },
    });

    expect(res.status).toBe(410);
    expect(errorOf(res)).toMatchObject({ code: "INVITATION_REVOKED" });
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });
});

describe("TP-6.10x: me.googleNonce and me.googleAndroid (link and confirm on Android)", () => {
  it("TP-6.10x: me.googleNonce(link) without step-up → 403 CONFIRMATION_REQUIRED { factor: password }", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW, confirmedAt: STALE });

    const res = await googleNonce(g, "link", { session });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(confirmationRequired("password"));
  });

  it("TP-6.10x: link: me.googleNonce(link) → me.googleAndroid → { status: linked }; the nonce row holds the session", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW });

    const { res } = await runAndroidFlow(g, {
      intent: "link",
      session,
      claims: { sub: "s-droid-link", email: "phone@example.com" },
    });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "linked" });
    expect(await googleIdentityOf(h, user.id)).toMatchObject({ google_sub: "s-droid-link" });
    const row = (await challengeRows(h, "google_nonce"))[0];
    expect(row?.["user_id"]).toBe(user.id);
    expect(row?.["session_id"]).toBe(session.sessionId);
  });

  it("TP-6.10x: a me nonce from session A used by session B → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const a = await sessionFactory(h, { userId: user.id, now: NOW });
    const b = await sessionFactory(h, { userId: user.id, now: NOW });
    const { nonce } = (await googleNonce(g, "link", { session: a })).json() as { nonce: string };

    const res = await googleAndroid(
      g,
      { idToken: androidIdToken(g, { sub: "s-ab", email: "ab@example.com", nonce }) },
      { session: b },
    );

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
  });

  it("TP-6.10x: a public (sign_in) nonce used on me.googleAndroid → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW });
    const { nonce } = (await googleNonce(g, "sign_in")).json() as { nonce: string };

    const res = await googleAndroid(
      g,
      { idToken: androidIdToken(g, { sub: "s-pub", email: "pub@example.com", nonce }) },
      { session },
    );

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it("TP-6.10x: confirm: me.googleNonce(confirm) → me.googleAndroid → { status: confirmed, confirmedUntil }; the session confirmed now", async () => {
    const { user, sub } = await linkedUser();
    const session = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      confirmedAt: STALE,
      authMethod: "google",
    });

    const { res } = await runAndroidFlow(g, {
      intent: "confirm",
      session,
      claims: { sub, email: user.email },
    });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      status: "confirmed",
      confirmedUntil: wire(NOW.add({ minutes: 10 })),
    });
    expect(ms((await sessionsOf(h, user.id))[0]?.["confirmed_at"])).toBe(NOW.epochMilliseconds);
  });
});

describe("TP-6.49: me.google* errors from §5.3 (F-84, F-85; A-127)", () => {
  const challengeCount = async (): Promise<unknown> =>
    (await h.executeSql("SELECT count(*)::int AS n FROM auth_challenges")).rows[0]?.["n"];

  it("TP-6.49 (a): me.googleNonce(confirm) for a user with no linked Google → 400 GOOGLE_ACCOUNT_MISMATCH with data {} (no email key); no challenge row added", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW, confirmedAt: STALE });
    const before = await challengeCount();

    const res = await googleNonce(g, "confirm", { session });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual({
      defined: true,
      code: "GOOGLE_ACCOUNT_MISMATCH",
      status: 400,
      message: "Wrong Google account",
      data: {},
    });
    expect(await challengeCount()).toBe(before);
  });

  it("TP-6.49 (c): me.googleNonce(link) after a step-up, then me.googleAndroid while the JWKS endpoint fails → 503 GOOGLE_UNAVAILABLE, the nonce unconsumed", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW });
    const nonceRes = await googleNonce(g, "link", { session });
    expect(nonceRes.status, nonceRes.body).toBe(200);
    const { nonce } = nonceRes.json() as { nonce: string };
    const idToken = androidIdToken(g, { sub: "s-49c", email: "tp649c@example.com", nonce });
    g.fake.failJwks(new TypeError("fetch failed"));

    const res = await googleAndroid(g, { idToken }, { session });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
    const rows = await challengeRows(h, "google_nonce");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["consumed_at"]).toBeNull();
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
  });
});
