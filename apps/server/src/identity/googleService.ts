// F-81 to F-87: Google sign-in (the web redirect flow, the Android nonce flow, resolving a Google
// identity for every intent) and disconnecting Google.
import type { Temporal } from "@budmon/shared";
import { withTransaction } from "../platform/db/transaction.js";
import type { DbHandle } from "../platform/db/types.js";
import type { Config } from "../platform/config/schema.js";
import { createPkcePair } from "../platform/crypto/oauth.js";
import { BudmonError } from "../platform/errors/BudmonError.js";
import {
  NotFoundError,
  UnauthenticatedError,
  ValidationFailedError,
} from "../platform/errors/platformErrors.js";
import type { Principal } from "../platform/http/context.js";
import { sha256, timingSafeEqualBytes } from "../platform/security/hashing.js";
import {
  CONFIRM_VALIDITY,
  GOOGLE_CONFIRM_MAX_AGE,
  GOOGLE_FLOW_TTL,
  HANDOFF_TTL,
  SIGNUP_TICKET_TTL,
} from "./constants.js";
import * as bansRepo from "./bansRepo.js";
import * as challengesRepo from "./challengesRepo.js";
import type { ChallengeIntent, GoogleClaims } from "./challengesRepo.js";
import * as credentialsRepo from "./credentialsRepo.js";
import { readCookie, setCookie } from "./cookies.js";
import { normaliseEmail } from "./emailAddress.js";
import {
  AccountClosedError,
  GoogleAccountInUseError,
  GoogleAccountMismatchError,
  GoogleAccountNotAllowedError,
  GoogleAccountUnknownError,
  GoogleEmailUnverifiedError,
  GoogleOtherAccountLinkedError,
  GoogleSignInFailedError,
  GoogleUnavailableError,
  PasswordRequiredError,
} from "./identityErrors.js";
import type { IdentityDeps } from "./identityModule.js";
import { GoogleError, type GoogleOidc } from "./googleOidc.js";
import {
  requireOpenInvitation,
  requireInvitationStillOpen,
  requireOpenInvitationTx,
} from "./invitationService.js";
import { hitLimits } from "./limits.js";
import { requireConfirmedTx } from "./requireConfirmed.js";
import { recordSecurityEvent } from "./securityEventsService.js";
import type { ReqInfo, SignInOutcome } from "./sessionService.js";
import * as sessionsRepo from "./sessionsRepo.js";
import { finishFirstFactorTx, isClosed, isGoogleLinkViolation } from "./signInService.js";
import { generateNonce, generateToken, hashToken, parseToken } from "./tokens.js";
import * as usersRepo from "./usersRepo.js";

export type GoogleOutcome =
  | (SignInOutcome & { returnTo: string })
  | {
      status: "sign_up";
      signUpTicket: string;
      googleEmail: string;
      suggestedName: string | null;
      returnTo: string;
    }
  | { status: "linked"; returnTo: string }
  | { status: "confirmed"; confirmedUntil: Temporal.Instant; returnTo: string };

type GoogleConfig = NonNullable<NonNullable<Config["api"]>["googleSignIn"]>;

const RETURN_TO = /^\/[A-Za-z0-9/_-]{0,200}$/;
const ANDROID_RETURN_TO = "/";

const toDate = (i: Temporal.Instant): Date => new Date(i.epochMilliseconds);

/** The configuration and client, or GOOGLE_UNAVAILABLE when Google sign-in is off. */
function requireGoogle(deps: IdentityDeps): { cfg: GoogleConfig; google: GoogleOidc } {
  const cfg = deps.config.api?.googleSignIn;
  if (cfg === undefined || deps.google === null) throw new GoogleUnavailableError();
  return { cfg, google: deps.google };
}

