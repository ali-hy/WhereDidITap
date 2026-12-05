// Password reset through the real HTTP layer: auth.requestPasswordReset (F-70), auth.previewReset
// (F-71) and auth.resetPassword (F-72) (identity LLD §4.6, §5.2, §6, D-8; HLD D-13). TP-5.1 to
// TP-5.7, TP-5.14 (A-113's edges) and TP-5.18 (A-115's races), plus extra cases ending in "x".
// Reset links come from resetFactory's known tokens (the email job that issues them is S-0's,
// TP-0.18). TOTP codes come from test/support/totp.ts; the clock is fixed at T0.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import * as credentialsRepo from "../../../src/identity/credentialsRepo.js";
import {
  banFactory,
  FACTORY_PASSWORD,
  googleIdentityFactory,
  passwordFactory,
  resetFactory,
  sessionFactory,
  userFactory,
} from "../../factories/identity.js";
import { buildIdentityApi, cookieJar, T0, type IdentityApi } from "../../support/identity.js";
import { call, errorOf, nextIp, type CallOptions } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { codeAt, stepAt, wrongCode } from "../../support/totp.js";
import {
  bearer,
  emailJobs,
  limiterHits,
  recoveryCodeRows,
  SECRET_BYTES,
  securityEvents,
  TOO_MANY_FACTORS,
  twoStepRow,
  twoStepUser,
} from "../../support/twoStep.js";

