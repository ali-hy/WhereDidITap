// Google sign-in resolution (identity LLD §4.7 F-86 sign_in, F-51; HLD D-7) through the whole web
// flow over HTTP, against §10.1's fake Google. TP-6.5, TP-6.6, plus extra cases ending in "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import {
  banFactory,
  googleIdentityFactory,
  passwordFactory,
  userFactory,
} from "../../factories/identity.js";
import { cookieHeader, cookieJar, T0, type FakeIdToken } from "../../support/identity.js";
import {
  ACCESS_COOKIE,
  ACCOUNT_CLOSED,
  buildGoogleApi,
  CHALLENGE_COOKIE,
  challengeRows,
  googleAccountUnknown,
  googleIdentityCount,
  googleIdentityOf,
  GOOGLE_ACCOUNT_NOT_ALLOWED,
  GOOGLE_EMAIL_UNVERIFIED,
  GOOGLE_OTHER_ACCOUNT_LINKED,
  runWebFlow,
  sessionsOf,
  TOKEN,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { call, errorOf } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { codeAt, wrongCode } from "../../support/totp.js";
import { emailJobs, SECRET_BYTES, securityEvents, twoStepUser } from "../../support/twoStep.js";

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
  g.fake.reset();
  g.clock.set(T0);
});

/** A Google sign-in (web, cookie delivery) with `claims`; returns the complete response. */
const signIn = async (claims: FakeIdToken) =>
  (await runWebFlow(g, { intent: "sign_in", claims })).complete;

const kinds = async (userId: string): Promise<string[]> =>
  (await securityEvents(h, userId)).map((e) => e.kind).sort();

const sessionCount = async (): Promise<number> =>
  Number((await h.executeSql("SELECT count(*)::int AS n FROM sessions")).rows[0]?.["n"]);

describe("TP-6.5: Google sign-in resolution (F-86 sign_in)", () => {
  it("TP-6.5: a linked sub → signed in: a google session, cookies set, the identity's last use recorded, sign_in_succeeded", async () => {
    const user = await userFactory(h);
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });

    const res = await signIn({ sub, email: user.email });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toEqual({
      status: "signed_in",
      tokens: null,
      recoveryCodesLeft: null,
      returnTo: "/",
    });
    expect(cookieJar(res)[ACCESS_COOKIE]).toMatch(TOKEN("bma"));
    const sessions = await sessionsOf(h, user.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      auth_method: "google",
      delivery: "cookie",
      client_kind: "web",
    });
    expect(ms((await googleIdentityOf(h, user.id))?.["last_used_at"])).toBe(NOW.epochMilliseconds);
    expect(await kinds(user.id)).toEqual(["sign_in_succeeded"]);
  });

  it("TP-6.5x: a linked sub signs in even when Google doesn't report the email verified (the link decides, not the email)", async () => {
    const user = await userFactory(h);
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });

    const res = await signIn({ sub, email: user.email, emailVerified: false });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in" });
  });

  it("TP-6.5: a linked sub whose user is pending deletion by the owner → 403 ACCOUNT_CLOSED; no session", async () => {
    const user = await userFactory(h, {
      status: "pending_deletion",
      deletionRequestedAt: new Date(NOW.epochMilliseconds),
      deletionScheduledFor: new Date(NOW.add({ hours: 24 * 7 }).epochMilliseconds),
      deletionRequestedBy: "owner",
    });
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });

    const res = await signIn({ sub, email: user.email });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(ACCOUNT_CLOSED);
    expect(await sessionCount()).toBe(0);
  });

  it("TP-6.5x: a linked sub whose user asked for deletion themselves → signed in (closed means not requested by self)", async () => {
    const user = await userFactory(h, {
      status: "pending_deletion",
      deletionRequestedAt: new Date(NOW.epochMilliseconds),
      deletionScheduledFor: new Date(NOW.add({ hours: 24 * 7 }).epochMilliseconds),
      deletionRequestedBy: "self",
    });
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });

    const res = await signIn({ sub, email: user.email });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in" });
  });

  it("TP-6.5: unverified email e of an existing user, and an unverified unknown address → GOOGLE_EMAIL_UNVERIFIED with byte-identical bodies; nothing linked, no session", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);

    const known = await signIn({ sub: "s-unv-1", email: user.email, emailVerified: false });
    const unknown = await signIn({
      sub: "s-unv-2",
      email: "nobody-here@example.com",
      emailVerified: false,
    });

    expect(known.status).toBe(400);
    expect(errorOf(known)).toEqual(GOOGLE_EMAIL_UNVERIFIED);
    expect(unknown.status).toBe(400);
    expect(unknown.body).toBe(known.body);
    expect(await googleIdentityCount(h)).toBe(0);
    expect(await sessionCount()).toBe(0);
  });

  it("TP-6.5: verified, no matching user → 404 GOOGLE_ACCOUNT_UNKNOWN { email } (normalised)", async () => {
    const res = await signIn({ sub: "s-unknown", email: " Stranger@Example.COM " });

    expect(res.status).toBe(404);
    expect(errorOf(res)).toEqual(googleAccountUnknown("stranger@example.com"));
    expect(await sessionCount()).toBe(0);
  });

  it("TP-6.5: verified e of a user without Google (no two-step) → linked, signed in, google_linked_auto and the google_linked email", async () => {
    const user = await userFactory(h);
    await passwordFactory(h, user.id);

    const res = await signIn({ sub: "s-auto", email: user.email.toUpperCase() });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in", tokens: null });
    const identity = await googleIdentityOf(h, user.id);
    expect(identity).toMatchObject({ google_sub: "s-auto", email_at_link: user.email });
    expect(ms(identity?.["linked_at"])).toBe(NOW.epochMilliseconds);
    expect(await kinds(user.id)).toEqual(["google_linked_auto", "sign_in_succeeded"].sort());
    const jobs = await emailJobs(g, "google_linked");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.refId).toBe(user.id);
    expect((await sessionsOf(h, user.id))[0]).toMatchObject({ auth_method: "google" });
  });

  it("TP-6.5x: verified e of a user pending deletion by the owner → ACCOUNT_CLOSED; nothing linked", async () => {
    const user = await userFactory(h, {
      status: "pending_deletion",
      deletionRequestedAt: new Date(NOW.epochMilliseconds),
      deletionScheduledFor: new Date(NOW.add({ hours: 24 * 7 }).epochMilliseconds),
      deletionRequestedBy: "owner",
    });

    const res = await signIn({ sub: "s-closed", email: user.email });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(ACCOUNT_CLOSED);
    expect(await googleIdentityCount(h)).toBe(0);
  });

  it("TP-6.5: verified email of U2, who has another Google identity → 409 GOOGLE_OTHER_ACCOUNT_LINKED; U2's identity unchanged", async () => {
    const u2 = await userFactory(h);
    const { sub } = await googleIdentityFactory(h, { userId: u2.id, email: u2.email, now: NOW });

    const res = await signIn({ sub: "s-another", email: u2.email });

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual(GOOGLE_OTHER_ACCOUNT_LINKED);
    expect((await googleIdentityOf(h, u2.id))?.["google_sub"]).toBe(sub);
    expect(await googleIdentityCount(h)).toBe(1);
  });

  it("TP-6.5: a banned Google email → 403 GOOGLE_ACCOUNT_NOT_ALLOWED", async () => {
    await banFactory(h, { email: "banned@example.com", now: NOW });

    const res = await signIn({ sub: "s-banned", email: "Banned@Example.com" });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_NOT_ALLOWED);
    expect(await sessionCount()).toBe(0);
  });

  it("TP-6.5x: a linked sub whose Google email is banned → GOOGLE_ACCOUNT_NOT_ALLOWED (every intent checks the ban first)", async () => {
    const user = await userFactory(h);
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });
    await banFactory(h, { email: "linked-banned@example.com", now: NOW });

    const res = await signIn({ sub, email: "linked-banned@example.com" });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_NOT_ALLOWED);
    expect(await sessionCount()).toBe(0);
  });
});