function originOf(value: string | null): string | null {
  if (value === null) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

const isPublicIntent = (intent: ChallengeIntent): boolean =>
  intent === "sign_in" || intent === "sign_up";

/**
 * F-81 step 5 and F-84 step 2: the intent's requirements. Returns the principal's ids for link
 * and confirm (null for the public intents) and the `login_hint` for confirm.
 */
async function checkIntent(
  deps: IdentityDeps,
  intent: ChallengeIntent,
  principal: Principal | null,
): Promise<{ userId: string | null; sessionId: string | null; loginHint?: string }> {
  if (intent === "sign_in" || intent === "sign_up") return { userId: null, sessionId: null };
  if (principal === null) throw new UnauthenticatedError();
  const pool = deps.database.handle;
  if (intent === "link") {
    await requireConfirmedTx(deps, pool, principal);
    return { userId: principal.userId, sessionId: principal.sessionId };
  }
  const linked = await credentialsRepo.findGoogleByUser(pool, principal.userId);
  if (linked === null) throw new GoogleAccountMismatchError();
  return {
    userId: principal.userId,
    sessionId: principal.sessionId,
    loginHint: linked.emailAtLink,
  };
}

/** F-81: the authorization URL, a stored challenge and the binding cookie value. */
export async function startGoogleWebFlow(
  deps: IdentityDeps,
  input: { intent: ChallengeIntent; invitationToken: string | null; returnTo: string },
  req: ReqInfo,
  principal: Principal | null,
): Promise<{ authorizationUrl: string; bindingCookie: string }> {
  const { cfg, google } = requireGoogle(deps);
  await hitLimits(deps, [{ limiter: "google.ip", subject: req.ip }]);

  const appOrigin = originOf(req.origin);
  if (appOrigin === null || !cfg.appOrigins.some((o) => o.origin === appOrigin)) {
    throw new GoogleSignInFailedError();
  }
  if (!RETURN_TO.test(input.returnTo) || input.returnTo.startsWith("//")) {
    throw new ValidationFailedError([
      { path: ["returnTo"], code: "invalid_return_to", message: "Invalid return path" },
    ]);
  }

  let invitationId: string | null = null;
  if (input.intent === "sign_up") {
    invitationId = (await requireOpenInvitation(deps, req, input.invitationToken)).id;
  }
  const who = await checkIntent(deps, input.intent, principal);

  const state = generateToken("state");
  const nonce = generateNonce();
  const binding = generateNonce();
  const pkce = createPkcePair();
  const expiresAt = deps.clock.now().add(GOOGLE_FLOW_TTL);
  await withTransaction(
    deps.database,
    (tx) =>
      challengesRepo.insert(tx, {
        id: deps.ids.next(),
        kind: "google_web",
        tokenHash: hashToken(state),
        bindingHash: sha256(binding),
        userId: who.userId,
        sessionId: who.sessionId,
        invitationId,
        data: {
          kind: "google_web",
          intent: input.intent,
          appOrigin,
          returnTo: input.returnTo,
          codeVerifier: pkce.verifier.reveal(),
          nonce,
          claims: null,
        },
        expiresAt: toDate(expiresAt),
      }),
    { tracker: req.tracker },
  );

  const url = google.authorizationUrl({
    state,
    nonce,
    codeChallenge: pkce.challenge,
    prompt: "select_account",
    ...(who.loginHint === undefined ? {} : { loginHint: who.loginHint }),
  });
  return {
    authorizationUrl: url.href,
    bindingCookie: setCookie("binding", binding, GOOGLE_FLOW_TTL, req.host),
  };
}

type CallbackOutcome = "ok" | "cancelled" | "failed" | "unavailable";

type CallbackResult = { location: string; outcome?: CallbackOutcome };

/** F-82: Google's redirect back. Returns a location; throws only on an unexpected failure. */
export async function handleGoogleCallback(
  deps: IdentityDeps,
  q: { code: string | null; state: string | null; error: string | null },
  req: { ip: string },
): Promise<{ location: string }> {
  const { location, outcome } = await runGoogleCallback(deps, q, req);
  // Logged once, after the transactions have committed.
  if (outcome !== undefined) deps.logger.info("google_callback", { outcome });
  return { location };
}

async function runGoogleCallback(
  deps: IdentityDeps,
  q: { code: string | null; state: string | null; error: string | null },
  req: { ip: string },
): Promise<CallbackResult> {
  try {
    await hitLimits(deps, [{ limiter: "google.ip", subject: req.ip }]);
  } catch (e) {
    if (e instanceof BudmonError && e.key === "RATE_LIMITED") {
      return { location: "/sign-in?error=rate_limited" };
    }
    throw e;
  }
  const done = (outcome: CallbackOutcome, location: string): CallbackResult => ({
    location,
    outcome,
  });
  const unknownFlow = (): CallbackResult => done("failed", "/sign-in?error=google_failed");

  const state = parseToken("state", q.state);
  const cfg = deps.config.api?.googleSignIn;
  if (state === null || cfg === undefined || deps.google === null) return unknownFlow();
  const google = deps.google;

  // Transaction 1: validate the state and claim it with a hand-off hash.
  type Claimed = {
    id: string;
    origin: string;
    nonce: string;
    codeVerifier: string;
    handoff: string;
  };
  const first = await withTransaction(
    deps.database,
    async (tx): Promise<CallbackResult | Claimed> => {
      const challenge = await challengesRepo.findByTokenHashForUpdate(
        tx,
        "google_web",
        hashToken(state),
      );
      const now = deps.clock.now();
      if (
        challenge === null ||
        challenge.data.kind !== "google_web" ||
        challenge.consumedAt !== null ||
        challenge.secondaryHash !== null ||
        challenge.expiresAt.getTime() <= now.epochMilliseconds
      ) {
        return unknownFlow();
      }
      const data = challenge.data;
      const origin = data.appOrigin;
      const consumeAndGo = async (outcome: CallbackOutcome, fragment: string) => {
        await challengesRepo.consume(tx, challenge.id, toDate(now));
        return done(outcome, `${origin}/auth/google#${fragment}`);
      };
      if (q.error !== null) return consumeAndGo("cancelled", "e=cancelled");
      if (q.code === null) return consumeAndGo("failed", "e=failed");

      const handoff = generateToken("handoff");
      if (!(await challengesRepo.claimCallback(tx, challenge.id, hashToken(handoff)))) {
        return unknownFlow();
      }
      return {
        id: challenge.id,
        origin,
        nonce: data.nonce,
        codeVerifier: data.codeVerifier,
        handoff,
      };
    },
  );
  if ("location" in first) return first;
  const code = q.code as string;

  // Google calls: no transaction open.
  let claims: (GoogleClaims & { nonce: string | null }) | null = null;
  let failure: CallbackOutcome = "failed";
  try {
    const { idToken } = await google.exchangeCode(code, first.codeVerifier);
    claims = await google.verifyIdToken(idToken, {
      audience: cfg.clientId,
      authorizedParties: [cfg.clientId],
    });
    if (claims.nonce !== first.nonce) claims = null;
  } catch (e) {
    if (e instanceof GoogleError && e.reason === "unavailable") failure = "unavailable";
  }

  // Transaction 2: store the result, or consume the flow on failure.
  return withTransaction(deps.database, async (tx) => {
    const challenge = await challengesRepo.findBySecondaryHashForUpdate(
      tx,
      "google_web",
      hashToken(first.handoff),
    );
    const now = deps.clock.now();
    const base = `${first.origin}/auth/google#`;
    if (challenge === null || challenge.consumedAt !== null) {
      return done("failed", `${base}e=failed`);
    }
    if (claims === null) {
      await challengesRepo.consume(tx, challenge.id, toDate(now));
      return done(failure, `${base}${failure === "unavailable" ? "e=unavailable" : "e=failed"}`);
    }
    const stored: GoogleClaims = {
      sub: claims.sub,
      email: claims.email,
      emailVerified: claims.emailVerified,
      name: claims.name,
      iat: claims.iat,
    };
    await challengesRepo.setCallbackResult(tx, challenge.id, {
      secondaryHash: hashToken(first.handoff),
      claims: stored,
      expiresAt: toDate(now.add(HANDOFF_TTL)),
    });
    return done("ok", `${base}h=${first.handoff}`);
  });
}

type Resolved<T> = { value: T } | { error: Error };

/** Runs `work` under a savepoint; a BudmonError is returned so the consumption still commits. */
async function underSavepoint<T>(tx: DbHandle, work: () => Promise<T>): Promise<Resolved<T>> {
  await tx.executeSql("SAVEPOINT google_resolve", []);
  try {
    return { value: await work() };
  } catch (e) {
    if (!(e instanceof BudmonError)) throw e;
    await tx.executeSql("ROLLBACK TO SAVEPOINT google_resolve", []);
    return { error: e };
  }
}

function unwrap<T>(r: Resolved<T>): T {
  if ("error" in r) throw r.error;
  return r.value;
}

/** F-83: the hand-off, bound to the browser by its cookie, resolved into an outcome. */
export async function completeGoogleWebFlow(
  deps: IdentityDeps,
  input: { handoff: string; delivery: "cookie"; presentedDeviceToken: string | null },
  req: ReqInfo,
  principal: Principal | null,
): Promise<GoogleOutcome> {
  requireGoogle(deps);
  await hitLimits(deps, [{ limiter: "google.ip", subject: req.ip }]);
  const handoff = parseToken("handoff", input.handoff);
  if (handoff === null) throw new GoogleSignInFailedError();

  const result = await withTransaction(
    deps.database,
    async (tx) => {
      const challenge = await challengesRepo.findBySecondaryHashForUpdate(
        tx,
        "google_web",
        hashToken(handoff),
      );
      const now = deps.clock.now();
      if (
        challenge === null ||
        challenge.data.kind !== "google_web" ||
        challenge.data.claims === null ||
        challenge.consumedAt !== null ||
        challenge.expiresAt.getTime() <= now.epochMilliseconds
      ) {
        throw new GoogleSignInFailedError();
      }
      const data = challenge.data;
      const binding = readCookie("binding", req.cookies, req.host);
      if (
        binding === null ||
        challenge.bindingHash === null ||
        !timingSafeEqualBytes(sha256(binding), challenge.bindingHash)
      ) {
        throw new GoogleSignInFailedError();
      }
      if (isPublicIntent(data.intent) !== (principal === null)) throw new GoogleSignInFailedError();
      if (principal !== null && principal.sessionId !== challenge.sessionId) {
        throw new GoogleSignInFailedError();
      }

      await challengesRepo.consume(tx, challenge.id, toDate(now));
      return underSavepoint(tx, () =>
        resolveGoogleIdentity(
          deps,
          tx,
          {
            claims: data.claims as GoogleClaims,
            intent: data.intent,
            invitationId: challenge.invitationId,
            principal,
            delivery: input.delivery,
            presentedDeviceToken: input.presentedDeviceToken,
            returnTo: data.returnTo,
          },
          req,
        ),
      );
    },
    { tracker: req.tracker },
  );
  return unwrap(result);
}

/** F-84: a nonce the Android app puts in its ID-token request. */
export async function issueGoogleNonce(
  deps: IdentityDeps,
  input: { intent: ChallengeIntent },
  req: ReqInfo,
  principal: Principal | null,
): Promise<{ nonce: string; expiresAt: Temporal.Instant }> {
  const { cfg } = requireGoogle(deps);
  if (cfg.androidClientIds.length === 0) throw new GoogleUnavailableError();
  await hitLimits(deps, [{ limiter: "google.ip", subject: req.ip }]);
  if (isPublicIntent(input.intent) !== (principal === null)) throw new UnauthenticatedError();
  const who = await checkIntent(deps, input.intent, principal);

  const nonce = generateNonce();
  const expiresAt = deps.clock.now().add(GOOGLE_FLOW_TTL);
  await withTransaction(
    deps.database,
    (tx) =>
      challengesRepo.insert(tx, {
        id: deps.ids.next(),
        kind: "google_nonce",
        tokenHash: hashToken(nonce),
        userId: who.userId,
        sessionId: who.sessionId,
        data: { kind: "google_nonce", intent: input.intent },
        expiresAt: toDate(expiresAt),
      }),
    { tracker: req.tracker },
  );
  return { nonce, expiresAt };
}

/** F-85: an ID token from Android's Credential Manager, checked against a stored nonce. */
export async function completeGoogleAndroid(
  deps: IdentityDeps,
  input: {
    idToken: string;
    invitationToken: string | null;
    delivery: "bearer";
    presentedDeviceToken: string | null;
  },
  req: ReqInfo,
  principal: Principal | null,
): Promise<GoogleOutcome> {
  const { cfg, google } = requireGoogle(deps);
  if (cfg.androidClientIds.length === 0) throw new GoogleUnavailableError();
  await hitLimits(deps, [{ limiter: "google.ip", subject: req.ip }]);

  let claims: GoogleClaims & { nonce: string | null };
  try {
    claims = await google.verifyIdToken(input.idToken, {
      audience: cfg.clientId,
      authorizedParties: cfg.androidClientIds,
    });
  } catch (e) {
    if (e instanceof GoogleError && e.reason === "unavailable") throw new GoogleUnavailableError();
    throw new GoogleSignInFailedError();
  }
  if (claims.nonce === null) throw new GoogleSignInFailedError();
  const { nonce, ...stored } = claims;

  const result = await withTransaction(
    deps.database,
    async (tx) => {
      const challenge = await challengesRepo.findByTokenHashForUpdate(
        tx,
        "google_nonce",
        hashToken(nonce),
      );
      const now = deps.clock.now();
      if (
        challenge === null ||
        challenge.data.kind !== "google_nonce" ||
        challenge.consumedAt !== null ||
        challenge.expiresAt.getTime() <= now.epochMilliseconds
      ) {
        throw new GoogleSignInFailedError();
      }
      const intent = challenge.data.intent;
      if (principal === null) {
        if (challenge.userId !== null || !isPublicIntent(intent))
          throw new GoogleSignInFailedError();
      } else if (challenge.sessionId !== principal.sessionId || isPublicIntent(intent)) {
        throw new GoogleSignInFailedError();
      }

      await challengesRepo.consume(tx, challenge.id, toDate(now));
      return underSavepoint(tx, async () => {
        const invitationId =
          intent === "sign_up"
            ? (await requireOpenInvitationTx(deps, tx, input.invitationToken)).id
            : null;
        return resolveGoogleIdentity(
          deps,
          tx,
          {
            claims: stored,
            intent,
            invitationId,
            principal,
            delivery: input.delivery,
            presentedDeviceToken: input.presentedDeviceToken,
            returnTo: ANDROID_RETURN_TO,
          },
          req,
        );
      });
    },
    { tracker: req.tracker },
  );
  return unwrap(result);
}

/** F-86: what a verified Google identity means for the intent, in the caller's transaction. */
export async function resolveGoogleIdentity(
  deps: IdentityDeps,
  h: DbHandle,
  input: {
    claims: GoogleClaims;
    intent: ChallengeIntent;
    invitationId: string | null;
    principal: Principal | null;
    delivery: "cookie" | "bearer";
    presentedDeviceToken: string | null;
    returnTo: string;
  },
  req: ReqInfo,
): Promise<GoogleOutcome> {
  const email = normaliseEmail(input.claims.email);
  if (await bansRepo.isBanned(h, email)) throw new GoogleAccountNotAllowedError();

  switch (input.intent) {
    case "sign_in":
      try {
        return await resolveSignIn(deps, h, input, email, req);
      } catch (e) {
        deps.metrics.signIns.add(1, {
          method: "google",
          error_key: e instanceof BudmonError ? e.key : "INTERNAL",
        });
        throw e;
      }
    case "sign_up":
      return resolveSignUp(deps, h, input, email);
    case "link":
      return resolveLink(deps, h, input, email, req);
    case "confirm":
      return resolveConfirm(deps, h, input);
  }
}

type ResolveInput = Parameters<typeof resolveGoogleIdentity>[2];

async function resolveSignIn(
  deps: IdentityDeps,
  h: DbHandle,
  input: ResolveInput,
  email: string,
  req: ReqInfo,
): Promise<GoogleOutcome> {
  const { claims } = input;
  const complete = async (userId: string, pendingLink: { sub: string; email: string } | null) => {
    const outcome = await finishFirstFactorTx(
      deps,
      h,
      {
        user: { id: userId },
        method: "google",
        pendingLink,
        delivery: input.delivery,
        presentedDeviceToken: input.presentedDeviceToken,
      },
      req,
    );
    return { ...outcome, returnTo: input.returnTo };
  };

  const linked = await credentialsRepo.findGoogleBySub(h, claims.sub);
  if (linked !== null) {
    const user = await usersRepo.findById(h, linked.userId);
    if (user === null || (await isClosed(h, user))) throw new AccountClosedError();
    await credentialsRepo.touchGoogle(h, linked.id, toDate(deps.clock.now()));
    return complete(user.id, null);
  }

  if (!claims.emailVerified) throw new GoogleEmailUnverifiedError();
  const user = await usersRepo.findByEmail(h, email);
  if (user === null) throw new GoogleAccountUnknownError(email);
  if (await isClosed(h, user)) throw new AccountClosedError();
  if ((await credentialsRepo.findGoogleByUser(h, user.id)) !== null) {
    throw new GoogleOtherAccountLinkedError();
  }
  return complete(user.id, { sub: claims.sub, email });
}

async function resolveSignUp(
  deps: IdentityDeps,
  h: DbHandle,
  input: ResolveInput,
  email: string,
): Promise<GoogleOutcome> {
  if (input.invitationId === null) throw new GoogleSignInFailedError();
  await requireInvitationStillOpen(deps, h, input.invitationId);
  if ((await credentialsRepo.findGoogleBySub(h, input.claims.sub)) !== null) {
    throw new GoogleAccountInUseError();
  }
  const signUpTicket = generateToken("ticket");
  await challengesRepo.insert(h, {
    id: deps.ids.next(),
    kind: "google_signup",
    tokenHash: hashToken(signUpTicket),
    invitationId: input.invitationId,
    data: { kind: "google_signup", claims: input.claims },
    expiresAt: toDate(deps.clock.now().add(SIGNUP_TICKET_TTL)),
  });
  return {
    status: "sign_up",
    signUpTicket,
    googleEmail: email,
    suggestedName: suggestDisplayName(input.claims.name),
    returnTo: input.returnTo,
  };
}

const SUGGESTED_NAME_MAX = 80;

/** Shapes Google's name for set-up's field: NFC, trimmed, whole graphemes within 80 code points; null if empty. */
export function suggestDisplayName(name: string | null): string | null {
  if (name === null) return null;
  const s = name.normalize("NFC").trim();
  let result = s;
  if (Array.from(s).length > SUGGESTED_NAME_MAX) {
    result = "";
    let count = 0;
    for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s)) {
      const size = Array.from(segment).length;
      if (count + size > SUGGESTED_NAME_MAX) break;
      result += segment;
      count += size;
    }
    result = result.trimEnd();
  }
  return result === "" ? null : result;
}

