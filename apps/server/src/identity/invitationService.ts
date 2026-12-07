// F-40 previewInvitation and F-41 acceptInvitation (password and Google methods).
import { Temporal, toInstantWire } from "@budmon/shared";
import { withTransaction } from "../platform/db/transaction.js";
import type { DbHandle } from "../platform/db/types.js";
import { BudmonError } from "../platform/errors/BudmonError.js";
import { ValidationFailedError } from "../platform/errors/platformErrors.js";
import { DEFAULT_INVITE_ALLOWANCE, RECENT_ACCEPT_WINDOW } from "./constants.js";
import * as bansRepo from "./bansRepo.js";
import * as challengesRepo from "./challengesRepo.js";
import type { GoogleClaims } from "./challengesRepo.js";
import * as credentialsRepo from "./credentialsRepo.js";
import { deviceLabelFor } from "./deviceLabel.js";
import { normaliseEmail } from "./emailAddress.js";
import {
  GoogleAccountInUseError,
  GoogleAccountNotAllowedError,
  SignupTicketInvalidError,
  InvitationExpiredError,
  type InvitationContext,
  InvitationInvalidError,
  InvitationRevokedError,
  InvitationUsedError,
  PasswordTooWeakError,
  UserCapReachedError,
} from "./identityErrors.js";
import { identityJobs } from "./identityJobs.js";
import type { IdentityDeps } from "./identityModule.js";
import * as invitationsRepo from "./invitationsRepo.js";
import type { InvitationRow } from "./invitationsRepo.js";
import { hitLimits } from "./limits.js";
import { checkPassword } from "./passwordPolicy.js";
import { validateProfile, type ProfileFields } from "./profileService.js";
import { recordSecurityEvent } from "./securityEventsService.js";
import { createSession, type IssuedSession, type ReqInfo } from "./sessionService.js";
import { isGoogleLinkViolation } from "./signInService.js";
import * as settingsRepo from "./settingsRepo.js";
import { hashToken, parseToken } from "./tokens.js";
import * as usersRepo from "./usersRepo.js";

export interface InvitationPreview {
  invitationId: string;
  email: string;
  inviterName: string | null;
  expiresAt: Temporal.Instant;
  origin: "direct" | "account_share" | "bootstrap";
}

const toDate = (i: Temporal.Instant): Date => new Date(i.epochMilliseconds);
const instant = (d: Date): Temporal.Instant => Temporal.Instant.fromEpochMilliseconds(d.getTime());

type AnyError = BudmonError<Record<string, unknown> | undefined>;
type Checked = { ok: true; invitation: InvitationRow } | { ok: false; error: AnyError };

/** The inviter's display name (null when none or erased) and the invitation's origin (A-58). */
async function invitationContext(
  tx: DbHandle,
  invitation: InvitationRow,
): Promise<InvitationContext> {
  const inviter =
    invitation.inviterUserId === null
      ? null
      : await usersRepo.findById(tx, invitation.inviterUserId);
  return { inviterName: inviter?.displayName ?? null, origin: invitation.origin };
}

/**
 * F-40's checks 3 to 6 inside the caller's transaction: lock the invitation, flip an overdue one
 * to expired (publishing the event) and apply the status and ban rules. A failure is returned,
 * not thrown, so the caller commits the flip before it throws.
 */
async function lockAndCheck(deps: IdentityDeps, tx: DbHandle, token: string): Promise<Checked> {
  const invitation = await invitationsRepo.findByTokenHash(tx, hashToken(token), { lock: true });
  if (invitation === null) return { ok: false, error: new InvitationInvalidError() };
  return checkLocked(deps, tx, invitation);
}

