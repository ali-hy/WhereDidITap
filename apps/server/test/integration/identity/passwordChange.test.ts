// Changing and adding a password while signed in: me.changePassword (F-73) and me.addPassword
// (F-74), through the real HTTP layer (identity LLD §4.6, §5.3, §6; HLD J-17, J-18, D-13).
// TP-5.8, TP-5.9, plus extra cases ending in "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import * as credentialsRepo from "../../../src/identity/credentialsRepo.js";
import {
  FACTORY_PASSWORD,
  googleIdentityFactory,
  passwordFactory,
  resetFactory,
  sessionFactory,
  userFactory,
  type FactorySession,
} from "../../factories/identity.js";
import { buildIdentityApi, T0, type IdentityApi } from "../../support/identity.js";
import { call, errorOf } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { bearer, emailJobs, securityEvents, twoStepUser } from "../../support/twoStep.js";

let api: IdentityApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
/** Confirmed 11 minutes ago: past CONFIRM_VALIDITY (10 min), so step-up is needed. */
const STALE = NOW.subtract({ minutes: 11 });
const NEW_PASSWORD = "violet staircase umbrella";

beforeAll(async () => {
  api = await buildIdentityApi();
  await api.container.boss.start();
  h = api.testDb.database.handle;
}, 60_000);

afterAll(async () => {
  await api.close();
});

beforeEach(async () => {
  await resetBetweenTests(api.testDb);
  api.clock.set(T0);
});

const change = (session: FactorySession, body: unknown) =>
  call(api.app, "POST", "/me/password/change", body, { headers: bearer(session.accessToken) });

const add = (session: FactorySession, body: unknown) =>
  call(api.app, "POST", "/me/password/add", body, { headers: bearer(session.accessToken) });

const confirmationRequired = (factor: string) => ({
  defined: true,
  code: "CONFIRMATION_REQUIRED",
  status: 403,
  message: "Confirmation required",
  data: { factor },
});
const PASSWORD_REUSED = {
  defined: true,
  code: "PASSWORD_REUSED",
  status: 400,
  message: "Password unchanged",
};
const PASSWORD_REQUIRED = {
  defined: true,
  code: "PASSWORD_REQUIRED",
  status: 409,
  message: "Password required",
};
const PASSWORD_ALREADY_SET = {
  defined: true,
  code: "PASSWORD_ALREADY_SET",
  status: 409,
  message: "Password already set",
};

const sessionRow = async (sessionId: string) =>
  (await h.executeSql("SELECT revoked_at, revoke_reason FROM sessions WHERE id = $1", [sessionId]))
    .rows[0];

const resetRow = async (resetId: string) =>
  (
    await h.executeSql("SELECT used_at, invalidated_at FROM password_resets WHERE id = $1", [
      resetId,
    ])
  ).rows[0];

const kinds = async (userId: string): Promise<string[]> =>
  (await securityEvents(h, userId)).map((e) => e.kind).sort();

const passwordIs = async (userId: string, password: string): Promise<boolean> => {
  const stored = await credentialsRepo.getPasswordHash(h, userId);
  return api.container.identity.deps.hasher.verify(stored?.hash ?? null, password);
};

/**
 * A password user with the caller's session (`current`, confirmed at `confirmedAt`, default now),
 * two other live sessions and one outstanding reset link (TP-5.8's setup, A-113).
 */
async function passwordUserWithSessions(confirmedAt: Temporal.Instant = NOW) {
  const user = await userFactory(h);
  await passwordFactory(h, user.id);
  const current = await sessionFactory(h, { userId: user.id, now: NOW, confirmedAt });
  const otherA = await sessionFactory(h, { userId: user.id, now: NOW });
  const otherB = await sessionFactory(h, {
    userId: user.id,
    now: NOW,
    clientKind: "web",
    delivery: "cookie",
  });
  const { resetId } = await resetFactory(h, { userId: user.id, now: NOW });
  return { user, current, otherA, otherB, resetId };
}

/**
 * A Google-only user with the caller's session confirmed at `confirmedAt`, one other session and
 * one outstanding (`password_set`) reset link (TP-5.9's setup, A-113).
 */
async function googleOnlyWithSessions(confirmedAt: Temporal.Instant = NOW) {
  const user = await userFactory(h);
  await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
  const current = await sessionFactory(h, {
    userId: user.id,
    now: NOW,
    confirmedAt,
    authMethod: "google",
  });
  const other = await sessionFactory(h, { userId: user.id, now: NOW, authMethod: "google" });
  const { resetId } = await resetFactory(h, { userId: user.id, now: NOW });
  return { user, current, other, resetId };
}