async function resolveLink(
  deps: IdentityDeps,
  h: DbHandle,
  input: ResolveInput,
  email: string,
  req: ReqInfo,
): Promise<GoogleOutcome> {
  const { principal, claims } = input;
  if (principal === null) throw new GoogleSignInFailedError();
  const existing = await credentialsRepo.findGoogleBySub(h, claims.sub);
  if (existing !== null) {
    if (existing.userId === principal.userId) return { status: "linked", returnTo: input.returnTo };
    throw new GoogleAccountInUseError();
  }
  if ((await credentialsRepo.findGoogleByUser(h, principal.userId)) !== null) {
    throw new GoogleOtherAccountLinkedError();
  }
  try {
    await credentialsRepo.insertGoogle(h, {
      id: deps.ids.next(),
      userId: principal.userId,
      googleSub: claims.sub,
      emailAtLink: email,
      linkedAt: toDate(deps.clock.now()),
    });
  } catch (e) {
    if (isGoogleLinkViolation(e)) throw new GoogleAccountInUseError();
    throw e;
  }
  await recordSecurityEvent(deps, h, {
    userId: principal.userId,
    kind: "google_linked",
    sessionId: principal.sessionId,
    clientKind: req.clientKind,
    email: "google_linked",
  });
  return { status: "linked", returnTo: input.returnTo };
}