/** The status, expiry and ban checks on an invitation row the caller has locked. */
async function checkLocked(
  deps: IdentityDeps,
  tx: DbHandle,
  invitation: InvitationRow,
): Promise<Checked> {
  const now = toDate(deps.clock.now());
  if (await invitationsRepo.expireIfDue(tx, invitation.id, now)) {
    await deps.events.publish(tx, "identity.invitation-ended", {
      invitationId: invitation.id,
      reason: "expired",
    });
    return {
      ok: false,
      error: new InvitationExpiredError(
        toInstantWire(instant(invitation.expiresAt)),
        await invitationContext(tx, invitation),
      ),
    };
  }
  switch (invitation.status) {
    case "expired":
      return {
        ok: false,
        error: new InvitationExpiredError(
          toInstantWire(instant(invitation.expiresAt)),
          await invitationContext(tx, invitation),
        ),
      };
    case "revoked":
      return {
        ok: false,
        error: new InvitationRevokedError(await invitationContext(tx, invitation)),
      };
    case "accepted": {
      const since = deps.clock.now().subtract(RECENT_ACCEPT_WINDOW).epochMilliseconds;
      return {
        ok: false,
        error: new InvitationUsedError(
          invitation.acceptedAt !== null && invitation.acceptedAt.getTime() >= since,
          await invitationContext(tx, invitation),
        ),
      };
    }
    case "pending":
      break;
  }
  if (await bansRepo.isBanned(tx, invitation.email)) {
    return { ok: false, error: new InvitationInvalidError() };
  }
  return { ok: true, invitation };
}

/**
 * F-81 and F-85: F-40's checks 2 to 6 on an invitation token, in their own transaction (an expiry
 * flip commits before the error is thrown). No rate limit: the caller has its own.
 */
export async function requireOpenInvitation(
  deps: IdentityDeps,
  req: ReqInfo,
  rawToken: string | null,
): Promise<InvitationRow> {
  const token = parseToken("invitation", rawToken);
  if (token === null) throw new InvitationInvalidError();
  const checked = await withTransaction(deps.database, (tx) => lockAndCheck(deps, tx, token), {
    tracker: req.tracker,
  });
  if (!checked.ok) throw checked.error;
  return checked.invitation;
}

/** As requireOpenInvitation, in the caller's transaction (an expiry flip rolls back with a throw). */
export async function requireOpenInvitationTx(
  deps: IdentityDeps,
  tx: DbHandle,
  rawToken: string | null,
): Promise<InvitationRow> {
  const token = parseToken("invitation", rawToken);
  if (token === null) throw new InvitationInvalidError();
  const checked = await lockAndCheck(deps, tx, token);
  if (!checked.ok) throw checked.error;
  return checked.invitation;
}

/** F-86 (sign_up): the invitation must still be open; throws F-40's errors inside the caller's transaction. */
export async function requireInvitationStillOpen(
  deps: IdentityDeps,
  tx: DbHandle,
  invitationId: string,
): Promise<InvitationRow> {
  const invitation = await invitationsRepo.findById(tx, invitationId, { lock: true });
  if (invitation === null) throw new InvitationInvalidError();
  const checked = await checkLocked(deps, tx, invitation);
  if (!checked.ok) throw checked.error;
  return checked.invitation;
}

export async function previewInvitation(
  deps: IdentityDeps,
  input: { token: string },
  req: ReqInfo,
): Promise<InvitationPreview> {
  await hitLimits(deps, [{ limiter: "token.ip", subject: req.ip }]);
  const token = parseToken("invitation", input.token);
  if (token === null) throw new InvitationInvalidError();

  const result = await withTransaction(
    deps.database,
    async (tx) => {
      const checked = await lockAndCheck(deps, tx, token);
      if (!checked.ok) return checked;
      const { invitation } = checked;
      const inviter =
        invitation.inviterUserId === null
          ? null
          : await usersRepo.findById(tx, invitation.inviterUserId);
      return {
        ok: true as const,
        preview: {
          invitationId: invitation.id,
          email: invitation.email,
          inviterName: inviter?.displayName ?? null,
          expiresAt: instant(invitation.expiresAt),
          origin: invitation.origin,
        } satisfies InvitationPreview,
      };
    },
    { tracker: req.tracker },
  );
  if (!result.ok) throw result.error;
  return result.preview;
}

export interface AcceptInput extends ProfileFieldsRequired {
  token: string;
  method: { kind: "password"; password: string } | { kind: "google"; ticket: string };
  delivery: "cookie" | "bearer";
  presentedDeviceToken: string | null;
}

