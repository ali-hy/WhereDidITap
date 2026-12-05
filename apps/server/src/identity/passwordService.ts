// F-70 to F-74: password reset, change and add.
import { withTransaction } from "../platform/db/transaction.js";
import type { DbHandle } from "../platform/db/types.js";
import { UnauthenticatedError } from "../platform/errors/platformErrors.js";
import type { Principal } from "../platform/http/context.js";
import { RESET_MAX_FAILED_CODES, RESET_MAX_OUTSTANDING, RESET_TTL } from "./constants.js";
import * as credentialsRepo from "./credentialsRepo.js";
import { deviceLabelFor } from "./deviceLabel.js";
import { normaliseEmail } from "./emailAddress.js";
import {
  PasswordAlreadySetError,
  PasswordRequiredError,
  PasswordReusedError,
  PasswordTooWeakError,
  ResetLinkInvalidError,
  TwoStepCodeInvalidError,
} from "./identityErrors.js";
import { identityJobs } from "./identityJobs.js";
import type { IdentityDeps } from "./identityModule.js";
import { hitLimits } from "./limits.js";
import { checkPassword } from "./passwordPolicy.js";
import { requireConfirmedTx } from "./requireConfirmed.js";
import * as resetsRepo from "./resetsRepo.js";
import type { ResetRow } from "./resetsRepo.js";
import { recordSecurityEvent } from "./securityEventsService.js";
import {
  createSession,
  revokeAllSessionsTx,
  type ReqInfo,
  type SignInOutcome,
} from "./sessionService.js";
import { isClosed } from "./signInService.js";
import { hashToken, parseToken } from "./tokens.js";
import * as twoStepRepo from "./twoStepRepo.js";
import { checkSecondFactor, requireOneFactor } from "./twoStepService.js";
import * as usersRepo from "./usersRepo.js";
import type { UserRow } from "./usersRepo.js";

const toDate = (i: { epochMilliseconds: number }): Date => new Date(i.epochMilliseconds);

/** F-70: always silent; a link is made only for a user who may use one. */
export async function requestPasswordReset(
  deps: IdentityDeps,
  input: { email: string },
  req: ReqInfo,
): Promise<void> {
  const email = normaliseEmail(input.email);
  await hitLimits(deps, [
    { limiter: "reset.ip", subject: req.ip },
    { limiter: "reset.email", subject: email },
  ]);
  await withTransaction(
    deps.database,
    async (tx) => {
      const user = await usersRepo.findByEmail(tx, email, { lock: true });
      if (user === null || (await isClosed(tx, user))) return;
      const now = deps.clock.now();
      const outstanding = await resetsRepo.countOutstanding(tx, user.id, toDate(now));
      if (outstanding >= RESET_MAX_OUTSTANDING) return;
      const hasPassword = (await credentialsRepo.getPasswordHash(tx, user.id)) !== null;
      const id = deps.ids.next();
      await resetsRepo.insert(tx, { id, userId: user.id, expiresAt: toDate(now.add(RESET_TTL)) });
      await deps.queue.enqueue(tx, identityJobs.emailSend, {
        kind: hasPassword ? "password_reset" : "password_set",
        refId: id,
      });
    },
    { tracker: req.tracker },
  );
}

/** A link is valid while unused, not invalidated and unexpired. */
function isLive(row: ResetRow | null, nowMs: number): row is ResetRow {
  return (
    row !== null &&
    row.usedAt === null &&
    row.invalidatedAt === null &&
    row.expiresAt.getTime() > nowMs
  );
}

/** F-71. */
export async function previewReset(
  deps: IdentityDeps,
  input: { token: string },
  req: ReqInfo,
): Promise<{ twoStepRequired: boolean; kind: "reset" | "set" }> {
  await hitLimits(deps, [{ limiter: "token.ip", subject: req.ip }]);
  const token = parseToken("reset", input.token);
  if (token === null) throw new ResetLinkInvalidError();
  const pool = deps.database.handle;
  const row = await resetsRepo.findByTokenHash(pool, hashToken(token));
  if (!isLive(row, deps.clock.now().epochMilliseconds)) throw new ResetLinkInvalidError();
  const user = await usersRepo.findById(pool, row.userId);
  if (user === null || (await isClosed(pool, user))) throw new ResetLinkInvalidError();
  const hasPassword = (await credentialsRepo.getPasswordHash(pool, user.id)) !== null;
  const twoStep = await twoStepRepo.get(pool, user.id);
  return { twoStepRequired: twoStep?.state === "enabled", kind: hasPassword ? "reset" : "set" };
}