async function resolveConfirm(
  deps: IdentityDeps,
  h: DbHandle,
  input: ResolveInput,
): Promise<GoogleOutcome> {
  const { principal, claims } = input;
  if (principal === null) throw new GoogleSignInFailedError();
  const linked = await credentialsRepo.findGoogleByUser(h, principal.userId);
  if (linked?.googleSub !== claims.sub) {
    throw new GoogleAccountMismatchError(linked?.emailAtLink);
  }
  const now = deps.clock.now();
  const ageSeconds = now.epochMilliseconds / 1000 - claims.iat;
  if (ageSeconds > GOOGLE_CONFIRM_MAX_AGE.total({ unit: "seconds" })) {
    throw new GoogleSignInFailedError();
  }
  await sessionsRepo.setConfirmed(h, principal.sessionId, toDate(now));
  return {
    status: "confirmed",
    confirmedUntil: now.add(CONFIRM_VALIDITY),
    returnTo: input.returnTo,
  };
}

/** F-87: unlinks Google; the account must keep a password. */
export async function disconnectGoogle(deps: IdentityDeps, principal: Principal): Promise<void> {
  await requireConfirmedTx(deps, deps.database.handle, principal);
  await withTransaction(deps.database, async (tx) => {
    const linked = await credentialsRepo.findGoogleByUser(tx, principal.userId);
    if (linked === null) throw new NotFoundError();
    if ((await credentialsRepo.getPasswordHash(tx, principal.userId)) === null) {
      throw new PasswordRequiredError();
    }
    await credentialsRepo.deleteGoogleByUser(tx, principal.userId);
    await recordSecurityEvent(deps, tx, {
      userId: principal.userId,
      kind: "google_unlinked",
      sessionId: principal.sessionId,
      email: "google_unlinked",
    });
  });
}
