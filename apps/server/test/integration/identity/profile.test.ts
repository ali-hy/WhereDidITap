// me.updateProfile (F-90 updateProfile and validateProfile) and me.get's theme (F-56; A-24), through
// the real HTTP layer (identity LLD §4.8, §5.3, §6). TP-7.1, TP-7.2, TP-7.3, plus extra cases
// TP-7.1x and TP-7.3x.
// - A recorder on the template's test.ok queue is the only subscriber to
//   identity.preferences-changed, so its jobs are the events F-90 published.
// - One active currency other than USD and EGP is made inactive for this file's database.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import {
  exportFactory,
  googleIdentityFactory,
  invitationFactory,
  knownDeviceFactory,
  passwordFactory,
  sessionFactory,
  userFactory,
} from "../../factories/identity.js";
import { buildIdentityApi, T0, type IdentityApi } from "../../support/identity.js";
import { call, errorOf } from "../../support/identityHttp.js";
import { jobRows, templateJobRegistry, TEST_JOBS, type JobDefinition } from "../../support/jobs.js";
import { resetBetweenTests } from "../../support/testDatabase.js";

let api: IdentityApi;
let h: DbHandle;
let INACTIVE: string;
const NOW = Temporal.Instant.from(T0);

/** A subscriber on the template's test.ok queue, recording any identity event payload. */
const recorder = {
  ...TEST_JOBS.ok,
  payload: z.record(z.string(), z.unknown()),
} as unknown as JobDefinition<never>;

beforeAll(async () => {
  api = await buildIdentityApi({
    env: { APP_ENV: "test" },
    overrides: { registry: templateJobRegistry() },
  });
  api.container.identity.events.subscribe("identity.preferences-changed", recorder);
  await api.container.boss.start();
  h = api.testDb.database.handle;
  const migrator = api.testDb.connectAs("budmon_migrator");
  try {
    const { rows } = await migrator.handle.executeSql(
      "SELECT code FROM currencies WHERE is_active AND code NOT IN ('USD', 'EGP') ORDER BY code LIMIT 1",
    );
    INACTIVE = String(rows[0]?.["code"]);
    await migrator.handle.executeSql("UPDATE currencies SET is_active = false WHERE code = $1", [
      INACTIVE,
    ]);
  } finally {
    await migrator.close();
  }
}, 60_000);

afterAll(async () => {
  await api.close();
});

beforeEach(async () => {
  await resetBetweenTests(api.testDb);
  api.clock.set(T0);
});

/** The payloads identity.preferences-changed published, oldest first. */
const published = async (): Promise<Record<string, unknown>[]> =>
  (await jobRows(api.testDb.database, TEST_JOBS.ok.name)).map(
    (r) => r.data as Record<string, unknown>,
  );

const bearer = (accessToken: string) => ({ authorization: `Bearer ${accessToken}` });

const updateProfile = (accessToken: string | undefined, patch: unknown) =>
  call(
    api.app,
    "POST",
    "/me/profile",
    patch,
    accessToken === undefined ? {} : { headers: bearer(accessToken) },
  );

const getMe = (accessToken: string) =>
  call(api.app, "GET", "/me", undefined, { headers: bearer(accessToken) });

/** A user (en, UTC, USD unless given) with a live bearer session. */
async function signedInUser(overrides: Parameters<typeof userFactory>[1] = {}) {
  const user = await userFactory(h, overrides);
  const session = await sessionFactory(h, { userId: user.id, now: NOW });
  return { user, accessToken: session.accessToken, sessionId: session.sessionId };
}

/** The user's stored profile columns. */
async function storedProfile(userId: string) {
  const { rows } = await h.executeSql(
    `SELECT display_name, locale, time_zone, base_currency, theme, updated_at
       FROM users WHERE id = $1`,
    [userId],
  );
  return rows[0] as {
    display_name: string;
    locale: string;
    time_zone: string;
    base_currency: string;
    theme: string;
    updated_at: Date;
  };
}