interface ProfileFieldsRequired {
  displayName: string;
  locale: string;
  timeZone: string;
  baseCurrency: string;
}

/** A second owner's insert hits the partial unique index on `is_product_owner`. */
const isSingleOwnerViolation = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { code?: unknown }).code === "23505" &&
  (e as { constraint?: unknown }).constraint === "users_single_owner";

export async function acceptInvitation(
  deps: IdentityDeps,
  input: AcceptInput,
  req: ReqInfo,
): Promise<IssuedSession> {
  try {
    const session = await accept(deps, input, req);
    deps.metrics.signIns.add(1, { method: "sign_up", error_key: "none" });
    return session;
  } catch (e) {
    deps.metrics.signIns.add(1, {
      method: "sign_up",
      error_key: e instanceof BudmonError ? e.key : "INTERNAL",
    });
    throw e;
  }
}

async function accept(
  deps: IdentityDeps,
  input: AcceptInput,
  req: ReqInfo,
): Promise<IssuedSession> {
  await hitLimits(deps, [{ limiter: "token.ip", subject: req.ip }]);
  const token = parseToken("invitation", input.token);
  if (token === null) throw new InvitationInvalidError();

  const profile: ProfileFields = {
    displayName: input.displayName,
    locale: input.locale,
    timeZone: input.timeZone,
    baseCurrency: input.baseCurrency,
  };
  const { value, issues } = await validateProfile(deps, deps.database.handle, profile);
  if (issues.length > 0) throw new ValidationFailedError(issues);

  let credential: Credential;
  if (input.method.kind === "google") {
    credential = { kind: "google", ticket: input.method.ticket };
  } else {
    // The password is checked and hashed before the main transaction, which holds locks.
    const pending = await invitationsRepo.findByTokenHash(deps.database.handle, hashToken(token));
    if (pending === null) throw new InvitationInvalidError();
    const problem = checkPassword(input.method.password, pending.email, deps.commonPasswords());
    if (problem !== null) throw new PasswordTooWeakError(problem);
    credential = { kind: "password", hash: await deps.hasher.hash(input.method.password) };
  }

  const result = await createUser(
    deps,
    input,
    req,
    token,
    value as ProfileFieldsRequired,
    credential,
  );
  if (result.kind === "failed") throw result.error;
  if (result.kind === "cap") {
    await notifyCapReached(deps, result.invitation);
    throw new UserCapReachedError();
  }
  return result.session;
}

type Credential = { kind: "password"; hash: string } | { kind: "google"; ticket: string };

type CreateResult =
  | { kind: "created"; session: IssuedSession }
  | { kind: "failed"; error: AnyError }
  | { kind: "cap"; invitation: InvitationRow };