/** Throws PASSWORD_TOO_WEAK with the policy's first problem. */
function enforcePolicy(deps: IdentityDeps, password: string, email: string): void {
  const problem = checkPassword(password, email, deps.commonPasswords());
  if (problem !== null) throw new PasswordTooWeakError(problem);
}

type ResetResult =
  | { kind: "signed_in"; outcome: Extract<SignInOutcome, { status: "signed_in" }> }
  | { kind: "wrong"; attemptsLeft: number }
  | { kind: "exhausted" };

/** F-72. */
export async function resetPassword(
  deps: IdentityDeps,
  input: {
    token: string;
    newPassword: string;
    code: string | null;
    recoveryCode: string | null;
    delivery: "cookie" | "bearer";
    presentedDeviceToken: string | null;
  },
  req: ReqInfo,
): Promise<Extract<SignInOutcome, { status: "signed_in" }>> {
  await hitLimits(deps, [{ limiter: "token.ip", subject: req.ip }]);
  const token = parseToken("reset", input.token);
  if (token === null) throw new ResetLinkInvalidError();
  const tokenHash = hashToken(token);

  // Outside the transaction: the policy and the slow hash.
  const pool = deps.database.handle;
  const preRow = await resetsRepo.findByTokenHash(pool, tokenHash);
  const preUser = preRow === null ? null : await usersRepo.findById(pool, preRow.userId);
  if (preRow === null || preUser === null) throw new ResetLinkInvalidError();
  enforcePolicy(deps, input.newPassword, preUser.email);
  const hash = await deps.hasher.hash(input.newPassword);

  const result = await withTransaction(
    deps.database,
    async (tx): Promise<ResetResult> => {
      const now = deps.clock.now();
      // Lock order: the user, then the reset row.
      const user = await usersRepo.findById(tx, preRow.userId, { lock: true });
      if (user === null || (await isClosed(tx, user))) throw new ResetLinkInvalidError();
      const row = await resetsRepo.findByTokenHashForUpdate(tx, tokenHash);
      if (!isLive(row, now.epochMilliseconds) || row.userId !== user.id) {
        throw new ResetLinkInvalidError();
      }

      const twoStep = await twoStepRepo.get(tx, user.id);
      let recoveryUsed = false;
      if (twoStep?.state === "enabled") {
        requireOneFactor(input);
        const check = await checkSecondFactor(deps, tx, user.id, input, req);
        if (!check.ok) {
          const failed = await resetsRepo.incrementFailedCodes(tx, row.id);
          if (failed >= RESET_MAX_FAILED_CODES) {
            await resetsRepo.invalidate(tx, row.id, toDate(now));
            return { kind: "exhausted" };
          }
          return { kind: "wrong", attemptsLeft: RESET_MAX_FAILED_CODES - failed };
        }
        recoveryUsed = check.method === "recovery";
      }

      const hadPassword = (await credentialsRepo.getPasswordHash(tx, user.id)) !== null;
      await credentialsRepo.upsertPassword(tx, user.id, hash);
      await resetsRepo.markUsed(tx, row.id, toDate(now));
      await resetsRepo.invalidateOthers(tx, user.id, row.id, toDate(now));
      await revokeAllSessionsTx(deps, tx, user.id, "password_reset", now);
      const session = await createSession(deps, tx, {
        userId: user.id,
        delivery: input.delivery,
        clientKind: req.clientKind,
        deviceLabel: deviceLabelFor(req.clientKind, req.userAgent, req.deviceModel),
        authMethod: "reset",
        presentedDeviceToken: input.presentedDeviceToken,
      });
      await recordSecurityEvent(deps, tx, {
        userId: user.id,
        kind: "password_reset",
        sessionId: session.sessionId,
        clientKind: req.clientKind,
        email: hadPassword ? "password_changed" : "password_added",
      });
      let recoveryCodesLeft: number | null = null;
      if (recoveryUsed) {
        await recordSecurityEvent(deps, tx, {
          userId: user.id,
          kind: "recovery_code_used",
          sessionId: session.sessionId,
          clientKind: req.clientKind,
          email: "recovery_code_used",
        });
        recoveryCodesLeft = await twoStepRepo.countUnusedCodes(tx, user.id);
      }
      return { kind: "signed_in", outcome: { status: "signed_in", session, recoveryCodesLeft } };
    },
    { tracker: req.tracker },
  );

  if (result.kind === "signed_in") return result.outcome;
  if (result.kind === "wrong") throw new TwoStepCodeInvalidError(result.attemptsLeft);
  throw new ResetLinkInvalidError("too_many_codes");
}