let api: IdentityApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
const TOKEN = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9_-]{43}$`);
/** 12+ characters, not in the test common set, without a factory email's local part. */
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

// ---- Calls ----

const requestReset = (email: string, opts: CallOptions = {}) =>
  call(api.app, "POST", "/auth/password-reset/request", { email }, opts);

const preview = (token: string, opts: CallOptions = {}) =>
  call(api.app, "POST", "/auth/password-reset/preview", { token }, opts);

type Factor = { code?: string; recoveryCode?: string };

const reset = (
  token: string,
  newPassword: string,
  factor: Factor = {},
  opts: CallOptions & { tokenDelivery?: "body" | "cookie" } = {},
) =>
  call(
    api.app,
    "POST",
    "/auth/password-reset/confirm",
    { token, newPassword, ...factor, tokenDelivery: opts.tokenDelivery ?? "body" },
    opts,
  );

// ---- Expected errors ----

const CODE_INVALID = {
  defined: true,
  code: "TWO_STEP_CODE_INVALID",
  status: 400,
  message: "Invalid two-step code",
};
const LINK_INVALID = {
  defined: true,
  code: "RESET_LINK_INVALID",
  status: 400,
  message: "Reset link invalid",
};
const CODE_REQUIRED = {
  defined: true,
  code: "VALIDATION_FAILED",
  status: 400,
  message: "Validation failed",
  data: { issues: [{ path: ["code"], code: "required", message: "Required" }] },
};

/** RESET_LINK_INVALID without a reason (every case but the 5th wrong code). */
function expectLinkInvalid(res: Awaited<ReturnType<typeof call>>): void {
  expect(res.status).toBe(400);
  const error = errorOf(res);
  expect(error).toMatchObject(LINK_INVALID);
  expect((error.data as { reason?: unknown } | undefined)?.reason).toBeUndefined();
}

// ---- Reads ----

const resetRows = async (userId: string) =>
  (
    await h.executeSql(
      "SELECT id::text AS id, expires_at, failed_codes, used_at, invalidated_at FROM password_resets WHERE user_id = $1 ORDER BY created_at, id",
      [userId],
    )
  ).rows;

const resetRow = async (resetId: string) =>
  (
    await h.executeSql(
      "SELECT failed_codes, used_at, invalidated_at, expires_at FROM password_resets WHERE id = $1",
      [resetId],
    )
  ).rows[0];

const sessionsOf = async (userId: string) =>
  (
    await h.executeSql(
      "SELECT id::text AS id, auth_method, delivery, client_kind, revoked_at, revoke_reason FROM sessions WHERE user_id = $1 ORDER BY created_at, id",
      [userId],
    )
  ).rows;

const kinds = async (userId: string): Promise<string[]> =>
  (await securityEvents(h, userId)).map((e) => e.kind).sort();

const passwordIs = async (userId: string, password: string): Promise<boolean> => {
  const stored = await credentialsRepo.getPasswordHash(h, userId);
  return api.container.identity.deps.hasher.verify(stored?.hash ?? null, password);
};

const resetEmailJobs = async () => [
  ...(await emailJobs(api, "password_reset")),
  ...(await emailJobs(api, "password_set")),
];

// ---- Users ----

async function passwordUser() {
  const user = await userFactory(h);
  await passwordFactory(h, user.id);
  return user;
}

async function googleOnlyUser() {
  const user = await userFactory(h);
  await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
  return user;
}

/** Closed by the owner: pending deletion requested by `owner`. */
async function ownerClosedUser() {
  const user = await userFactory(h, {
    status: "pending_deletion",
    deletionRequestedAt: new Date(NOW.epochMilliseconds),
    deletionScheduledFor: new Date(NOW.add({ hours: 24 * 7 }).epochMilliseconds),
    deletionRequestedBy: "owner",
  });
  await passwordFactory(h, user.id);
  return user;
}

const linkFor = async (userId: string, extra: Partial<Parameters<typeof resetFactory>[1]> = {}) => {
  const { resetId, token } = await resetFactory(h, { userId, now: NOW, withToken: true, ...extra });
  if (token === null) throw new Error("resetFactory returned no token");
  return { resetId, token };
};

// =====================================================================================

describe("TP-5.1: requesting a reset", () => {
  it("TP-5.1: password user, Google-only user, banned, owner-closed, one with 3 outstanding, and an unknown email all answer 200 { ok: true }; reset rows and email jobs only for the first two (password_reset, password_set)", async () => {
    const withPassword = await passwordUser();
    const googleOnly = await googleOnlyUser();
    const banned = await passwordUser();
    await banFactory(h, { email: banned.email, now: NOW });
    const closed = await ownerClosedUser();
    const full = await passwordUser();
    for (let i = 0; i < 3; i += 1) await resetFactory(h, { userId: full.id, now: NOW });

    const responses = [];
    for (const email of [
      withPassword.email,
      googleOnly.email,
      banned.email,
      closed.email,
      full.email,
      "nobody-here@example.invalid",
    ]) {
      responses.push(await requestReset(email));
    }

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    for (const r of responses) expect(r.json()).toEqual({ ok: true });
    const [a] = await resetRows(withPassword.id);
    const [b] = await resetRows(googleOnly.id);
    expect(await resetRows(withPassword.id)).toHaveLength(1);
    expect(await resetRows(googleOnly.id)).toHaveLength(1);
    expect(await resetRows(banned.id)).toEqual([]);
    expect(await resetRows(closed.id)).toEqual([]);
    expect(await resetRows(full.id)).toHaveLength(3);
    expect(await emailJobs(api, "password_reset")).toEqual([
      { kind: "password_reset", refId: a?.["id"] },
    ]);
    expect(await emailJobs(api, "password_set")).toEqual([
      { kind: "password_set", refId: b?.["id"] },
    ]);
  });

  it("TP-5.1x: the new row expires RESET_TTL (30 min) after now, with no failed codes and unused", async () => {
    const user = await passwordUser();

    const res = await requestReset(user.email);

    expect(res.status).toBe(200);
    const [row] = await resetRows(user.id);
    expect((row?.["expires_at"] as Date).getTime()).toBe(
      NOW.add({ minutes: 30 }).epochMilliseconds,
    );
    expect(row?.["failed_codes"]).toBe(0);
    expect(row?.["used_at"]).toBeNull();
    expect(row?.["invalidated_at"]).toBeNull();
  });

  it("TP-5.1x: the email is normalised: ' User@Example ' finds the user", async () => {
    const user = await passwordUser();
    const typed = `  ${user.email.toUpperCase()} `;

    const res = await requestReset(typed);

    expect(res.status).toBe(200);
    expect(await resetRows(user.id)).toHaveLength(1);
  });

  it("TP-5.1x: a self-requested pending deletion still gets a reset (active or self-pending_deletion)", async () => {
    const user = await userFactory(h, {
      status: "pending_deletion",
      deletionRequestedAt: new Date(NOW.epochMilliseconds),
      deletionScheduledFor: new Date(NOW.add({ hours: 24 * 7 }).epochMilliseconds),
      deletionRequestedBy: "self",
    });
    await passwordFactory(h, user.id);

    const res = await requestReset(user.email);

    expect(res.json()).toEqual({ ok: true });
    expect(await resetRows(user.id)).toHaveLength(1);
    expect(await emailJobs(api, "password_reset")).toHaveLength(1);
  });

  it("TP-5.1x: outstanding counts only unused, not invalidated, unexpired links: 3 dead links (used, invalidated, expired) still allow a new one", async () => {
    const user = await passwordUser();
    await resetFactory(h, { userId: user.id, now: NOW, usedAt: NOW });
    await resetFactory(h, { userId: user.id, now: NOW, invalidatedAt: NOW });
    await resetFactory(h, { userId: user.id, now: NOW, expiresAt: NOW });

    await requestReset(user.email);

    expect(await resetRows(user.id)).toHaveLength(4);
    expect(await resetEmailJobs()).toHaveLength(1);
  });

  it("TP-5.1x: a malformed email answers 200 { ok: true } like any other (no VALIDATION_FAILED beyond the string schema)", async () => {
    const res = await requestReset("not an email");

    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await resetEmailJobs()).toEqual([]);
  });

  it("TP-5.1x: an empty email fails the contract's schema → 400 VALIDATION_FAILED", async () => {
    const res = await requestReset("");

    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe("VALIDATION_FAILED");
  });

  it("TP-5.1x: no security event is recorded for a request", async () => {
    const user = await passwordUser();

    const res = await requestReset(user.email);

    expect(res.status).toBe(200);
    expect(await resetRows(user.id)).toHaveLength(1);
    expect(await kinds(user.id)).toEqual([]);
  });
});

describe("TP-5.2: request limits", () => {
  it("TP-5.2: 4 requests for one email within an hour (from different IPs) → the 4th is 429 RATE_LIMITED with Retry-After; only 3 rows", async () => {
    const user = await passwordUser();

    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await requestReset(user.email)).status);
    const fourth = await requestReset(user.email);

    expect(statuses).toEqual([200, 200, 200]);
    expect(fourth.status).toBe(429);
    expect(errorOf(fourth).code).toBe("RATE_LIMITED");
    expect(fourth.headers["retry-after"]).toBeDefined();
    expect(await resetRows(user.id)).toHaveLength(3);
  });

  it("TP-5.2: 11 requests from one IP within an hour (different emails) → the 11th is 429 RATE_LIMITED", async () => {
    const ip = nextIp();

    const statuses: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      statuses.push((await requestReset(`someone-${String(i)}@example.invalid`, { ip })).status);
    }
    const eleventh = await requestReset("someone-10@example.invalid", { ip });

    expect(statuses).toEqual(Array.from({ length: 10 }, () => 200));
    expect(eleventh.status).toBe(429);
    expect(errorOf(eleventh).code).toBe("RATE_LIMITED");
    expect(eleventh.headers["retry-after"]).toBeDefined();
  });

  it("TP-5.2x: the per-email limit counts unknown emails too (same response either way): the 4th for an unknown email is RATE_LIMITED", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await requestReset("nobody-limit@example.invalid")).status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});

describe("TP-5.3: previewing a reset link", () => {
  it("TP-5.3: a valid link of a password user without two-step → { twoStepRequired: false, kind: reset }", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);

    const res = await preview(token);

    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ twoStepRequired: false, kind: "reset" });
  });

  it("TP-5.3: a two-step user's link → { twoStepRequired: true, kind: reset }", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token } = await linkFor(user.id);

    const res = await preview(token);

    expect(res.json()).toEqual({ twoStepRequired: true, kind: "reset" });
  });

  it("TP-5.3: a Google-only user's link → { twoStepRequired: false, kind: set }", async () => {
    const user = await googleOnlyUser();
    const { token } = await linkFor(user.id);

    const res = await preview(token);

    expect(res.json()).toEqual({ twoStepRequired: false, kind: "set" });
  });

  it("TP-5.3: used, invalidated, expired (30 min + 1 ms) and closed-user links → 400 RESET_LINK_INVALID each", async () => {
    const user = await passwordUser();
    const used = await linkFor(user.id, { usedAt: NOW });
    const invalidated = await linkFor(user.id, { invalidatedAt: NOW });
    const expiring = await linkFor(user.id);
    const closed = await ownerClosedUser();
    const closedLink = await linkFor(closed.id);

    const usedRes = await preview(used.token);
    const invalidatedRes = await preview(invalidated.token);
    const closedRes = await preview(closedLink.token);
    api.clock.set(NOW.add({ minutes: 30, milliseconds: 1 }));
    const expiredRes = await preview(expiring.token);

    for (const res of [usedRes, invalidatedRes, expiredRes, closedRes]) expectLinkInvalid(res);
  });

  it("TP-5.3x: a link 1 ms before its expiry still previews", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);
    api.clock.set(NOW.add({ minutes: 30 }).subtract({ milliseconds: 1 }));

    const res = await preview(token);

    expect(res.status).toBe(200);
  });

  it("TP-5.3x: a token that doesn't parse as bmp_ (another kind's prefix, a short one) and a well-formed unknown token → RESET_LINK_INVALID", async () => {
    const bad = [`bmi_${"A".repeat(43)}`, "bmp_short", `bmp_${"Q".repeat(43)}`];

    for (const token of bad) expectLinkInvalid(await preview(token));
  });

  it("TP-5.3x: previewing doesn't consume the link: two previews, then a reset, succeed", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);

    const first = await preview(token);
    const second = await preview(token);
    const done = await reset(token, NEW_PASSWORD);

    expect([first.status, second.status, done.status]).toEqual([200, 200, 200]);
  });

  it("TP-5.3x: 31 previews from one IP within 10 minutes → the 31st is 429 RATE_LIMITED (token.ip)", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);
    const ip = nextIp();

    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) statuses.push((await preview(token, { ip })).status);
    const last = await preview(token, { ip });

    expect(statuses).toEqual(Array.from({ length: 30 }, () => 200));
    expect(last.status).toBe(429);
    expect(errorOf(last).code).toBe("RATE_LIMITED");
  });
});

describe("TP-5.4: resetting the password", () => {
  it("TP-5.4: link 1 of a user with 2 sessions and 2 links → signed_in with body tokens; password changed; both old sessions revoked (password_reset); one new reset session; link 1 used, link 2 invalidated; password_reset event and a password_changed email", async () => {
    const user = await passwordUser();
    const s1 = await sessionFactory(h, { userId: user.id, now: NOW });
    const s2 = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      clientKind: "web",
      delivery: "cookie",
    });
    const link1 = await linkFor(user.id);
    const link2 = await linkFor(user.id);

    const res = await reset(link1.token, NEW_PASSWORD);

    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({
      status: "signed_in",
      tokens: {
        accessToken: expect.stringMatching(TOKEN("bma")) as unknown,
        refreshToken: expect.stringMatching(TOKEN("bmr")) as unknown,
      },
    });
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(false);

    const sessions = await sessionsOf(user.id);
    expect(sessions).toHaveLength(3);
    const old = sessions.filter((s) => s["id"] === s1.sessionId || s["id"] === s2.sessionId);
    expect(old.map((s) => s["revoke_reason"])).toEqual(["password_reset", "password_reset"]);
    const fresh = sessions.find((s) => s["id"] !== s1.sessionId && s["id"] !== s2.sessionId);
    expect(fresh).toMatchObject({ auth_method: "reset", delivery: "bearer", revoked_at: null });

    expect((await resetRow(link1.resetId))?.["used_at"]).not.toBeNull();
    expect((await resetRow(link1.resetId))?.["invalidated_at"]).toBeNull();
    expect((await resetRow(link2.resetId))?.["invalidated_at"]).not.toBeNull();
    expect((await resetRow(link2.resetId))?.["used_at"]).toBeNull();

    expect(await kinds(user.id)).toEqual(["password_reset"]);
    const [event] = await securityEvents(h, user.id);
    expect(await emailJobs(api, "password_changed")).toEqual([
      { kind: "password_changed", refId: user.id, eventId: event?.id },
    ]);
    expect(await emailJobs(api, "password_added")).toEqual([]);
  });

  it("TP-5.4x: the new access token works on /me and the old ones are refused (401)", async () => {
    const user = await passwordUser();
    const before = await sessionFactory(h, { userId: user.id, now: NOW });
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD);
    expect(res.status).toBe(200);
    const accessToken = (res.json() as { tokens: { accessToken: string } }).tokens.accessToken;

    const me = await call(api.app, "GET", "/me", undefined, { headers: bearer(accessToken) });
    const old = await call(api.app, "GET", "/me", undefined, {
      headers: bearer(before.accessToken),
    });
    expect(me.status).toBe(200);
    expect(old.status).toBe(401);
  });

  it("TP-5.4x: signing in afterwards works with the new password and not the old one", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);
    await reset(token, NEW_PASSWORD);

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

  it("TP-5.4x: the same link a second time → RESET_LINK_INVALID; no further session", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);
    await reset(token, NEW_PASSWORD);

    const again = await reset(token, "another fine passphrase");

    expectLinkInvalid(again);
    expect(await sessionsOf(user.id)).toHaveLength(1);
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
  });

  it("TP-5.4x: used, invalidated, expired and closed-user links → RESET_LINK_INVALID; the password is unchanged", async () => {
    const user = await passwordUser();
    const used = await linkFor(user.id, { usedAt: NOW });
    const invalidated = await linkFor(user.id, { invalidatedAt: NOW });
    const expiring = await linkFor(user.id);
    const closed = await ownerClosedUser();
    const closedLink = await linkFor(closed.id);

    const results = [
      await reset(used.token, NEW_PASSWORD),
      await reset(invalidated.token, NEW_PASSWORD),
      await reset(closedLink.token, NEW_PASSWORD),
    ];
    api.clock.set(NOW.add({ minutes: 30, milliseconds: 1 }));
    results.push(await reset(expiring.token, NEW_PASSWORD));

    for (const res of results) expectLinkInvalid(res);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect(await passwordIs(closed.id, FACTORY_PASSWORD)).toBe(true);
    expect(await sessionsOf(user.id)).toEqual([]);
  });

  it("TP-5.4x: a malformed token → RESET_LINK_INVALID", async () => {
    expectLinkInvalid(await reset("bmp_short", NEW_PASSWORD));
  });

  it("TP-5.4x: cookie delivery with the web client header → signed_in with tokens null and the session cookies set; a cookie web session", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, {}, { tokenDelivery: "cookie", client: "web/1" });

    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in", tokens: null });
    const jar = cookieJar(res);
    expect(jar["__Secure-budmon_at"]).toMatch(TOKEN("bma"));
    expect(jar["__Secure-budmon_rt"]).toMatch(TOKEN("bmr"));
    expect(await sessionsOf(user.id)).toEqual([
      expect.objectContaining({ auth_method: "reset", delivery: "cookie", client_kind: "web" }),
    ]);
  });

  it("TP-5.4x: cookie delivery without the web client header → 403 FORBIDDEN; the link still works", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, {}, { tokenDelivery: "cookie" });

    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe("FORBIDDEN");
    expect((await preview(token)).status).toBe(200);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
  });

  it("TP-5.4x: a Google-only user's link sets a password: password_reset event with a password_added email; the Google link stays", async () => {
    const user = await googleOnlyUser();
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD);

    expect(res.status).toBe(200);
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
    expect(await kinds(user.id)).toEqual(["password_reset"]);
    const [event] = await securityEvents(h, user.id);
    expect(await emailJobs(api, "password_added")).toEqual([
      { kind: "password_added", refId: user.id, eventId: event?.id },
    ]);
    expect(await emailJobs(api, "password_changed")).toEqual([]);
    expect(await credentialsRepo.findGoogleByUser(h, user.id)).not.toBeNull();
  });

  it("TP-5.4x: another user's sessions and links are untouched", async () => {
    const user = await passwordUser();
    const other = await passwordUser();
    const otherSession = await sessionFactory(h, { userId: other.id, now: NOW });
    const otherLink = await linkFor(other.id);
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD);

    expect(res.status).toBe(200);
    expect((await sessionsOf(other.id))[0]?.["revoked_at"]).toBeNull();
    expect((await resetRow(otherLink.resetId))?.["invalidated_at"]).toBeNull();
    const me = await call(api.app, "GET", "/me", undefined, {
      headers: bearer(otherSession.accessToken),
    });
    expect(me.status).toBe(200);
  });
});

describe("TP-5.5: reset with two-step", () => {
  it("TP-5.5: no factor → 400 VALIDATION_FAILED (path code, required) without counting a failure; the link still works", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token, resetId } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD);

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(CODE_REQUIRED);
    expect((await resetRow(resetId))?.["failed_codes"]).toBe(0);
    expect((await preview(token)).status).toBe(200);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
  });

  it("TP-5.5: 5 wrong codes → TWO_STEP_CODE_INVALID with attemptsLeft 4, 3, 2, 1, then RESET_LINK_INVALID { reason: too_many_codes }; the link invalidated with 5 failed codes; the password and sessions unchanged", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const session = await sessionFactory(h, { userId: user.id, now: NOW });
    const { token, resetId } = await linkFor(user.id);
    const wrong = wrongCode(SECRET_BYTES, NOW);

    const firstFour = [];
    for (let i = 0; i < 4; i += 1)
      firstFour.push(await reset(token, NEW_PASSWORD, { code: wrong }));
    const fifth = await reset(token, NEW_PASSWORD, { code: wrong });

    expect(firstFour.map((r) => r.status)).toEqual([400, 400, 400, 400]);
    expect(firstFour.map((r) => errorOf(r))).toEqual(
      [4, 3, 2, 1].map((attemptsLeft) => ({ ...CODE_INVALID, data: { attemptsLeft } })),
    );
    expect(fifth.status).toBe(400);
    expect(errorOf(fifth)).toEqual({ ...LINK_INVALID, data: { reason: "too_many_codes" } });
    const row = await resetRow(resetId);
    expect(row?.["failed_codes"]).toBe(5);
    expect(row?.["invalidated_at"]).not.toBeNull();
    expect(row?.["used_at"]).toBeNull();
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect(await sessionsOf(user.id)).toEqual([
      expect.objectContaining({ id: session.sessionId, revoked_at: null }),
    ]);
  });

  it("TP-5.5: after the 5th wrong code the link is dead even with the right code; a fresh link with the right code succeeds", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const dead = await linkFor(user.id);
    const wrong = wrongCode(SECRET_BYTES, NOW);
    for (let i = 0; i < 5; i += 1) await reset(dead.token, NEW_PASSWORD, { code: wrong });
    const fresh = await linkFor(user.id);

    const onDead = await reset(dead.token, NEW_PASSWORD, { code: codeAt(SECRET_BYTES, NOW) });
    const onFresh = await reset(fresh.token, NEW_PASSWORD, { code: codeAt(SECRET_BYTES, NOW) });

    expectLinkInvalid(onDead);
    expectLinkInvalid(await preview(dead.token));
    expect(onFresh.status).toBe(200);
    expect(onFresh.json()).toMatchObject({ status: "signed_in" });
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
  });

  it("TP-5.5x: the right code on the first try → signed_in; the TOTP step is marked used (no replay)", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, { code: codeAt(SECRET_BYTES, NOW) });

    expect(res.status).toBe(200);
    expect((await twoStepRow(h, user.id))?.lastUsedStep).toBe(stepAt(NOW));
    expect(await sessionsOf(user.id)).toEqual([expect.objectContaining({ auth_method: "reset" })]);
  });

  it("TP-5.5x: a recovery code → signed_in with recoveryCodesLeft 9; that code is used; recovery_code_used with its email (A-113, as F-52)", async () => {
    const { user, codes } = await twoStepUser(api, { now: NOW });
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, { recoveryCode: codes[0] ?? "" });

    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: 9 });
    expect((await recoveryCodeRows(h, user.id)).filter((r) => r.used)).toHaveLength(1);
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
    expect(await kinds(user.id)).toEqual(["password_reset", "recovery_code_used"]);
    const used = (await securityEvents(h, user.id)).find((e) => e.kind === "recovery_code_used");
    expect(await emailJobs(api, "recovery_code_used")).toEqual([
      { kind: "recovery_code_used", refId: user.id, eventId: used?.id },
    ]);
  });

  it("TP-5.5x: the right TOTP code → recoveryCodesLeft null; no recovery_code_used (A-113)", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, { code: codeAt(SECRET_BYTES, NOW) });

    expect(res.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: null });
    expect(await kinds(user.id)).toEqual(["password_reset"]);
    expect(await emailJobs(api, "recovery_code_used")).toEqual([]);
  });

  it("TP-5.5x: a wrong recovery code counts like a wrong TOTP code → attemptsLeft 4", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token, resetId } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, { recoveryCode: "AAAA-BBBB-CCCC" });

    expect(errorOf(res)).toEqual({ ...CODE_INVALID, data: { attemptsLeft: 4 } });
    expect((await resetRow(resetId))?.["failed_codes"]).toBe(1);
  });

  it("TP-5.5x: both a code and a recovery code → 400 VALIDATION_FAILED too_many_factors (path []) without counting a failure (A-99)", async () => {
    const { user, codes } = await twoStepUser(api, { now: NOW });
    const { token, resetId } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, {
      code: codeAt(SECRET_BYTES, NOW),
      recoveryCode: codes[0] ?? "",
    });

    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual(TOO_MANY_FACTORS);
    expect((await resetRow(resetId))?.["failed_codes"]).toBe(0);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
  });

  it("TP-5.5x: wrong reset codes count against the per-user TOTP limiter (D-8): 3 wrong codes → twostep.totp-user and -day 3 hits each", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token } = await linkFor(user.id);
    const wrong = wrongCode(SECRET_BYTES, NOW);

    for (let i = 0; i < 3; i += 1) await reset(token, NEW_PASSWORD, { code: wrong });

    const hits = await limiterHits(h, ["twostep.totp-user", "twostep.totp-user-day"]);
    expect(hits).toEqual({ "twostep.totp-user": 3, "twostep.totp-user-day": 3 });
  });
});

describe("TP-5.6: a recovery code under an exhausted TOTP limiter (D-8)", () => {
  it("TP-5.6: after 10 wrong TOTP codes at me.confirm (the next code is RATE_LIMITED), a reset with a recovery code succeeds", async () => {
    const { user, codes } = await twoStepUser(api, { now: NOW });
    const session = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      confirmedAt: NOW.subtract({ hours: 1 }),
      accessExpiresAt: NOW.add({ hours: 24 }),
    });
    const wrong = wrongCode(SECRET_BYTES, NOW);
    for (let i = 0; i < 10; i += 1) {
      await call(
        api.app,
        "POST",
        "/me/confirm",
        { code: wrong },
        { headers: bearer(session.accessToken) },
      );
    }
    const limited = await call(
      api.app,
      "POST",
      "/me/confirm",
      { code: codeAt(SECRET_BYTES, NOW) },
      { headers: bearer(session.accessToken) },
    );
    expect(limited.status).toBe(429);
    const { token } = await linkFor(user.id);

    const res = await reset(token, NEW_PASSWORD, { recoveryCode: codes[3] ?? "" });

    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ status: "signed_in" });
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
  });
});

describe("TP-5.7: a weak new password", () => {
  it.each([
    ["short", "too_short"],
    ["password1234", "common"],
  ] as const)(
    "TP-5.7: %j → 400 PASSWORD_TOO_WEAK { reason: %s }; the link isn't consumed, and a good password then works",
    async (weak, reason) => {
      const user = await passwordUser();
      const { token, resetId } = await linkFor(user.id);

      const weakRes = await reset(token, weak);

      expect(weakRes.status).toBe(400);
      expect(errorOf(weakRes)).toEqual({
        defined: true,
        code: "PASSWORD_TOO_WEAK",
        status: 400,
        message: "Password too weak",
        data: { reason },
      });
      const row = await resetRow(resetId);
      expect(row?.["used_at"]).toBeNull();
      expect(row?.["invalidated_at"]).toBeNull();
      expect(row?.["failed_codes"]).toBe(0);
      expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);

      const good = await reset(token, NEW_PASSWORD);

      expect(good.status).toBe(200);
      expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
    },
  );

  it("TP-5.7x: a password containing the email's local part → PASSWORD_TOO_WEAK { contains_email }", async () => {
    const user = await userFactory(h, { email: "monahassan@example.com" });
    await passwordFactory(h, user.id);
    const { token } = await linkFor(user.id);

    const res = await reset(token, "my monahassan secret");

    expect(errorOf(res)).toMatchObject({
      code: "PASSWORD_TOO_WEAK",
      data: { reason: "contains_email" },
    });
  });

  it("TP-5.7x: a weak password with two-step on doesn't count a failed code", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token, resetId } = await linkFor(user.id);

    const res = await reset(token, "short", { code: wrongCode(SECRET_BYTES, NOW) });

    expect(errorOf(res).code).toBe("PASSWORD_TOO_WEAK");
    expect((await resetRow(resetId))?.["failed_codes"]).toBe(0);
  });
});

describe("TP-5.14: reset edges (A-113)", () => {
  /** Exhausts twostep.totp-user with 10 wrong codes at me.confirm, as TP-5.6 does. */
  async function exhaustTotpLimiter(userId: string): Promise<void> {
    const session = await sessionFactory(h, {
      userId,
      now: NOW,
      confirmedAt: NOW.subtract({ hours: 1 }),
      accessExpiresAt: NOW.add({ hours: 24 }),
    });
    const wrong = wrongCode(SECRET_BYTES, NOW);
    for (let i = 0; i < 10; i += 1) {
      await call(
        api.app,
        "POST",
        "/me/confirm",
        { code: wrong },
        { headers: bearer(session.accessToken) },
      );
    }
    const limited = await call(
      api.app,
      "POST",
      "/me/confirm",
      { code: codeAt(SECRET_BYTES, NOW) },
      { headers: bearer(session.accessToken) },
    );
    expect(limited.status).toBe(429);
  }

  const TWO_STEP_LIMITERS = ["twostep.ip", "twostep.totp-user", "twostep.totp-user-day"] as const;

  it("TP-5.14 (a): at now == expiresAt the link is expired: preview and reset → RESET_LINK_INVALID; the password unchanged", async () => {
    const user = await passwordUser();
    const { token } = await linkFor(user.id);
    api.clock.set(NOW.add({ minutes: 30 }));

    const previewRes = await preview(token);
    const resetRes = await reset(token, NEW_PASSWORD);

    expectLinkInvalid(previewRes);
    expectLinkInvalid(resetRes);
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect(await sessionsOf(user.id)).toEqual([]);
  });

  it("TP-5.14 (b): an active user whose email is banned → preview and reset RESET_LINK_INVALID, the password unchanged; a self-requested pending deletion still previews (200)", async () => {
    const banned = await passwordUser();
    const bannedLink = await linkFor(banned.id);
    await banFactory(h, { email: banned.email, now: NOW });
    const selfPending = await userFactory(h, {
      status: "pending_deletion",
      deletionRequestedAt: new Date(NOW.epochMilliseconds),
      deletionScheduledFor: new Date(NOW.add({ hours: 24 * 7 }).epochMilliseconds),
      deletionRequestedBy: "self",
    });
    await passwordFactory(h, selfPending.id);
    const selfLink = await linkFor(selfPending.id);

    const bannedPreview = await preview(bannedLink.token);
    const bannedReset = await reset(bannedLink.token, NEW_PASSWORD);
    const selfPreview = await preview(selfLink.token);

    expectLinkInvalid(bannedPreview);
    expectLinkInvalid(bannedReset);
    expect(await passwordIs(banned.id, FACTORY_PASSWORD)).toBe(true);
    expect(await sessionsOf(banned.id)).toEqual([]);
    expect(selfPreview.status).toBe(200);
    expect(selfPreview.json()).toEqual({ twoStepRequired: false, kind: "reset" });
  });

  it("TP-5.14 (c): without two-step, factors are ignored: a code, then a recovery code, then both (each on a fresh link made after the previous reset) → 200 with recoveryCodesLeft null; no twostep.* limiter hits", async () => {
    const user = await passwordUser();
    const passwords = ["copper lantern meadow", "amber orchard tunnel", "silver harbour quietly"];
    const factors: Factor[] = [
      { code: "000000" },
      { recoveryCode: "AAAA-BBBB-CCCC" },
      { code: "000000", recoveryCode: "AAAA-BBBB-CCCC" },
    ];

    const results = [];
    for (const [i, factor] of factors.entries()) {
      const { token } = await linkFor(user.id);
      results.push(await reset(token, passwords[i] ?? "", factor));
    }

    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    for (const r of results) {
      expect(r.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: null });
    }
    expect(await passwordIs(user.id, passwords[2] ?? "")).toBe(true);
    expect(await limiterHits(h, TWO_STEP_LIMITERS)).toEqual({
      "twostep.ip": 0,
      "twostep.totp-user": 0,
      "twostep.totp-user-day": 0,
    });
    expect(await kinds(user.id)).toEqual(["password_reset", "password_reset", "password_reset"]);
  });

  it("TP-5.14 (d): with twostep.totp-user exhausted, a TOTP code → 429 RATE_LIMITED, failed_codes still 0 and the link not invalidated; the same link with a recovery code → 200", async () => {
    const { user, codes } = await twoStepUser(api, { now: NOW });
    await exhaustTotpLimiter(user.id);
    const { token, resetId } = await linkFor(user.id);

    const limited = await reset(token, NEW_PASSWORD, { code: codeAt(SECRET_BYTES, NOW) });

    expect(limited.status).toBe(429);
    expect(errorOf(limited).code).toBe("RATE_LIMITED");
    const row = await resetRow(resetId);
    expect(row?.["failed_codes"]).toBe(0);
    expect(row?.["invalidated_at"]).toBeNull();
    expect(row?.["used_at"]).toBeNull();
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);

    const withRecovery = await reset(token, NEW_PASSWORD, { recoveryCode: codes[0] ?? "" });

    expect(withRecovery.status).toBe(200);
    expect(withRecovery.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: 9 });
    expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
  });

  it("TP-5.14 (e): a recovery code → recoveryCodesLeft 9, events password_reset and recovery_code_used, email jobs password_changed and recovery_code_used each with its event's ID; then a fresh link with a TOTP code → recoveryCodesLeft null and no further recovery_code_used", async () => {
    const { user, codes } = await twoStepUser(api, { now: NOW });
    const first = await linkFor(user.id);

    const withRecovery = await reset(first.token, NEW_PASSWORD, { recoveryCode: codes[0] ?? "" });

    expect(withRecovery.status).toBe(200);
    expect(withRecovery.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: 9 });
    expect(await kinds(user.id)).toEqual(["password_reset", "recovery_code_used"]);
    const events = await securityEvents(h, user.id);
    const resetEvent = events.find((e) => e.kind === "password_reset");
    const usedEvent = events.find((e) => e.kind === "recovery_code_used");
    expect(await emailJobs(api, "password_changed")).toEqual([
      { kind: "password_changed", refId: user.id, eventId: resetEvent?.id },
    ]);
    expect(await emailJobs(api, "recovery_code_used")).toEqual([
      { kind: "recovery_code_used", refId: user.id, eventId: usedEvent?.id },
    ]);

    const second = await linkFor(user.id);
    const withCode = await reset(second.token, "copper lantern meadow", {
      code: codeAt(SECRET_BYTES, NOW),
    });

    expect(withCode.status).toBe(200);
    expect(withCode.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: null });
    const usedEvents = (await securityEvents(h, user.id)).filter(
      (e) => e.kind === "recovery_code_used",
    );
    expect(usedEvents).toHaveLength(1);
    expect(await emailJobs(api, "recovery_code_used")).toHaveLength(1);
    expect((await recoveryCodeRows(h, user.id)).filter((r) => r.used)).toHaveLength(1);
  });
});

describe("TP-5.18: concurrent resets, changes and adds (A-115 lock order)", () => {
  /** No 500 and no deadlock (40P01 surfaces as INTERNAL). */
  function expectSettledCleanly(res: Awaited<ReturnType<typeof call>>): void {
    expect(res.status).not.toBe(500);
    if (res.status >= 400) expect(errorOf(res).code).not.toBe("INTERNAL");
  }

  const changePassword = (accessToken: string, newPassword: string) =>
    call(
      api.app,
      "POST",
      "/me/password/change",
      { newPassword, signOutOthers: true },
      { headers: bearer(accessToken) },
    );

  it("TP-5.18 (a): two resets with the same link and the right code, started together → one 200 and one RESET_LINK_INVALID; one new reset session; twostep.ip hit exactly once", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const { token, resetId } = await linkFor(user.id);
    await linkFor(user.id);
    const code = codeAt(SECRET_BYTES, NOW);
    const passwords = [NEW_PASSWORD, "copper lantern meadow"];

    const results = await Promise.all(passwords.map((p) => reset(token, p, { code })));

    for (const r of results) expectSettledCleanly(r);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const loser = results.find((r) => r.status === 400);
    if (loser === undefined) throw new Error("no losing response");
    expectLinkInvalid(loser);
    const winner = passwords[results.findIndex((r) => r.status === 200)] ?? "";
    expect(await passwordIs(user.id, winner)).toBe(true);
    expect(await sessionsOf(user.id)).toEqual([
      expect.objectContaining({ auth_method: "reset", revoked_at: null }),
    ]);
    expect(await limiterHits(h, ["twostep.ip"])).toEqual({ "twostep.ip": 1 });
    expect(await kinds(user.id)).toEqual(["password_reset"]);
    expect(await emailJobs(api, "password_changed")).toHaveLength(1);
    expect((await resetRow(resetId))?.["used_at"]).not.toBeNull();
  });

  it("TP-5.18 (b): a reset with link 1 and me.changePassword started together → both settle without 40P01 or 500: the change first (the reset RESET_LINK_INVALID, twostep.ip not hit, the change's password stored) or the reset first (twostep.ip hit once; A-117: the change 401 UNAUTHENTICATED, the reset's password stored, its new session live)", async () => {
    const { user } = await twoStepUser(api, { now: NOW });
    const session = await sessionFactory(h, { userId: user.id, now: NOW, confirmedAt: NOW });
    const link1 = await linkFor(user.id);
    await linkFor(user.id);

    const [resetRes, changeRes] = await Promise.all([
      reset(link1.token, NEW_PASSWORD, { code: codeAt(SECRET_BYTES, NOW) }),
      changePassword(session.accessToken, "copper lantern meadow"),
    ]);

    expectSettledCleanly(resetRes);
    expectSettledCleanly(changeRes);
    const hits = (await limiterHits(h, ["twostep.ip"]))["twostep.ip"];
    if (resetRes.status === 200) {
      expect(hits).toBe(1);
      expect((await resetRow(link1.resetId))?.["used_at"]).not.toBeNull();
      // A-117: the reset revoked the change's session before the change's re-check.
      expect(changeRes.status).toBe(401);
      expect(errorOf(changeRes).code).toBe("UNAUTHENTICATED");
      expect(await passwordIs(user.id, NEW_PASSWORD)).toBe(true);
      const resetToken = (resetRes.json() as { tokens: { accessToken: string } }).tokens
        .accessToken;
      const me = await call(api.app, "GET", "/me", undefined, { headers: bearer(resetToken) });
      expect(me.status).toBe(200);
    } else {
      expectLinkInvalid(resetRes);
      expect(changeRes.status).toBe(200);
      expect(hits).toBe(0);
      expect(await passwordIs(user.id, "copper lantern meadow")).toBe(true);
    }
  });

  it("TP-5.18 (c): a reset and me.addPassword for a Google-only user, together → one stored password, the winner's; the reset losing → RESET_LINK_INVALID (A-118); the add losing → 401 UNAUTHENTICATED (A-117)", async () => {
    const user = await googleOnlyUser();
    const session = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      confirmedAt: NOW,
      authMethod: "google",
    });
    const { token } = await linkFor(user.id);
    const viaReset = NEW_PASSWORD;
    const viaAdd = "copper lantern meadow";

    const [resetRes, addRes] = await Promise.all([
      reset(token, viaReset),
      call(
        api.app,
        "POST",
        "/me/password/add",
        { newPassword: viaAdd },
        { headers: bearer(session.accessToken) },
      ),
    ]);

    expectSettledCleanly(resetRes);
    expectSettledCleanly(addRes);
    const statuses = [resetRes.status, addRes.status];
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    if (resetRes.status === 200) {
      // A-117: the reset revoked every session, so F-74's re-check after the lock refuses the add.
      expect(addRes.status).toBe(401);
      expect(errorOf(addRes).code).toBe("UNAUTHENTICATED");
    } else {
      // A-118: the add invalidates outstanding links (F-74), so the reset finds its link gone.
      expect(addRes.status).toBe(200);
      expectLinkInvalid(resetRes);
    }
    const stored = resetRes.status === 200 ? viaReset : viaAdd;
    expect(await passwordIs(user.id, stored)).toBe(true);
    const { rows } = await h.executeSql(
      "SELECT count(*)::int AS n FROM password_credentials WHERE user_id = $1",
      [user.id],
    );
    expect(rows[0]?.["n"]).toBe(1);
  });
});
