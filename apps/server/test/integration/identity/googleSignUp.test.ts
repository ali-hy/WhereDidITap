// Google sign-up from an invitation (identity LLD §4.7 F-86 sign_up; F-41's Google method and its
// A-50 order) through the web flow and invitations.accept over HTTP, against §10.1's fake Google.
// TP-6.7 (with A-129's unverified cases), TP-6.35, plus extra cases ending in "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal, uuidv7Generator } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import * as challengesRepo from "../../../src/identity/challengesRepo.js";
import * as invitationsRepo from "../../../src/identity/invitationsRepo.js";
import * as settingsRepo from "../../../src/identity/settingsRepo.js";
import { generateToken, hashToken } from "../../../src/identity/tokens.js";
import {
  banFactory,
  googleIdentityFactory,
  invitationFactory,
  userFactory,
} from "../../factories/identity.js";
import { T0, type FakeIdToken } from "../../support/identity.js";
import {
  buildGoogleApi,
  challengeRows,
  flowOf,
  googleCallback,
  googleComplete,
  googleIdentityCount,
  googleIdentityOf,
  GOOGLE_ACCOUNT_IN_USE,
  GOOGLE_ACCOUNT_NOT_ALLOWED,
  googleStart,
  handoffOf,
  runWebFlow,
  sessionsOf,
  sha256Bytes,
  SIGNUP_TICKET_INVALID,
  TOKEN,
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
  g.fake.reset();
  g.clock.set(T0);
});

async function invitation(
  input: Partial<Parameters<typeof invitationFactory>[1]> = {},
): Promise<{ invitationId: string; token: string; email: string }> {
  const email = input.email ?? `invitee-${nextIp().replaceAll(".", "-")}@example.com`;
  const { invitationId, token } = await invitationFactory(h, {
    email,
    now: NOW,
    withToken: true,
    ...input,
  });
  if (token === null) throw new Error("no token");
  return { invitationId, token, email };
}

/** The Google sign-up flow for `inv` with `claims`; returns the complete response. */
const signUpFlow = async (inv: { token: string }, claims: FakeIdToken) =>
  (
    await runWebFlow(g, {
      intent: "sign_up",
      invitationToken: inv.token,
      returnTo: "/invite",
      claims,
    })
  ).complete;

/** The sign-up ticket from a successful sign-up flow. */
async function ticketFor(inv: { token: string }, claims: FakeIdToken): Promise<string> {
  const res = await signUpFlow(inv, claims);
  expect(res.status, res.body).toBe(200);
  return (res.json() as { signUpTicket: string }).signUpTicket;
}

const acceptWithTicket = (token: string, ticket: string) =>
  call(g.app, "POST", "/invitations/accept", {
    token,
    displayName: "Mona Hassan",
    locale: "en",
    timeZone: "Africa/Cairo",
    baseCurrency: "USD",
    method: { kind: "google", ticket },
    tokenDelivery: "body",
  });

const userByEmail = async (email: string) =>
  (await h.executeSql("SELECT * FROM users WHERE email = $1", [email])).rows[0];

const countUsers = async (): Promise<number> =>
  Number((await h.executeSql("SELECT count(*)::int AS n FROM users")).rows[0]?.["n"]);

const invitationStatus = async (id: string) =>
  (await h.executeSql("SELECT status FROM invitations WHERE id = $1", [id])).rows[0]?.["status"];

const ticketRow = async (ticket: string) =>
  (await challengeRows(h, "google_signup")).find((r) =>
    (r["token_hash"] as Buffer).equals(sha256Bytes(ticket)),
  );

const passwordRow = async (userId: string) =>
  (await h.executeSql("SELECT user_id FROM password_credentials WHERE user_id = $1", [userId]))
    .rows[0];

