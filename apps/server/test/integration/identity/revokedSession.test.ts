// A revoked session can't authorise a sensitive action (identity LLD A-117): F-28 requireConfirmedTx
// refuses it, and F-73 / F-74 re-check after locking the user row, so a revocation that commits
// while they wait on the lock (e.g. a password reset) wins. TP-5.21, against a real database and
// the real HTTP layer; the clock is fixed at T0.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import { withTransaction } from "../../../src/platform/db/transaction.js";
import type { Principal } from "../../../src/platform/http/context.js";
import * as credentialsRepo from "../../../src/identity/credentialsRepo.js";
import * as sessionsRepo from "../../../src/identity/sessionsRepo.js";
import { requireConfirmedTx } from "../../../src/identity/requireConfirmed.js";
import {
  FACTORY_PASSWORD,
  googleIdentityFactory,
  passwordFactory,
  sessionFactory,
  userFactory,
  type FactorySession,
} from "../../factories/identity.js";
import { buildIdentityApi, T0, type IdentityApi } from "../../support/identity.js";
import { call, errorOf } from "../../support/identityHttp.js";
import { waitFor } from "../../support/jobs.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { bearer, emailJobs, securityEvents } from "../../support/twoStep.js";

let api: IdentityApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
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

const passwordIs = async (userId: string, password: string): Promise<boolean> => {
  const stored = await credentialsRepo.getPasswordHash(h, userId);
  return api.container.identity.deps.hasher.verify(stored?.hash ?? null, password);
};

/** A password user (S) or a Google-only user (G), with a session confirmed now. */
async function signedIn(kind: "password" | "google") {
  const user = await userFactory(h);
  if (kind === "password") await passwordFactory(h, user.id);
  else await googleIdentityFactory(h, { userId: user.id, email: user.email, now: NOW });
  const session = await sessionFactory(h, {
    userId: user.id,
    now: NOW,
    confirmedAt: NOW,
    ...(kind === "google" ? { authMethod: "google" as const } : {}),
  });
  return { user, session };
}

/**
 * Holds the user row locked in a transaction of its own, starts `request`, waits until it's
 * blocked on a lock, revokes `session` in the held transaction and commits (what a racing reset
 * does). Returns the request's response.
 */
async function raceWithRevocation(
  userId: string,
  session: FactorySession,
  request: () => ReturnType<typeof call>,
): Promise<Awaited<ReturnType<typeof call>>> {
  let pending: ReturnType<typeof call> | undefined;
  await withTransaction(api.testDb.database, async (tx) => {
    await tx.executeSql("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    pending = request();
    await waitFor(
      async () => {
        const { rows } = await h.executeSql(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        return Number(rows[0]?.["n"]) > 0;
      },
      20_000,
      "the request to wait on the user row",
    );
    await sessionsRepo.revoke(
      tx,
      session.sessionId,
      "password_reset",
      new Date(NOW.epochMilliseconds),
    );
  });
  if (pending === undefined) throw new Error("the request wasn't started");
  return pending;
}

describe("TP-5.21: revoked sessions fail step-up (F-28, F-73, F-74, A-117)", () => {
  it("TP-5.21 (a): requireConfirmedTx for a session revoked after its step-up (still fresh) → UNAUTHENTICATED, not CONFIRMATION_REQUIRED", async () => {
    const { user, session } = await signedIn("password");
    const principal: Principal = { userId: user.id, isOwner: false, sessionId: session.sessionId };
    await sessionsRepo.revoke(h, session.sessionId, "sign_out", new Date(NOW.epochMilliseconds));

    const err: unknown = await requireConfirmedTx(api.container.identity.deps, h, principal).catch(
      (e: unknown) => e,
    );

    expect(err).toMatchObject({ key: "UNAUTHENTICATED", status: 401 });
  });

  it("TP-5.21 (b): me.changePassword waiting on the user row while its session is revoked and committed → 401 UNAUTHENTICATED; the password unchanged; no password_changed event", async () => {
    const { user, session } = await signedIn("password");

    const res = await raceWithRevocation(user.id, session, () =>
      call(
        api.app,
        "POST",
        "/me/password/change",
        { newPassword: NEW_PASSWORD, signOutOthers: false },
        { headers: bearer(session.accessToken) },
      ),
    );

    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    expect(await passwordIs(user.id, FACTORY_PASSWORD)).toBe(true);
    expect((await securityEvents(h, user.id)).map((e) => e.kind)).not.toContain("password_changed");
    expect(await emailJobs(api, "password_changed")).toEqual([]);
  }, 60_000);

  it("TP-5.21 (c): me.addPassword waiting on the user row while its session is revoked and committed → 401 UNAUTHENTICATED; no password stored; no password_added email", async () => {
    const { user, session } = await signedIn("google");

    const res = await raceWithRevocation(user.id, session, () =>
      call(
        api.app,
        "POST",
        "/me/password/add",
        { newPassword: NEW_PASSWORD },
        { headers: bearer(session.accessToken) },
      ),
    );

    expect(res.status).toBe(401);
    expect(errorOf(res).code).toBe("UNAUTHENTICATED");
    expect(await credentialsRepo.getPasswordHash(h, user.id)).toBeNull();
    expect((await securityEvents(h, user.id)).map((e) => e.kind)).not.toContain("password_added");
    expect(await emailJobs(api, "password_added")).toEqual([]);
  }, 60_000);
});