/** Makes the user's updated_at an hour in the past, so any later write shows. */
async function ageUpdatedAt(userId: string): Promise<Date> {
  await h.executeSql("UPDATE users SET updated_at = now() - interval '1 hour' WHERE id = $1", [
    userId,
  ]);
  return (await storedProfile(userId)).updated_at;
}

interface ValidationError {
  code: string;
  data: { issues: { path: (string | number)[]; code: string; message: string }[] };
}

describe("TP-7.1: me.updateProfile updates the changed fields and publishes only for preferences", () => {
  it("TP-7.1: name only → 200 with the new name, stored trimmed, and no preferences-changed event", async () => {
    const { user, accessToken } = await signedInUser({ displayName: "Mona" });

    const res = await updateProfile(accessToken, { displayName: "  Mona Hassan  " });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: user.id, displayName: "Mona Hassan" });
    expect((await storedProfile(user.id)).display_name).toBe("Mona Hassan");
    expect(await published()).toEqual([]);
  });

  it("TP-7.1: zone and currency with the patch's keys in the order baseCurrency, timeZone → both stored, one event { userId, fields: ['timeZone', 'baseCurrency'] } (F-90's fixed order, A-152)", async () => {
    const { user, accessToken } = await signedInUser({ timeZone: "UTC", baseCurrency: "USD" });

    const res = await updateProfile(accessToken, {
      baseCurrency: "EGP",
      timeZone: "Africa/Cairo",
    });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ timeZone: "Africa/Cairo", baseCurrency: "EGP" });
    expect(await storedProfile(user.id)).toMatchObject({
      time_zone: "Africa/Cairo",
      base_currency: "EGP",
    });
    expect(await published()).toEqual([{ userId: user.id, fields: ["timeZone", "baseCurrency"] }]);
  });

  it("TP-7.1: the same zone again → 200 and no event", async () => {
    const { accessToken } = await signedInUser({ timeZone: "Africa/Cairo" });

    const res = await updateProfile(accessToken, { timeZone: "Africa/Cairo" });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ timeZone: "Africa/Cairo" });
    expect(await published()).toEqual([]);
  });

  it("TP-7.1x: the same zone again writes nothing (updated_at unchanged)", async () => {
    const { user, accessToken } = await signedInUser({ timeZone: "Africa/Cairo" });
    const before = await ageUpdatedAt(user.id);

    const res = await updateProfile(accessToken, { timeZone: "Africa/Cairo" });

    expect(res.status, res.body).toBe(200);
    expect((await storedProfile(user.id)).updated_at).toEqual(before);
  });

  it("TP-7.1x: zone and currency where only the currency differs → fields ['baseCurrency']", async () => {
    const { user, accessToken } = await signedInUser({ timeZone: "UTC", baseCurrency: "USD" });

    const res = await updateProfile(accessToken, { timeZone: "UTC", baseCurrency: "EGP" });

    expect(res.status, res.body).toBe(200);
    expect(await published()).toEqual([{ userId: user.id, fields: ["baseCurrency"] }]);
  });

  it("TP-7.1x: locale only (en → en-XA, allowed in test) → stored, fields ['locale']", async () => {
    const { user, accessToken } = await signedInUser({ locale: "en" });

    const res = await updateProfile(accessToken, { locale: "en-XA" });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ locale: "en-XA" });
    expect((await storedProfile(user.id)).locale).toBe("en-XA");
    expect(await published()).toEqual([{ userId: user.id, fields: ["locale"] }]);
  });

  it("TP-7.1x: a name and a currency change → the event lists baseCurrency only", async () => {
    const { user, accessToken } = await signedInUser({ displayName: "Mona", baseCurrency: "USD" });

    const res = await updateProfile(accessToken, { displayName: "Mona H", baseCurrency: "EGP" });

    expect(res.status, res.body).toBe(200);
    expect(await published()).toEqual([{ userId: user.id, fields: ["baseCurrency"] }]);
  });

  it("TP-7.1x: a zone alias is stored by its canonical name (F-90, S-6)", async () => {
    const canonical = new Intl.DateTimeFormat("en", {
      timeZone: "Asia/Calcutta",
    }).resolvedOptions().timeZone;
    const { user, accessToken } = await signedInUser({ timeZone: "UTC" });

    const res = await updateProfile(accessToken, { timeZone: "Asia/Calcutta" });

    expect(res.status, res.body).toBe(200);
    expect((await storedProfile(user.id)).time_zone).toBe(canonical);
  });

  it("TP-7.1x: the answer is the caller's Me, as me.get then returns it", async () => {
    const { accessToken } = await signedInUser();

    const res = await updateProfile(accessToken, { displayName: "Someone Else" });
    const after = await getMe(accessToken);

    expect(res.status, res.body).toBe(200);
    expect(after.status).toBe(200);
    expect(res.json()).toEqual(after.json());
  });

  it("TP-7.1: an empty patch → 400 VALIDATION_FAILED with the issue empty_patch at path []", async () => {
    const { user, accessToken } = await signedInUser();
    const before = await ageUpdatedAt(user.id);

    const res = await updateProfile(accessToken, {});

    expect(res.status).toBe(400);
    const error = errorOf(res) as unknown as ValidationError;
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.data.issues).toEqual([
      { path: [], code: "empty_patch", message: "Nothing to change" },
    ]);
    expect((await storedProfile(user.id)).updated_at).toEqual(before);
    expect(await published()).toEqual([]);
  });

  it.each([
    ["an empty name", { displayName: "   " }, "displayName", "too_small", "Too small"],
    ["an 81-character name", { displayName: "a".repeat(81) }, "displayName", "too_big", "Too big"],
    [
      "a name with U+0007",
      { displayName: "Mona\u0007" },
      "displayName",
      "invalid_format",
      "Invalid format",
    ],
    ["locale fr", { locale: "fr" }, "locale", "unsupported_locale", "Unsupported locale"],
    [
      "zone Mars/Base",
      { timeZone: "Mars/Base" },
      "timeZone",
      "invalid_time_zone",
      "Invalid time zone",
    ],
    [
      "an offset zone +02:00",
      { timeZone: "+02:00" },
      "timeZone",
      "invalid_time_zone",
      "Invalid time zone",
    ],
    [
      "currency XXX",
      { baseCurrency: "XXX" },
      "baseCurrency",
      "unknown_currency",
      "Unknown currency",
    ],
  ] as const)(
    "TP-7.1: %s → 400 VALIDATION_FAILED with %s %s, nothing stored, no event",
    async (_label, patch, field, code, message) => {
      const { user, accessToken } = await signedInUser({ displayName: "Mona" });
      const before = await storedProfile(user.id);

      const res = await updateProfile(accessToken, patch);

      expect(res.status).toBe(400);
      const error = errorOf(res) as unknown as ValidationError;
      expect(error.code).toBe("VALIDATION_FAILED");
      expect(error.data.issues).toEqual([{ path: [field], code, message }]);
      expect(await storedProfile(user.id)).toEqual(before);
      expect(await published()).toEqual([]);
    },
  );

  it("TP-7.1: an inactive currency → 400 VALIDATION_FAILED unknown_currency", async () => {
    const { user, accessToken } = await signedInUser({ baseCurrency: "USD" });

    const res = await updateProfile(accessToken, { baseCurrency: INACTIVE });

    expect(res.status).toBe(400);
    const error = errorOf(res) as unknown as ValidationError;
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.data.issues).toEqual([
      { path: ["baseCurrency"], code: "unknown_currency", message: "Unknown currency" },
    ]);
    expect((await storedProfile(user.id)).base_currency).toBe("USD");
  });

  it("TP-7.1x: one valid and one invalid field → 400 with the one issue, and the valid field isn't stored either", async () => {
    const { user, accessToken } = await signedInUser({ displayName: "Mona", timeZone: "UTC" });

    const res = await updateProfile(accessToken, { displayName: "Mona H", timeZone: "Mars/Base" });

    expect(res.status).toBe(400);
    expect((errorOf(res) as unknown as ValidationError).data.issues).toEqual([
      { path: ["timeZone"], code: "invalid_time_zone", message: "Invalid time zone" },
    ]);
    expect(await storedProfile(user.id)).toMatchObject({ display_name: "Mona", time_zone: "UTC" });
    expect(await published()).toEqual([]);
  });

  it("TP-7.1x: without credentials → 401 UNAUTHENTICATED", async () => {
    const res = await updateProfile(undefined, { displayName: "Nobody" });

    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
  });

  it("TP-7.1x: a revoked session → 401 UNAUTHENTICATED and nothing stored", async () => {
    const user = await userFactory(h, { displayName: "Mona" });
    const session = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      revoked: { reason: "sign_out", at: NOW },
    });

    const res = await updateProfile(session.accessToken, { displayName: "Changed" });

    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    expect((await storedProfile(user.id)).display_name).toBe("Mona");
  });

  it("TP-7.1x: only the caller's row changes; another user's profile is untouched", async () => {
    const { accessToken } = await signedInUser({ displayName: "Mona" });
    const other = await userFactory(h, { displayName: "Ahmed", timeZone: "UTC" });
    const before = await storedProfile(other.id);

    const res = await updateProfile(accessToken, {
      displayName: "Mona H",
      timeZone: "Africa/Cairo",
    });

    expect(res.status, res.body).toBe(200);
    expect(await storedProfile(other.id)).toEqual(before);
  });
});