/** The principal's own user row, locked. */
async function ownUser(tx: DbHandle, principal: Principal, lock: boolean): Promise<UserRow> {
  const user = await usersRepo.findById(tx, principal.userId, { lock });
  if (user === null) throw new UnauthenticatedError();
  return user;
}

/** F-73. */
export async function changePassword(
  deps: IdentityDeps,
  principal: Principal,
  input: { newPassword: string; signOutOthers: boolean },
  req: Pick<ReqInfo, "clientKind" | "tracker">,
): Promise<{ revokedOthers: number }> {
  // Outside the transaction: the step-up, the checks and the slow hash.
  const pool = deps.database.handle;
  await requireConfirmedTx(deps, pool, principal);
  const pre = await ownUser(pool, principal, false);
  const preCurrent = await credentialsRepo.getPasswordHash(pool, pre.id);
  if (preCurrent === null) throw new PasswordRequiredError();
  enforcePolicy(deps, input.newPassword, pre.email);
  if (await deps.hasher.verify(preCurrent.hash, input.newPassword)) throw new PasswordReusedError();
  const hash = await deps.hasher.hash(input.newPassword);

  return withTransaction(
    deps.database,
    async (tx) => {
      const user = await ownUser(tx, principal, true);
      await requireConfirmedTx(deps, tx, principal);
      const now = deps.clock.now();
      await resetsRepo.invalidateOthers(tx, user.id, null, toDate(now));
      const current = await credentialsRepo.getPasswordHash(tx, user.id);
      if (current === null) throw new PasswordRequiredError();
      await credentialsRepo.upsertPassword(tx, user.id, hash);
      const revokedOthers = input.signOutOthers
        ? await revokeAllSessionsTx(deps, tx, user.id, "password_changed", now, principal.sessionId)
        : 0;
      await recordSecurityEvent(deps, tx, {
        userId: user.id,
        kind: "password_changed",
        sessionId: principal.sessionId,
        clientKind: req.clientKind,
        email: "password_changed",
      });
      return { revokedOthers };
    },
    { tracker: req.tracker },
  );
}

/** F-74. */
export async function addPassword(
  deps: IdentityDeps,
  principal: Principal,
  input: { newPassword: string },
  req: Pick<ReqInfo, "clientKind" | "tracker">,
): Promise<void> {
  const pool = deps.database.handle;
  await requireConfirmedTx(deps, pool, principal);
  const pre = await ownUser(pool, principal, false);
  if ((await credentialsRepo.getPasswordHash(pool, pre.id)) !== null) {
    throw new PasswordAlreadySetError();
  }
  enforcePolicy(deps, input.newPassword, pre.email);
  const hash = await deps.hasher.hash(input.newPassword);

  await withTransaction(
    deps.database,
    async (tx) => {
      const user = await ownUser(tx, principal, true);
      await requireConfirmedTx(deps, tx, principal);
      await resetsRepo.invalidateOthers(tx, user.id, null, toDate(deps.clock.now()));
      if ((await credentialsRepo.getPasswordHash(tx, user.id)) !== null) {
        throw new PasswordAlreadySetError();
      }
      await credentialsRepo.upsertPassword(tx, user.id, hash);
      await recordSecurityEvent(deps, tx, {
        userId: user.id,
        kind: "password_added",
        sessionId: principal.sessionId,
        clientKind: req.clientKind,
        email: "password_added",
      });
    },
    { tracker: req.tracker },
  );
}