async function createUser(
  deps: IdentityDeps,
  input: AcceptInput,
  req: ReqInfo,
  token: string,
  profile: ProfileFieldsRequired,
  credential: Credential,
): Promise<CreateResult> {
  let context: InvitationContext = { inviterName: null, origin: "direct" };
  try {
    return await withTransaction(
      deps.database,
      async (tx): Promise<CreateResult> => {
        const checked = await lockAndCheck(deps, tx, token);
        if (!checked.ok) return { kind: "failed", error: checked.error };
        const { invitation } = checked;
        context = await invitationContext(tx, invitation);

        const settings = await settingsRepo.getForUpdate(tx);
        if ((await usersRepo.findByEmail(tx, invitation.email)) !== null) {
          return { kind: "failed", error: new InvitationUsedError(false, context) };
        }
        if ((await usersRepo.countAll(tx)) + 1 > settings.userCap) {
          return { kind: "cap", invitation };
        }

        const now = toDate(deps.clock.now());
        let google: { ticketId: string; claims: GoogleClaims } | null = null;
        if (credential.kind === "google") {
          const found = await findGoogleTicket(tx, credential.ticket, invitation.id, now);
          if (found === null) return { kind: "failed", error: new SignupTicketInvalidError() };
          if (await bansRepo.isBanned(tx, normaliseEmail(found.claims.email))) {
            return { kind: "failed", error: new GoogleAccountNotAllowedError() };
          }
          if ((await credentialsRepo.findGoogleBySub(tx, found.claims.sub)) !== null) {
            return { kind: "failed", error: new GoogleAccountInUseError() };
          }
          google = found;
        }
        const userId = deps.ids.next();
        const bootstrap = invitation.origin === "bootstrap";
        await usersRepo.insert(tx, {
          id: userId,
          email: invitation.email,
          emailVerifiedAt: now,
          displayName: profile.displayName,
          locale: profile.locale,
          timeZone: profile.timeZone,
          baseCurrency: profile.baseCurrency,
          status: "active",
          deletionRequestedAt: null,
          deletionScheduledFor: null,
          deletionRequestedBy: null,
          isProductOwner: false,
          inviteAllowance: bootstrap ? null : DEFAULT_INVITE_ALLOWANCE,
          invitedByUserId: invitation.inviterUserId,
        });
        if (bootstrap) await usersRepo.setOwner(tx, userId);
        if (credential.kind === "password") {
          await credentialsRepo.upsertPassword(tx, userId, credential.hash);
        } else if (google !== null) {
          await credentialsRepo.insertGoogle(tx, {
            id: deps.ids.next(),
            userId,
            googleSub: google.claims.sub,
            emailAtLink: normaliseEmail(google.claims.email),
            linkedAt: now,
          });
          await challengesRepo.consume(tx, google.ticketId, now);
        }
        await invitationsRepo.markAccepted(tx, invitation.id, userId, now);

        const session = await createSession(deps, tx, {
          userId,
          delivery: input.delivery,
          clientKind: req.clientKind,
          deviceLabel: deviceLabelFor(req.clientKind, req.userAgent, req.deviceModel),
          authMethod: "sign_up",
          presentedDeviceToken: input.presentedDeviceToken,
        });
        await recordSecurityEvent(deps, tx, {
          userId,
          kind: "sign_up",
          sessionId: session.sessionId,
          clientKind: req.clientKind,
        });
        await deps.events.publish(tx, "identity.user-created", {
          userId,
          invitationId: invitation.id,
        });
        return { kind: "created", session };
      },
      { tracker: req.tracker },
    );
  } catch (e) {
    if (isSingleOwnerViolation(e))
      return { kind: "failed", error: new InvitationRevokedError(context) };
    if (isGoogleLinkViolation(e)) return { kind: "failed", error: new GoogleAccountInUseError() };
    throw e;
  }
}

/** The unconsumed, unexpired sign-up ticket issued for this invitation, locked; else null. */
async function findGoogleTicket(
  tx: DbHandle,
  rawTicket: string,
  invitationId: string,
  now: Date,
): Promise<{ ticketId: string; claims: GoogleClaims } | null> {
  const ticket = parseToken("ticket", rawTicket);
  if (ticket === null) return null;
  const row = await challengesRepo.findByTokenHashForUpdate(tx, "google_signup", hashToken(ticket));
  if (
    row === null ||
    row.data.kind !== "google_signup" ||
    row.consumedAt !== null ||
    row.expiresAt.getTime() <= now.getTime() ||
    row.invitationId !== invitationId
  ) {
    return null;
  }
  return { ticketId: row.id, claims: row.data.claims };
}

/** One email per recipient, in its own transaction, so the notice outlives the refused sign-up. */
async function notifyCapReached(deps: IdentityDeps, invitation: InvitationRow): Promise<void> {
  await withTransaction(deps.database, async (tx) => {
    const send = (recipient: "inviter" | "owner") =>
      deps.queue.enqueue(tx, identityJobs.emailSend, {
        kind: "invitation_cap_failed",
        refId: invitation.id,
        recipient,
      });
    if (invitation.inviterUserId !== null) await send("inviter");
    const owner = await usersRepo.findOwner(tx);
    if (owner !== null && owner.id !== invitation.inviterUserId) await send("owner");
  });
}