/** Identity's tables other than users (§3.1). */
const OTHER_IDENTITY_TABLES = [
  "password_credentials",
  "google_identities",
  "two_step_credentials",
  "recovery_codes",
  "sessions",
  "session_refresh_tokens",
  "known_devices",
  "auth_challenges",
  "password_resets",
  "invitations",
  "email_bans",
  "identity_settings",
  "security_events",
  "data_exports",
] as const;

/** Every row of every other identity table, as JSON text, in a stable order. */
async function snapshotOtherTables(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of OTHER_IDENTITY_TABLES) {
    const { rows } = await h.executeSql(
      `SELECT row_to_json(t)::text AS j FROM ${table} t ORDER BY row_to_json(t)::text`,
    );
    out[table] = rows.map((r) => String(r["j"]));
  }
  return out;
}

describe("TP-7.2: a time-zone change touches no other table", () => {
  it("TP-7.2: a user with sessions, invitations and exports changes the zone → only users changes; every other identity row (updated_at included) is as before", async () => {
    const { user, accessToken } = await signedInUser({ timeZone: "UTC" });
    await passwordFactory(h, user.id);
    await googleIdentityFactory(h, { userId: user.id, email: "mona.g@example.com", now: NOW });
    await sessionFactory(h, { userId: user.id, now: NOW, clientKind: "web", delivery: "cookie" });
    await knownDeviceFactory(h, { userId: user.id, now: NOW });
    await invitationFactory(h, {
      email: "friend@example.com",
      now: NOW,
      inviterUserId: user.id,
      withToken: true,
    });
    await invitationFactory(h, {
      email: "old-friend@example.com",
      now: NOW,
      inviterUserId: user.id,
      revokedAt: NOW,
    });
    await exportFactory(h, { userId: user.id, now: NOW });
    const before = await snapshotOtherTables();
    expect(before["sessions"]).toHaveLength(2);
    expect(before["invitations"]).toHaveLength(2);
    expect(before["data_exports"]).toHaveLength(1);

    const res = await updateProfile(accessToken, { timeZone: "Pacific/Auckland" });

    expect(res.status, res.body).toBe(200);
    expect((await storedProfile(user.id)).time_zone).toBe("Pacific/Auckland");
    expect(await snapshotOtherTables()).toEqual(before);
  });
});