describe("TP-5.8: changing the password (the caller's session plus 2 other live sessions)", () => {
  it("TP-5.8: without step-up (confirmed 11 min ago) → 403 CONFIRMATION_REQUIRED { factor: password }; nothing changes", async () => {
    const { user, current, otherA, resetId } = await passwordUserWithSessions(STALE);

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: true });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(confirmationRequired("password"));
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect((await sessionRow(otherA.sessionId))?.["revoked_at"]).toBeNull();
    expect((await resetRow(resetId))?.["invalidated_at"]).toBeNull();
    expect(await kinds(user.id)).toEqual([]);
  });

  it("TP-5.8: the current password as the new one → 400 PASSWORD_REUSED; nothing changes", async () => {
    const { user, current, otherA, resetId } = await passwordUserWithSessions();

    const res = await change(current, { newPassword: FACTORY_PASSWORD, signOutOthers: true });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(PASSWORD_REUSED);
    expect((await sessionRow(otherA.sessionId))?.["revoked_at"]).toBeNull();
    expect((await resetRow(resetId))?.["invalidated_at"]).toBeNull();
    expect(await kinds(user.id)).toEqual([]);
  });

  it("TP-5.8: signOutOthers false → { revokedOthers: 0 }; the password changed; the caller's and both other sessions still live; the reset link invalidated; password_changed event and email", async () => {
    const { user, current, otherA, otherB, resetId } = await passwordUserWithSessions();

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: false });

    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ revokedOthers: 0 });
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
    for (const s of [current, otherA, otherB]) {
      expect((await sessionRow(s.sessionId))?.["revoked_at"]).toBeNull();
    }
    expect((await resetRow(resetId))?.["invalidated_at"]).not.toBeNull();
    expect(await kinds(user.id)).toEqual(["password_changed"]);
    const [event] = await securityEvents(h, user.id);
    expect(await emailJobs(api, "password_changed")).toEqual([
      { kind: "password_changed", refId: user.id, eventId: event?.id },
    ]);
  });

  it("TP-5.8: signOutOthers true → { revokedOthers: 2 }; both other sessions revoked (password_changed); the caller's session stays live; the link invalidated; email", async () => {
    const { current, otherA, otherB, resetId } = await passwordUserWithSessions();

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: true });

    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ revokedOthers: 2 });
    expect((await sessionRow(otherA.sessionId))?.["revoke_reason"]).toBe("password_changed");
    expect((await sessionRow(otherB.sessionId))?.["revoke_reason"]).toBe("password_changed");
    expect((await sessionRow(current.sessionId))?.["revoked_at"]).toBeNull();
    expect((await resetRow(resetId))?.["invalidated_at"]).not.toBeNull();
    expect(await emailJobs(api, "password_changed")).toHaveLength(1);
    const me = await call(api.app, "GET", "/me", undefined, {
      headers: bearer(current.accessToken),
    });
    expect(me.status).toBe(200);
  });

  it("TP-5.8: a Google-only user with step-up → 409 PASSWORD_REQUIRED; no password is stored", async () => {
    const { user, current } = await googleOnlyWithSessions();

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: true });

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual(PASSWORD_REQUIRED);
    expect(await credentialsRepo.getPasswordHash(h, user.id)).toBeNull();
  });

  it("TP-5.8x: signOutOthers omitted defaults to true → { revokedOthers: 2 }", async () => {
    const { current } = await passwordUserWithSessions();

    const res = await change(current, { newPassword: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ revokedOthers: 2 });
  });

  it("TP-5.8x: revokedOthers counts only live sessions: an already revoked one isn't counted or changed", async () => {
    const { user, current } = await passwordUserWithSessions();
    const ended = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      revoked: { reason: "sign_out", at: NOW },
    });

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: true });

    expect(res.json()).toEqual({ revokedOthers: 2 });
    expect((await sessionRow(ended.sessionId))?.["revoke_reason"]).toBe("sign_out");
  });

  it("TP-5.8x: a weak new password → 400 PASSWORD_TOO_WEAK { reason: too_short }; nothing changes", async () => {
    const { user, current, otherA } = await passwordUserWithSessions();

    const res = await change(current, { newPassword: "short", signOutOthers: true });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual({
      defined: true,
      code: "PASSWORD_TOO_WEAK",
      status: 400,
      message: "Password too weak",
      data: { reason: "too_short" },
    });
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect((await sessionRow(otherA.sessionId))?.["revoked_at"]).toBeNull();
  });

  it("TP-5.8x: a Google-only user without step-up → CONFIRMATION_REQUIRED { factor: google } (step-up is checked first)", async () => {
    const { current } = await googleOnlyWithSessions(STALE);

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: true });

    expect(errorOf(res)).toEqual(confirmationRequired("google"));
  });

  it("TP-5.8x: a two-step user without step-up → CONFIRMATION_REQUIRED { factor: two_step }", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const current = await sessionFactory(h, { userId: user.id, now: NOW, confirmedAt: STALE });

    const res = await change(current, { newPassword: NEW_PASSWORD, signOutOthers: true });

    expect(errorOf(res)).toEqual(confirmationRequired("two_step"));
  });

  it("TP-5.8x: signed out → 401 UNAUTHENTICATED", async () => {
    const res = await call(api.app, "POST", "/me/password/change", {
      newPassword: NEW_PASSWORD,
      signOutOthers: true,
    });

    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
  });

  it("TP-5.8x: afterwards sign-in takes the new password and refuses the old one", async () => {
    const { user, current } = await passwordUserWithSessions();
    await change(current, { newPassword: NEW_PASSWORD, signOutOthers: false });

    const withNew = await call(api.app, "POST", "/auth/sign-in", {
      email: user.email,
      password: NEW_PASSWORD,
      tokenDelivery: "body",
    });
    const withOld = await call(api.app, "POST", "/auth/sign-in", {
      email: user.email,
      password: FACTORY_PASSWORD,
      tokenDelivery: "body",
    });

    expect(withNew.status).toBe(200);
    expect(errorOf(withOld).code).toBe("INVALID_CREDENTIALS");
  });
});