describe("TP-6.7: Google sign-up with a ticket (F-86 sign_up, F-41)", () => {
  it("TP-6.7: the sign-up flow for I1 → a ticket bound to I1 for 30 minutes; accepting I1 with it creates the user with the invited email, a Google identity and no password, and consumes the ticket", async () => {
    const i1 = await invitation({ email: "mona@example.com" });

    const complete = await signUpFlow(i1, {
      sub: "s-new",
      email: "Mona@Example.com",
      name: "Mona Hassan",
    });

    expect(complete.status, complete.body).toBe(200);
    const body = complete.json() as { signUpTicket: string };
    expect(body).toEqual({
      status: "sign_up",
      signUpTicket: body.signUpTicket,
      googleEmail: "mona@example.com",
      suggestedName: "Mona Hassan",
      returnTo: "/invite",
    });
    expect(body.signUpTicket).toMatch(TOKEN("bmt"));
    const row = await ticketRow(body.signUpTicket);
    expect(row?.["invitation_id"]).toBe(i1.invitationId);
    expect(row?.["consumed_at"]).toBeNull();
    expect(ms(row?.["expires_at"])).toBe(NOW.add({ minutes: 30 }).epochMilliseconds);
    expect(await countUsers()).toBe(0);

    const res = await acceptWithTicket(i1.token, body.signUpTicket);

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in" });
    const user = await userByEmail("mona@example.com");
    expect(user).toBeDefined();
    const userId = String(user?.["id"]);
    expect(await googleIdentityOf(h, userId)).toMatchObject({
      google_sub: "s-new",
      email_at_link: "mona@example.com",
    });
    expect(await passwordRow(userId)).toBeUndefined();
    expect((await ticketRow(body.signUpTicket))?.["consumed_at"]).not.toBeNull();
    expect(await invitationStatus(i1.invitationId)).toBe("accepted");
    expect((await sessionsOf(h, userId))[0]).toMatchObject({ auth_method: "sign_up" });
  });

  it("TP-6.7x: suggestedName is null when Google gives no name", async () => {
    const i1 = await invitation();

    const res = await signUpFlow(i1, { sub: "s-noname", email: i1.email, name: null });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "sign_up", suggestedName: null });
  });

  it("TP-6.7: accepting I2 with I1's ticket → 400 SIGNUP_TICKET_INVALID; no user; I2 still pending; the ticket unconsumed", async () => {
    const i1 = await invitation();
    const i2 = await invitation();
    const ticket = await ticketFor(i1, { sub: "s-i1", email: i1.email });

    const res = await acceptWithTicket(i2.token, ticket);

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(SIGNUP_TICKET_INVALID);
    expect(await countUsers()).toBe(0);
    expect(await invitationStatus(i2.invitationId)).toBe("pending");
    expect((await ticketRow(ticket))?.["consumed_at"]).toBeNull();
  });

  it("TP-6.7: the ticket 30 min + 1 ms after it was issued → 400 SIGNUP_TICKET_INVALID; no user", async () => {
    const i1 = await invitation();
    const ticket = await ticketFor(i1, { sub: "s-late", email: i1.email });
    g.clock.advance({ minutes: 30, milliseconds: 1 });

    const res = await acceptWithTicket(i1.token, ticket);

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(SIGNUP_TICKET_INVALID);
    expect(await countUsers()).toBe(0);
  });

  it("TP-6.7: a ticket consumed in setup (F-12) while its invitation is still pending → 400 SIGNUP_TICKET_INVALID; no user; the invitation still pending", async () => {
    const i1 = await invitation();
    const ticket = await ticketFor(i1, { sub: "s-used", email: i1.email });
    const row = await ticketRow(ticket);
    await challengesRepo.consume(h, String(row?.["id"]), new Date(NOW.epochMilliseconds));

    const res = await acceptWithTicket(i1.token, ticket);

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(SIGNUP_TICKET_INVALID);
    expect(await countUsers()).toBe(0);
    expect(await invitationStatus(i1.invitationId)).toBe("pending");
  });

  it("TP-6.7: reusing the ticket after the successful sign-up → 409 INVITATION_USED { recent: true, inviterName, origin } (F-41 step 4.1 runs before the ticket, A-50, A-123); still one user and one Google identity", async () => {
    const inviter = await userFactory(h, { displayName: "Dev Owner" });
    const i1 = await invitation({ inviterUserId: inviter.id });
    const ticket = await ticketFor(i1, { sub: "s-reuse", email: i1.email });
    const first = await acceptWithTicket(i1.token, ticket);
    expect(first.status, first.body).toBe(200);
    g.clock.advance({ minutes: 1 });

    const res = await acceptWithTicket(i1.token, ticket);

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual({
      defined: true,
      code: "INVITATION_USED",
      status: 409,
      message: "Invitation already used",
      data: { recent: true, inviterName: "Dev Owner", origin: "direct" },
    });
    expect(await countUsers()).toBe(2);
    expect(await googleIdentityCount(h)).toBe(1);
  });

  it("TP-6.7x: a well-formed ticket that was never issued → 400 SIGNUP_TICKET_INVALID", async () => {
    const i1 = await invitation();

    const res = await acceptWithTicket(i1.token, generateToken("ticket"));

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(SIGNUP_TICKET_INVALID);
  });

  it("TP-6.7: the Google sub linked to another user meanwhile → 409 GOOGLE_ACCOUNT_IN_USE; no new user; the ticket unconsumed", async () => {
    const i1 = await invitation();
    const ticket = await ticketFor(i1, { sub: "s-taken", email: i1.email });
    const other = await userFactory(h);
    await googleIdentityFactory(h, {
      userId: other.id,
      email: other.email,
      now: NOW,
      sub: "s-taken",
    });

    const res = await acceptWithTicket(i1.token, ticket);

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_IN_USE);
    expect(await userByEmail(i1.email)).toBeUndefined();
    expect((await ticketRow(ticket))?.["consumed_at"]).toBeNull();
  });

  it("TP-6.7: the Google email banned meanwhile → 403 GOOGLE_ACCOUNT_NOT_ALLOWED; no user", async () => {
    const i1 = await invitation({ email: "invited@example.com" });
    const ticket = await ticketFor(i1, { sub: "s-ban", email: "google-self@example.com" });
    await banFactory(h, { email: "google-self@example.com", now: NOW });

    const res = await acceptWithTicket(i1.token, ticket);

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_NOT_ALLOWED);
    expect(await countUsers()).toBe(0);
  });

  it("TP-6.7: a Google email other than the invited one → the user's email is the invited email; the identity keeps the Google email", async () => {
    const i1 = await invitation({ email: "invited-here@example.com" });
    const ticket = await ticketFor(i1, { sub: "s-diff", email: "Personal@Gmail.example" });

    const res = await acceptWithTicket(i1.token, ticket);

    expect(res.status, res.body).toBe(200);
    expect(await userByEmail("personal@gmail.example")).toBeUndefined();
    const user = await userByEmail("invited-here@example.com");
    expect(await googleIdentityOf(h, String(user?.["id"]))).toMatchObject({
      google_sub: "s-diff",
      email_at_link: "personal@gmail.example",
    });
  });

  it("TP-6.7 (A-129): an unverified Google email other than the invited one → sign_up with it as googleEmail; the accept creates the user with the invited email and a Google identity with that sub and email_at_link, as for a verified one", async () => {
    const i1 = await invitation({ email: "invited-unverified@example.com" });

    const complete = await signUpFlow(i1, {
      sub: "s-unverified",
      email: "Unverified.Self@Gmail.example",
      emailVerified: false,
      name: "Una Verified",
    });

    expect(complete.status, complete.body).toBe(200);
    const body = complete.json() as { signUpTicket: string };
    expect(body).toEqual({
      status: "sign_up",
      signUpTicket: body.signUpTicket,
      googleEmail: "unverified.self@gmail.example",
      suggestedName: "Una Verified",
      returnTo: "/invite",
    });

    const res = await acceptWithTicket(i1.token, body.signUpTicket);

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in" });
    expect(await userByEmail("unverified.self@gmail.example")).toBeUndefined();
    const user = await userByEmail("invited-unverified@example.com");
    expect(user).toBeDefined();
    expect(await googleIdentityOf(h, String(user?.["id"]))).toMatchObject({
      google_sub: "s-unverified",
      email_at_link: "unverified.self@gmail.example",
    });
  });

  it("TP-6.7 (A-129): an unverified, banned Google email → 403 GOOGLE_ACCOUNT_NOT_ALLOWED (the ban applies whether verified or not); no ticket, no user", async () => {
    const i1 = await invitation({ email: "invited-banned-unverified@example.com" });
    await banFactory(h, { email: "banned-unverified@example.com", now: NOW });

    const res = await signUpFlow(i1, {
      sub: "s-banned-unverified",
      email: "banned-unverified@example.com",
      emailVerified: false,
    });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_NOT_ALLOWED);
    expect(await challengeRows(h, "google_signup")).toEqual([]);
    expect(await countUsers()).toBe(0);
  });

  it("TP-6.7x: completing a sign-up flow whose Google sub is already linked → 409 GOOGLE_ACCOUNT_IN_USE; no ticket", async () => {
    const i1 = await invitation();
    const other = await userFactory(h);
    await googleIdentityFactory(h, {
      userId: other.id,
      email: other.email,
      now: NOW,
      sub: "s-in-use",
    });

    const res = await signUpFlow(i1, { sub: "s-in-use", email: i1.email });

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_IN_USE);
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });

  it("TP-6.7x: the invitation revoked between the callback and completion → 410 INVITATION_REVOKED (F-86 re-checks it); no ticket", async () => {
    const i1 = await invitation();
    const flow = flowOf(
      await googleStart(g, { intent: "sign_up", invitationToken: i1.token, returnTo: "/invite" }),
    );
    const code = g.fake.codeFor({ sub: "s-rev", email: i1.email, nonce: flow.nonce });
    const handoff = handoffOf(await googleCallback(g, { code, state: flow.state }));
    await invitationsRepo.revoke(h, i1.invitationId, null, new Date(NOW.epochMilliseconds));

    const res = await googleComplete(g, handoff, { binding: flow.binding });

    expect(res.status).toBe(410);
    expect(errorOf(res)).toMatchObject({ code: "INVITATION_REVOKED", status: 410 });
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });

  it("TP-6.7x: a banned Google email at completion → 403 GOOGLE_ACCOUNT_NOT_ALLOWED; no ticket", async () => {
    const i1 = await invitation();
    await banFactory(h, { email: "banned-at-start@example.com", now: NOW });

    const res = await signUpFlow(i1, { sub: "s-b", email: "banned-at-start@example.com" });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(GOOGLE_ACCOUNT_NOT_ALLOWED);
    expect(await challengeRows(h, "google_signup")).toEqual([]);
  });
});