describe("TP-7.3: the appearance setting (A-24)", () => {
  it("TP-7.3: a new user's me.get answers theme 'system'", async () => {
    const { accessToken } = await signedInUser();

    const res = await getMe(accessToken);

    expect(res.status).toBe(200);
    expect((res.json() as { theme: unknown }).theme).toBe("system");
  });

  it("TP-7.3: updateProfile({ theme: 'dark' }) → stored and returned (also by me.get), and no preferences-changed job", async () => {
    const { user, accessToken } = await signedInUser();

    const res = await updateProfile(accessToken, { theme: "dark" });

    expect(res.status, res.body).toBe(200);
    expect((res.json() as { theme: unknown }).theme).toBe("dark");
    expect((await storedProfile(user.id)).theme).toBe("dark");
    expect(((await getMe(accessToken)).json() as { theme: unknown }).theme).toBe("dark");
    expect(await published()).toEqual([]);
  });

  it("TP-7.3: { theme: 'purple' } through me.updateProfile → 400 VALIDATION_FAILED on theme, nothing stored", async () => {
    const { user, accessToken } = await signedInUser();

    const res = await updateProfile(accessToken, { theme: "purple" });

    expect(res.status).toBe(400);
    const error = errorOf(res) as unknown as ValidationError;
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.data.issues.map((i) => i.path)).toEqual([["theme"]]);
    expect((await storedProfile(user.id)).theme).toBe("system");
  });

  it("TP-7.3: { theme: 'light', locale: 'en' } for an 'en' user → theme stored, no event (the locale didn't change)", async () => {
    const { user, accessToken } = await signedInUser({ locale: "en" });

    const res = await updateProfile(accessToken, { theme: "light", locale: "en" });

    expect(res.status, res.body).toBe(200);
    expect((await storedProfile(user.id)).theme).toBe("light");
    expect(await published()).toEqual([]);
  });

  it("TP-7.3: { theme: 'light', locale: 'en-XA' } for an 'en' user → one event whose fields are ['locale'] (never theme)", async () => {
    const { user, accessToken } = await signedInUser({ locale: "en" });

    const res = await updateProfile(accessToken, { theme: "light", locale: "en-XA" });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ theme: "light", locale: "en-XA" });
    expect(await published()).toEqual([{ userId: user.id, fields: ["locale"] }]);
  });

  it("TP-7.3x: theme with a zone and currency change → fields ['timeZone', 'baseCurrency'], theme not listed", async () => {
    const { user, accessToken } = await signedInUser({ timeZone: "UTC", baseCurrency: "USD" });

    const res = await updateProfile(accessToken, {
      timeZone: "Africa/Cairo",
      baseCurrency: "EGP",
      theme: "dark",
    });

    expect(res.status, res.body).toBe(200);
    expect(await published()).toEqual([{ userId: user.id, fields: ["timeZone", "baseCurrency"] }]);
  });

  it("TP-7.3x: every THEME_SETTINGS value is accepted and read back", async () => {
    const { user, accessToken } = await signedInUser();

    for (const theme of ["dark", "light", "system"] as const) {
      const res = await updateProfile(accessToken, { theme });
      expect(res.status, res.body).toBe(200);
      expect((await storedProfile(user.id)).theme).toBe(theme);
    }
  });

  it("TP-7.3x: users.theme defaults to 'system' and its check users_theme refuses other values", async () => {
    const user = await userFactory(h);

    expect((await storedProfile(user.id)).theme).toBe("system");
    const error = await h
      .executeSql("UPDATE users SET theme = 'purple' WHERE id = $1", [user.id])
      .then(
        () => null,
        (e: unknown) => e as { code?: string; constraint?: string },
      );
    expect({ code: error?.code, constraint: error?.constraint }).toEqual({
      code: "23514",
      constraint: "users_theme",
    });
  });
});
