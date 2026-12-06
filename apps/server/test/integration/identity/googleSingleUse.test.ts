// Google single use under A-125 (identity LLD §4.7 F-12 claimCallback, F-82, F-83, F-85; §7.1
// Idempotency) over HTTP, against §10.1's fake Google:
// - TP-6.42: the callback claims the state in a short transaction and holds no lock, row or
//   transaction during the token exchange; a claimed state is refused as unknown.
// - TP-6.43: once F-83's or F-85's checks pass, the hand-off or nonce stays consumed even when the
//   resolution fails (SAVEPOINT google_resolve); failed checks leave it untouched.
// Plus extra cases ending in "x" (test-architect additions, not LLD test-plan IDs).
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as challengesRepo from "../../../src/identity/challengesRepo.js";
import type { DbHandle } from "../../../src/platform/db/types.js";
import {
  googleIdentityFactory,
  invitationFactory,
  passwordFactory,
  sessionFactory,
  userFactory,
} from "../../factories/identity.js";
import type { InjectedResponse } from "../../support/api.js";
import { T0 } from "../../support/identity.js";
import {
  androidIdToken,
  answeredWithoutLockWait,
  APP_ORIGIN,
  buildGoogleApi,
  challengeRows,
  flowOf,
  googleAccountUnknown,
  googleAndroid,
  googleCallback,
  googleComplete,
  googleIdentityCount,
  googleNonce,
  googleStart,
  GOOGLE_OTHER_ACCOUNT_LINKED,
  GOOGLE_SIGNIN_FAILED,
  handoffOf,
  holdNextToken,
  onOtherConnection,
  runAndroidFlow,
  sessionsOf,
  sha256Bytes,
  TOKEN,
  untilReached,
  webSession,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { errorOf } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { securityEvents } from "../../support/twoStep.js";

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

/** A user with a password and a linked Google identity. */
async function linkedUser() {
  const user = await userFactory(h);
  await passwordFactory(h, user.id);
  const { sub } = await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
  return { user, sub };
}

/** A started sign_in flow and its challenge row's ID. */
async function startedSignIn() {
  const flow = flowOf(await googleStart(g, { intent: "sign_in", returnTo: "/" }));
  const id = String((await challengeRows(h, "google_web"))[0]?.["id"]);
  return { flow, id };
}

/** The auth_challenges row `id`, every column, or undefined. */
async function rowOf(id: string): Promise<Record<string, unknown> | undefined> {
  return (await h.executeSql("SELECT * FROM auth_challenges WHERE id = $1", [id])).rows[0];
}

const claimsOf = (row: Record<string, unknown> | undefined): unknown =>
  (row?.["data"] as Record<string, unknown> | undefined)?.["claims"];

/** The outcomes of the google_callback lines logged after record `from`. */
const callbackOutcomes = (from: number): unknown[] =>
  g.obs.capture
    .records()
    .slice(from)
    .filter((r) => r["event"] === "google_callback")
    .map((r) => r["outcome"]);

/** The number of pg-boss jobs of any kind. */
async function jobCount(): Promise<number> {
  return Number((await h.executeSql("SELECT count(*)::int AS n FROM pgboss.job")).rows[0]?.["n"]);
}

describe("TP-6.42: the callback holds nothing across the Google calls (F-82, F-12 claimCallback)", () => {
  it("TP-6.42 (a): mid-exchange the row isn't locked and is claimed (secondary_hash set, claims null, unconsumed); after release O/auth/google#h=bmh_… and the claims stored", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const held = holdNextToken(g, { sub, email: user.email, nonce: flow.nonce });
    const pending = googleCallback(g, { code: "4/held-a", state: flow.state });

    let midRow: Record<string, unknown> | undefined;
    try {
      await untilReached(held, pending);
      await onOtherConnection(g, (c) =>
        c.query("SELECT id FROM auth_challenges WHERE id = $1 FOR UPDATE NOWAIT", [id]),
      );
      midRow = await rowOf(id);
    } finally {
      held.release();
    }
    const handoff = handoffOf(await pending);

    expect(midRow?.["secondary_hash"]).toBeInstanceOf(Buffer);
    expect(claimsOf(midRow)).toBeNull();
    expect(midRow?.["consumed_at"]).toBeNull();
    expect(handoff).toMatch(TOKEN("bmh"));
    const after = await rowOf(id);
    expect(after?.["secondary_hash"]).toEqual(sha256Bytes(handoff));
    expect(midRow?.["secondary_hash"]).toEqual(sha256Bytes(handoff));
    expect(claimsOf(after)).toMatchObject({ sub, email: user.email, emailVerified: true });
    expect(after?.["consumed_at"]).toBeNull();
  });

  it("TP-6.42 (b): a second callback with the same state and code while the first exchange is pending → 303 /sign-in?error=google_failed (relative) without a Google call or a row change", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const held = holdNextToken(g, { sub, email: user.email, nonce: flow.nonce });
    const query = { code: "4/held-b", state: flow.state };
    const first = googleCallback(g, query);

    let second: InjectedResponse;
    let before: Record<string, unknown> | undefined;
    let afterSecond: Record<string, unknown> | undefined;
    try {
      await untilReached(held, first);
      before = await rowOf(id);
      second = await answeredWithoutLockWait(g, googleCallback(g, query), "the second callback");
      afterSecond = await rowOf(id);
    } finally {
      held.release();
    }
    const firstRes = await first;

    expect(second.status).toBe(303);
    expect(second.headers["location"]).toBe("/sign-in?error=google_failed");
    expect(afterSecond).toEqual(before);
    expect(g.fake.tokenRequests).toHaveLength(1);
    expect(handoffOf(firstRes)).toMatch(TOKEN("bmh"));
  });

  it("TP-6.42 (c): the same callback URL again after a success → /sign-in?error=google_failed with no second token request; the first hand-off still signs in", async () => {
    const { user, sub } = await linkedUser();
    const { flow } = await startedSignIn();
    const query = {
      code: g.fake.codeFor({ sub, email: user.email, nonce: flow.nonce }),
      state: flow.state,
    };
    const handoff = handoffOf(await googleCallback(g, query));

    const again = await googleCallback(g, query);
    const complete = await googleComplete(g, handoff, { binding: flow.binding });

    expect(again.status).toBe(303);
    expect(again.headers["location"]).toBe("/sign-in?error=google_failed");
    expect(g.fake.tokenRequests).toHaveLength(1);
    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toMatchObject({ status: "signed_in", returnTo: "/" });
    expect(await sessionsOf(h, user.id)).toHaveLength(1);
  });

  it("TP-6.42 (d): the row consumed from another connection during the exchange → O/auth/google#e=failed; claims still null; outcome failed logged once", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const consumedAt = new Date(NOW.epochMilliseconds);
    const held = holdNextToken(g, { sub, email: user.email, nonce: flow.nonce });
    const from = g.obs.capture.records().length;
    const pending = googleCallback(g, { code: "4/held-d", state: flow.state });

    try {
      await untilReached(held, pending);
      await onOtherConnection(g, async (c) => {
        await c.query("SELECT id FROM auth_challenges WHERE id = $1 FOR UPDATE NOWAIT", [id]);
        await c.query("UPDATE auth_challenges SET consumed_at = $2 WHERE id = $1", [
          id,
          consumedAt,
        ]);
      });
    } finally {
      held.release();
    }
    const res = await pending;

    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
    const row = await rowOf(id);
    expect(claimsOf(row)).toBeNull();
    expect(ms(row?.["consumed_at"])).toBe(consumedAt.getTime());
    expect(callbackOutcomes(from)).toEqual(["failed"]);
  });

  it("TP-6.42 (e): claimCallback → true on an unclaimed row (secondary_hash set); false on a claimed one and on a consumed one, which keep their secondary_hash", async () => {
    const { id: unclaimed } = await startedSignIn();
    await startedSignIn();
    const consumedId = String(
      (await challengeRows(h, "google_web")).find((r) => r["id"] !== unclaimed)?.["id"],
    );
    await challengesRepo.consume(h, consumedId, new Date(NOW.epochMilliseconds));
    const first = sha256Bytes("claim-1");
    const second = sha256Bytes("claim-2");

    const onUnclaimed = await challengesRepo.claimCallback(h, unclaimed, first);
    const onClaimed = await challengesRepo.claimCallback(h, unclaimed, second);
    const onConsumed = await challengesRepo.claimCallback(h, consumedId, second);

    expect(onUnclaimed).toBe(true);
    expect(onClaimed).toBe(false);
    expect(onConsumed).toBe(false);
    expect((await rowOf(unclaimed))?.["secondary_hash"]).toEqual(first);
    expect((await rowOf(consumedId))?.["secondary_hash"]).toBeNull();
  });

  it("TP-6.42x: the row purged during the exchange → O/auth/google#e=failed; nothing written; outcome failed", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const held = holdNextToken(g, { sub, email: user.email, nonce: flow.nonce });
    const from = g.obs.capture.records().length;
    const pending = googleCallback(g, { code: "4/held-purged", state: flow.state });

    try {
      await untilReached(held, pending);
      await onOtherConnection(g, async (c) => {
        await c.query("SELECT id FROM auth_challenges WHERE id = $1 FOR UPDATE NOWAIT", [id]);
        await c.query("DELETE FROM auth_challenges WHERE id = $1", [id]);
      });
    } finally {
      held.release();
    }
    const res = await pending;

    expect(res.headers["location"]).toBe(`${APP_ORIGIN}/auth/google#e=failed`);
    expect(await challengeRows(h, "google_web")).toEqual([]);
    expect(callbackOutcomes(from)).toEqual(["failed"]);
  });

  it("TP-6.42x: the state's 10 minutes pass during the exchange → still #h=… (the claim was in time); the hand-off expires 2 minutes after the fresh now", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const held = holdNextToken(g, { sub, email: user.email, nonce: flow.nonce });
    const pending = googleCallback(g, { code: "4/held-late", state: flow.state });

    try {
      await untilReached(held, pending);
      g.clock.advance({ minutes: 11 });
    } finally {
      held.release();
    }
    const handoff = handoffOf(await pending);

    expect(handoff).toMatch(TOKEN("bmh"));
    expect(ms((await rowOf(id))?.["expires_at"])).toBe(NOW.add({ minutes: 13 }).epochMilliseconds);
  });

  it("TP-6.42x: error=access_denied with an already claimed state → /sign-in?error=google_failed; the row stays unconsumed and its hand-off still signs in", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const code = g.fake.codeFor({ sub, email: user.email, nonce: flow.nonce });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));

    const denied = await googleCallback(g, { error: "access_denied", state: flow.state });
    const consumedAfterDenied = (await rowOf(id))?.["consumed_at"];
    const complete = await googleComplete(g, handoff, { binding: flow.binding });

    expect(denied.headers["location"]).toBe("/sign-in?error=google_failed");
    expect(consumedAfterDenied).toBeNull();
    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toMatchObject({ status: "signed_in" });
  });
});