describe("TP-6.35: F-41 checks the invitation and the cap before the ticket (A-50)", () => {
  /** A valid google_signup ticket for `invitationId`, inserted as F-86 inserts it. */
  async function insertTicket(invitationId: string): Promise<string> {
    const ticket = generateToken("ticket");
    await challengesRepo.insert(h, {
      id: uuidv7Generator.next(),
      kind: "google_signup",
      tokenHash: hashToken(ticket),
      invitationId,
      data: {
        kind: "google_signup",
        claims: {
          sub: "s-a50",
          email: "a50@example.com",
          emailVerified: true,
          name: "A Fifty",
          iat: Math.floor(NOW.epochMilliseconds / 1000),
        },
      },
      expiresAt: new Date(NOW.add({ minutes: 30 }).epochMilliseconds),
    });
    return ticket;
  }

  async function expectNothingCreated(email: string, ticket: string): Promise<void> {
    expect(await userByEmail(email)).toBeUndefined();
    expect(await googleIdentityCount(h)).toBe(0);
    expect((await ticketRow(ticket))?.["consumed_at"]).toBeNull();
  }

  it("TP-6.35: I expired after the ticket was issued → 410 INVITATION_EXPIRED (not SIGNUP_TICKET_INVALID); the ticket still unconsumed; no user or Google identity", async () => {
    const inv = await invitation({ expiresAt: NOW.add({ minutes: 5 }) });
    const ticket = await insertTicket(inv.invitationId);
    g.clock.advance({ minutes: 6 });

    const res = await acceptWithTicket(inv.token, ticket);

    expect(res.status).toBe(410);
    expect(errorOf(res)).toMatchObject({ code: "INVITATION_EXPIRED", status: 410 });
    await expectNothingCreated(inv.email, ticket);
  });

  it("TP-6.35: I revoked → 410 INVITATION_REVOKED; the ticket still unconsumed; no user or Google identity", async () => {
    const inv = await invitation();
    const ticket = await insertTicket(inv.invitationId);
    await invitationsRepo.revoke(h, inv.invitationId, null, new Date(NOW.epochMilliseconds));

    const res = await acceptWithTicket(inv.token, ticket);

    expect(res.status).toBe(410);
    expect(errorOf(res)).toMatchObject({ code: "INVITATION_REVOKED", status: 410 });
    await expectNothingCreated(inv.email, ticket);
  });

  it("TP-6.35: the cap lowered to the user count → 409 USER_CAP_REACHED; the ticket still unconsumed; no user or Google identity", async () => {
    await userFactory(h);
    const inv = await invitation();
    const ticket = await insertTicket(inv.invitationId);
    await settingsRepo.setUserCap(h, await countUsers());

    const res = await acceptWithTicket(inv.token, ticket);

    expect(res.status).toBe(409);
    expect(errorOf(res)).toMatchObject({ code: "USER_CAP_REACHED", status: 409 });
    await expectNothingCreated(inv.email, ticket);
  });

  it("TP-6.35x: with the invitation and cap fine, the inserted ticket is accepted (the ticket path works on its own)", async () => {
    const inv = await invitation();
    const ticket = await insertTicket(inv.invitationId);

    const res = await acceptWithTicket(inv.token, ticket);

    expect(res.status, res.body).toBe(200);
    expect(await userByEmail(inv.email)).toBeDefined();
    expect((await ticketRow(ticket))?.["consumed_at"]).not.toBeNull();
  });
});