describe("TP-5.9: adding a password", () => {
  it("TP-5.9: a Google-only user with step-up → { ok: true }; the password is stored; no session revoked; the outstanding link invalidated (A-113); password_added event and email", async () => {
    const { user, current, other, resetId } = await googleOnlyWithSessions();

    const res = await add(current, { newPassword: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
    expect((await sessionRow(current.sessionId))?.["revoked_at"]).toBeNull();
    expect((await sessionRow(other.sessionId))?.["revoked_at"]).toBeNull();
    expect((await resetRow(resetId))?.["invalidated_at"]).not.toBeNull();
    expect((await resetRow(resetId))?.["used_at"]).toBeNull();
    expect(await kinds(user.id)).toEqual(["password_added"]);
    const [event] = await securityEvents(h, user.id);
    expect(await emailJobs(api, "password_added")).toEqual([
      { kind: "password_added", refId: user.id, eventId: event?.id },
    ]);
    expect(await credentialsRepo.findGoogleByUser(h, user.id)).not.toBeNull();
  });

  it("TP-5.9: a user who already has a password → 409 PASSWORD_ALREADY_SET; the password unchanged", async () => {
    const { user, current } = await passwordUserWithSessions();

    const res = await add(current, { newPassword: NEW_PASSWORD });

    expect(res.status).toBe(409);
    expect(errorOf(res)).toEqual(PASSWORD_ALREADY_SET);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect(await kinds(user.id)).toEqual([]);
  });

  it("TP-5.9x: without step-up → 403 CONFIRMATION_REQUIRED { factor: google }; no password", async () => {
    const { user, current } = await googleOnlyWithSessions(STALE);

    const res = await add(current, { newPassword: NEW_PASSWORD });

    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual(confirmationRequired("google"));
    expect(await credentialsRepo.getPasswordHash(h, user.id)).toBeNull();
  });

  it("TP-5.9x: a weak password → 400 PASSWORD_TOO_WEAK { reason: common }; no password", async () => {
    const { user, current } = await googleOnlyWithSessions();

    const res = await add(current, { newPassword: "password1234" });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toMatchObject({ code: "PASSWORD_TOO_WEAK", data: { reason: "common" } });
    expect(await credentialsRepo.getPasswordHash(h, user.id)).toBeNull();
  });

  it("TP-5.9x: afterwards me.get has hasPassword true and sign-in with the new password works", async () => {
    const { user, current } = await googleOnlyWithSessions();
    await add(current, { newPassword: NEW_PASSWORD });

    const me = (
      await call(api.app, "GET", "/me", undefined, { headers: bearer(current.accessToken) })
    ).json() as { hasPassword: boolean };
    const signIn = await call(api.app, "POST", "/auth/sign-in", {
      email: user.email,
      password: NEW_PASSWORD,
      tokenDelivery: "body",
    });

    expect(me.hasPassword).toBe(true);
    expect(signIn.status).toBe(200);
  });
});