describe("TP-6.6: an automatic link is committed only after two-step (D-7 rule 2)", () => {
  /** Google sign-in for the two-step user; asserts two_step_required and returns the cookie. */
  async function googleToTwoStep(sub: string, email: string): Promise<string> {
    const res = await signIn({ sub, email });
    expect(res.status, res.body).toBe(200);
    const body = res.json() as { status: string; challengeToken: unknown; returnTo: string };
    expect(body).toMatchObject({
      status: "two_step_required",
      challengeToken: null,
      returnTo: "/",
    });
    const challenge = cookieJar(res)[CHALLENGE_COOKIE] ?? "";
    expect(challenge).toMatch(TOKEN("bmc"));
    return challenge;
  }

  const verify = (challenge: string, code: string) =>
    call(
      g.app,
      "POST",
      "/auth/two-step/verify",
      { code, tokenDelivery: "cookie" },
      { client: "web/1", headers: { cookie: cookieHeader({ [CHALLENGE_COOKIE]: challenge }) } },
    );

  it("TP-6.6: two_step_required with no google_identities row; after 5 wrong codes still none; a new flow with the right code links (google_linked_auto, the google_linked email) and signs in with a google session", async () => {
    const { user } = await twoStepUser(g, { now: NOW });

    // The first flow: held, not committed.
    const first = await googleToTwoStep("s-2fa", user.email);
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
    const held = (await challengeRows(h, "two_step"))[0]?.["data"];
    expect(held).toMatchObject({
      method: "google",
      pendingLink: { sub: "s-2fa", email: user.email },
    });

    // Five wrong codes: the fifth ends the challenge; still nothing linked.
    const wrong = wrongCode(SECRET_BYTES, NOW);
    const answers: { status: number; code: string }[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await verify(first, wrong);
      answers.push({ status: res.status, code: errorOf(res).code });
    }
    expect(answers.slice(0, 4).every((a) => a.code === "TWO_STEP_CODE_INVALID")).toBe(true);
    expect(answers[4]).toEqual({ status: 401, code: "TWO_STEP_CHALLENGE_EXPIRED" });
    expect(await googleIdentityOf(h, user.id)).toBeUndefined();
    expect(await kinds(user.id)).not.toContain("google_linked_auto");
    expect(await emailJobs(g, "google_linked")).toEqual([]);

    // A new flow, the right code: linked and signed in.
    const second = await googleToTwoStep("s-2fa", user.email);
    const res = await verify(second, codeAt(SECRET_BYTES, NOW));

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in", tokens: null });
    expect(await googleIdentityOf(h, user.id)).toMatchObject({
      google_sub: "s-2fa",
      email_at_link: user.email,
    });
    expect(await kinds(user.id)).toContain("google_linked_auto");
    const jobs = await emailJobs(g, "google_linked");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.refId).toBe(user.id);
    const sessions = await sessionsOf(h, user.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ auth_method: "google" });
  });

  it("TP-6.6x: a linked two-step user's Google sign-in also asks for the code, and the session is a google one", async () => {
    const { user } = await twoStepUser(g, { now: NOW });
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });

    const challenge = await googleToTwoStep(sub, user.email);
    const res = await verify(challenge, codeAt(SECRET_BYTES, NOW));

    expect(res.status, res.body).toBe(200);
    expect((await sessionsOf(h, user.id))[0]).toMatchObject({ auth_method: "google" });
    expect(await googleIdentityCount(h)).toBe(1);
  });
});