describe("TP-6.43: a failed completion still consumes (F-83, F-85 consume-then-resolve)", () => {
  it("TP-6.43 (a): web sign_in for an unknown Google address → 404 GOOGLE_ACCOUNT_UNKNOWN with the challenge consumed; the same hand-off and binding again → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const { flow, id } = await startedSignIn();
    const code = g.fake.codeFor({
      sub: "s-stranger",
      email: "stranger@example.com",
      nonce: flow.nonce,
    });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));

    const first = await googleComplete(g, handoff, { binding: flow.binding });
    const consumedAfterFirst = (await rowOf(id))?.["consumed_at"];
    const second = await googleComplete(g, handoff, { binding: flow.binding });

    expect(first.status).toBe(404);
    expect(errorOf(first)).toEqual(googleAccountUnknown("stranger@example.com"));
    expect(consumedAfterFirst).toEqual(new Date(NOW.epochMilliseconds));
    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it("TP-6.43 (b): web link for U with another Google linked → 409 GOOGLE_OTHER_ACCOUNT_LINKED, then 400 GOOGLE_SIGNIN_FAILED; no google_identities row, security event or job added", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
      sub: "s-first",
    });
    const session = await webSession(h, user.id, { now: NOW });
    const flow = flowOf(await googleStart(g, { intent: "link", returnTo: "/" }, { session }));
    const code = g.fake.codeFor({
      sub: "s-second",
      email: "second@example.com",
      nonce: flow.nonce,
    });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));
    const eventsBefore = await securityEvents(h, user.id);
    const jobsBefore = await jobCount();

    const first = await googleComplete(g, handoff, { binding: flow.binding, session });
    const second = await googleComplete(g, handoff, { binding: flow.binding, session });

    expect(first.status).toBe(409);
    expect(errorOf(first)).toEqual(GOOGLE_OTHER_ACCOUNT_LINKED);
    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect((await challengeRows(h, "google_web"))[0]?.["consumed_at"]).not.toBeNull();
    expect(await googleIdentityCount(h)).toBe(1);
    expect(await securityEvents(h, user.id)).toEqual(eventsBefore);
    expect(await jobCount()).toBe(jobsBefore);
  });

  it("TP-6.43 (c): Android sign_in for an unknown address → 404 GOOGLE_ACCOUNT_UNKNOWN with the nonce consumed; the same ID token again → 400 GOOGLE_SIGNIN_FAILED", async () => {
    const { idToken, res: first } = await runAndroidFlow(g, {
      intent: "sign_in",
      claims: { sub: "s-droid-stranger", email: "droid-stranger@example.com" },
    });
    const consumedAfterFirst = (await challengeRows(h, "google_nonce"))[0]?.["consumed_at"];

    const second = await googleAndroid(g, { idToken });

    expect(first.status).toBe(404);
    expect(errorOf(first)).toEqual(googleAccountUnknown("droid-stranger@example.com"));
    expect(consumedAfterFirst).toEqual(new Date(NOW.epochMilliseconds));
    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
  });

  it("TP-6.43 (d): Android sign_up with expired invitation I → 410 INVITATION_EXPIRED; the same token with pending I2 → 400 GOOGLE_SIGNIN_FAILED; no google_signup challenge", async () => {
    const expired = await invitationFactory(h, {
      email: "droid-new@example.com",
      now: NOW.subtract({ hours: 24 * 8 }),
      withToken: true,
    });
    const pending = await invitationFactory(h, {
      email: "droid-new-2@example.com",
      now: NOW,
      withToken: true,
    });
    const { idToken, res: first } = await runAndroidFlow(g, {
      intent: "sign_up",
      invitationToken: expired.token ?? "",
      claims: { sub: "s-droid-new", email: "droid-new@example.com" },
    });
    const consumedAfterFirst = (await challengeRows(h, "google_nonce"))[0]?.["consumed_at"];

    const second = await googleAndroid(g, { idToken, invitationToken: pending.token ?? "" });

    expect(first.status).toBe(410);
    expect(errorOf(first)).toMatchObject({
      defined: true,
      code: "INVITATION_EXPIRED",
      status: 410,
    });
    expect(consumedAfterFirst).not.toBeNull();
    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });

  it("TP-6.43 (e): web: a wrong binding cookie → 400 GOOGLE_SIGNIN_FAILED with the challenge unconsumed; then the right one signs in", async () => {
    const { user, sub } = await linkedUser();
    const { flow, id } = await startedSignIn();
    const code = g.fake.codeFor({ sub, email: user.email, nonce: flow.nonce });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));

    const wrong = await googleComplete(g, handoff, { binding: `${flow.binding}x` });
    const consumedAfterWrong = (await rowOf(id))?.["consumed_at"];
    const right = await googleComplete(g, handoff, { binding: flow.binding });

    expect(wrong.status).toBe(400);
    expect(errorOf(wrong)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(consumedAfterWrong).toBeNull();
    expect(right.status, right.body).toBe(200);
    expect(right.json()).toMatchObject({ status: "signed_in" });
  });

  it("TP-6.43 (f): Android: a public nonce's token on me.googleAndroid → 400 GOOGLE_SIGNIN_FAILED with the nonce unconsumed; then on auth.googleAndroid it signs in", async () => {
    const { user, sub } = await linkedUser();
    const session = await sessionFactory(h, { userId: user.id, now: NOW });
    const { nonce } = (await googleNonce(g, "sign_in")).json() as { nonce: string };
    const idToken = androidIdToken(g, { sub, email: user.email, nonce });

    const onMe = await googleAndroid(g, { idToken }, { session });
    const consumedAfterMe = (await challengeRows(h, "google_nonce"))[0]?.["consumed_at"];
    const onAuth = await googleAndroid(g, { idToken });

    expect(onMe.status).toBe(400);
    expect(errorOf(onMe)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(consumedAfterMe).toBeNull();
    expect(onAuth.status, onAuth.body).toBe(200);
    expect(onAuth.json()).toMatchObject({ status: "signed_in" });
  });

  it("TP-6.43x: Android link (me.googleAndroid) for U with another Google linked → 409 GOOGLE_OTHER_ACCOUNT_LINKED with the nonce consumed, then 400 GOOGLE_SIGNIN_FAILED; nothing added", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW, sub: "s-one" });
    const session = await sessionFactory(h, { userId: user.id, now: NOW });
    const eventsBefore = await securityEvents(h, user.id);
    const jobsBefore = await jobCount();

    const { idToken, res: first } = await runAndroidFlow(g, {
      intent: "link",
      session,
      claims: { sub: "s-two", email: "two@example.com" },
    });
    const consumedAfterFirst = (await challengeRows(h, "google_nonce"))[0]?.["consumed_at"];
    const second = await googleAndroid(g, { idToken }, { session });

    expect(first.status).toBe(409);
    expect(errorOf(first)).toEqual(GOOGLE_OTHER_ACCOUNT_LINKED);
    expect(consumedAfterFirst).not.toBeNull();
    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await googleIdentityCount(h)).toBe(1);
    expect(await securityEvents(h, user.id)).toEqual(eventsBefore);
    expect(await jobCount()).toBe(jobsBefore);
  });

  it("TP-6.43x: web sign_up whose invitation expires between the callback and the completion → 410 INVITATION_EXPIRED with the challenge consumed; again → 400 GOOGLE_SIGNIN_FAILED; no google_signup challenge", async () => {
    const { token } = await invitationFactory(h, {
      email: "web-new@example.com",
      now: NOW,
      withToken: true,
      expiresAt: NOW.add({ minutes: 1 }),
    });
    const flow = flowOf(
      await googleStart(g, {
        intent: "sign_up",
        invitationToken: token ?? "",
        returnTo: "/invite",
      }),
    );
    const code = g.fake.codeFor({
      sub: "s-web-new",
      email: "web-new@example.com",
      nonce: flow.nonce,
    });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));
    g.clock.advance({ minutes: 1, milliseconds: 1 });

    const first = await googleComplete(g, handoff, { binding: flow.binding });
    const consumedAfterFirst = (await challengeRows(h, "google_web"))[0]?.["consumed_at"];
    const second = await googleComplete(g, handoff, { binding: flow.binding });

    expect(first.status).toBe(410);
    expect(errorOf(first)).toMatchObject({
      defined: true,
      code: "INVITATION_EXPIRED",
      status: 410,
    });
    expect(consumedAfterFirst).not.toBeNull();
    expect(second.status).toBe(400);
    expect(errorOf(second)).toEqual(GOOGLE_SIGNIN_FAILED);
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });
});
