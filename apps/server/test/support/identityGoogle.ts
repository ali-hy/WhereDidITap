// Google Sign-In helpers for identity's S-6 server tests (identity LLD §4.7, §5.2, §5.3, §10.1),
// owned by the test-architect.
//
// - googleFixture(opts): devApi plus the GOOGLE_SIGNIN_* variables (web client, app origin
//   https://x.ts.net, callback origin http://localhost:8080, Android client IDs unless off).
// - buildGoogleApi(opts): buildIdentityApi with that configuration and §10.1's fakeGoogle wired
//   as identityOverrides.google = createGoogleOidc(cfg, { fetch, jwks, clock, endpoints }).
// - webSession(h, userId, opts): a web (cookie) session for me.google* calls.
// - googleStart / googleCallback / googleComplete: the three web steps over HTTP; flowOf(res)
//   reads the started flow (URL, state, nonce, challenge, binding cookie).
// - runWebFlow(g, opts): start → fake Google code → callback → complete, asserting the first two.
// - googleNonce / googleAndroid / runAndroidFlow: the Android path (F-84, F-85).
// - holdNextToken(g, claims) (A-125): holds the fake's next token response open until released.
// - onOtherConnection / answeredWithoutLockWait (A-125): see F-82 from outside the API's pool.
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Temporal } from "@budmon/shared";
import { fixedClock } from "@budmon/shared";
import { expect } from "vitest";
import type { ApiContainerOverrides } from "../../src/platform/container.js";
import type { DbHandle } from "../../src/platform/db/types.js";
import type { GoogleOidc } from "../../src/identity/googleOidc.js";
import { sessionFactory, type FactorySession } from "../factories/identity.js";
import { testApiConfig, type InjectedResponse } from "./api.js";
import { devApi, withFile, type Fixture } from "./configEnv.js";
import {
  buildIdentityApi,
  cookieHeader,
  fakeGoogle,
  setCookies,
  T0,
  type FakeGoogle,
  type FakeIdToken,
  type IdentityApi,
} from "./identity.js";
import { call, nextIp, TAILNET } from "./identityHttp.js";

export const WEB_CLIENT_ID = "web-signin.apps.googleusercontent.com";
export const ANDROID_CLIENT_ID = "android-signin.apps.googleusercontent.com";
/** The app origin (the tailnet name `call` sends as Host). */
export const APP_ORIGIN = `https://${TAILNET}`;
export const CALLBACK_ORIGIN = "http://localhost:8080";
export const REDIRECT_URI = `${CALLBACK_ORIGIN}/api/v1/auth/google/callback`;

/** Cookie names on the tailnet host (F-4: `__Secure-` everywhere but localhost). */
export const BINDING_COOKIE = "__Secure-budmon_gb";
export const ACCESS_COOKIE = "__Secure-budmon_at";
export const REFRESH_COOKIE = "__Secure-budmon_rt";
export const CHALLENGE_COOKIE = "__Secure-budmon_2fa";

/** A token of the kind's prefix (F-2). */
export const TOKEN = (prefix: string): RegExp => new RegExp(`^${prefix}_[A-Za-z0-9_-]{43}$`);

/** devApi with Google sign-in configured; `android: false` leaves the Android client IDs out. */
export function googleFixture(opts: { android?: boolean } = {}): () => Fixture {
  return () => {
    const f = devApi();
    Object.assign(f.env, {
      GOOGLE_SIGNIN_CLIENT_ID: WEB_CLIENT_ID,
      GOOGLE_SIGNIN_CALLBACK_ORIGIN: CALLBACK_ORIGIN,
      GOOGLE_SIGNIN_APP_ORIGINS: APP_ORIGIN,
      ...(opts.android === false ? {} : { GOOGLE_SIGNIN_ANDROID_CLIENT_IDS: ANDROID_CLIENT_ID }),
    });
    withFile(f, "GOOGLE_SIGNIN_CLIENT_SECRET_FILE", "google-signin-test-secret");
    return f;
  };
}

export interface GoogleApi extends IdentityApi {
  fake: FakeGoogle;
  google: GoogleOidc;
}

/** An identity API with Google configured and the fake wired in (§10.1). */
export async function buildGoogleApi(
  opts: { android?: boolean; overrides?: ApiContainerOverrides } = {},
): Promise<GoogleApi> {
  const clock = fixedClock(T0);
  const fixture = googleFixture({ android: opts.android ?? true });
  const cfg = testApiConfig({}, fixture).api?.googleSignIn;
  if (cfg === undefined) throw new Error("googleFixture: Google sign-in isn't configured");
  const fake = fakeGoogle({ clock, clientId: WEB_CLIENT_ID });
  // Loaded here, so files that only use the other helpers load without F-80.
  const { createGoogleOidc } = await import("../../src/identity/googleOidc.js");
  const google = createGoogleOidc(cfg, {
    fetch: fake.fetch,
    jwks: fake.jwks,
    clock,
    endpoints: fake.endpoints,
  });
  const api = await buildIdentityApi({
    clock,
    fixture,
    identityOverrides: { google },
    ...(opts.overrides === undefined ? {} : { overrides: opts.overrides }),
  });
  return { ...api, fake, google };
}

/** A web (cookie-delivery) session for `userId`, confirmed at `confirmedAt` (default now). */
export async function webSession(
  h: DbHandle,
  userId: string,
  opts: {
    now: Temporal.Instant;
    confirmedAt?: Temporal.Instant;
    authMethod?: "password" | "google";
  },
): Promise<FactorySession> {
  return sessionFactory(h, {
    userId,
    now: opts.now,
    delivery: "cookie",
    clientKind: "web",
    ...(opts.confirmedAt === undefined ? {} : { confirmedAt: opts.confirmedAt }),
    ...(opts.authMethod === undefined ? {} : { authMethod: opts.authMethod }),
  });
}

export interface StartBody {
  intent: "sign_in" | "sign_up" | "link" | "confirm";
  invitationToken?: string;
  returnTo?: string;
}

/**
 * auth.googleStart (public) or, with `session`, me.googleStart, from the web client with
 * `Origin: origin` (default APP_ORIGIN; null sends none).
 */
export function googleStart(
  g: IdentityApi,
  body: StartBody,
  opts: { session?: FactorySession; origin?: string | null; ip?: string } = {},
): Promise<InjectedResponse> {
  const headers: Record<string, string> = {};
  if (opts.origin !== null) headers["origin"] = opts.origin ?? APP_ORIGIN;
  if (opts.session !== undefined) {
    headers["cookie"] = cookieHeader({ [ACCESS_COOKIE]: opts.session.accessToken });
  }
  return call(
    g.app,
    "POST",
    opts.session === undefined ? "/auth/google/start" : "/me/google/start",
    { returnTo: "/", ...body },
    { client: "web/1", headers, ...(opts.ip === undefined ? {} : { ip: opts.ip }) },
  );
}

export interface StartedFlow {
  url: URL;
  state: string;
  nonce: string;
  codeChallenge: string;
  /** The binding cookie's value. */
  binding: string;
  /** The binding cookie as set. */
  bindingSetCookie: string;
}

/** The started flow a 200 googleStart answer describes. */
export function flowOf(res: InjectedResponse): StartedFlow {
  expect(res.status, res.body).toBe(200);
  const url = new URL((res.json() as { authorizationUrl: string }).authorizationUrl);
  const bindingSetCookie = setCookies(res).find((c) => c.startsWith(`${BINDING_COOKIE}=`));
  if (bindingSetCookie === undefined) throw new Error("no binding cookie");
  const binding = (bindingSetCookie.split(";")[0] ?? "").slice(BINDING_COOKIE.length + 1);
  return {
    url,
    state: url.searchParams.get("state") ?? "",
    nonce: url.searchParams.get("nonce") ?? "",
    codeChallenge: url.searchParams.get("code_challenge") ?? "",
    binding,
    bindingSetCookie,
  };
}

/** GET /api/v1/auth/google/callback with `query`, as the browser sends it (no client header). */
export async function googleCallback(
  g: IdentityApi,
  query: Record<string, string>,
  ip: string = nextIp(),
): Promise<InjectedResponse> {
  const qs = new URLSearchParams(query).toString();
  const res = await g.app.inject({
    method: "GET",
    url: `/api/v1/auth/google/callback${qs === "" ? "" : `?${qs}`}`,
    headers: { host: "localhost:8080" },
    remoteAddress: ip,
  });
  return {
    status: res.statusCode,
    headers: res.headers,
    body: res.body,
    json: () => JSON.parse(res.body) as unknown,
  };
}

/** The hand-off a callback's `Location: O/auth/google#h=…` carries. */
export function handoffOf(res: InjectedResponse): string {
  expect(res.status).toBe(303);
  const location = String(res.headers["location"]);
  const prefix = `${APP_ORIGIN}/auth/google#h=`;
  expect(location.startsWith(prefix), location).toBe(true);
  return location.slice(prefix.length);
}

/**
 * auth.googleComplete (or me.googleComplete with `path: "me"`, the default with a session) with
 * the binding cookie `binding` (none when null) and the session's access cookie.
 */
export function googleComplete(
  g: IdentityApi,
  handoff: string,
  opts: {
    binding: string | null;
    session?: FactorySession;
    path?: "auth" | "me";
    cookies?: Record<string, string>;
  },
): Promise<InjectedResponse> {
  const jar: Record<string, string> = { ...opts.cookies };
  if (opts.binding !== null) jar[BINDING_COOKIE] = opts.binding;
  if (opts.session !== undefined) jar[ACCESS_COOKIE] = opts.session.accessToken;
  const path = opts.path ?? (opts.session === undefined ? "auth" : "me");
  return call(
    g.app,
    "POST",
    `/${path}/google/complete`,
    { handoff, tokenDelivery: "cookie" },
    {
      client: "web/1",
      ...(Object.keys(jar).length === 0 ? {} : { headers: { cookie: cookieHeader(jar) } }),
    },
  );
}

export interface WebFlow {
  flow: StartedFlow;
  callback: InjectedResponse;
  handoff: string;
  complete: InjectedResponse;
}

/** Start → a fake Google code for `claims` (with the flow's nonce) → callback → complete. */
export async function runWebFlow(
  g: GoogleApi,
  opts: {
    intent: StartBody["intent"];
    claims: FakeIdToken;
    invitationToken?: string;
    returnTo?: string;
    session?: FactorySession;
    /** Complete through this procedure group instead of the session's default. */
    completePath?: "auth" | "me";
  },
): Promise<WebFlow> {
  const flow = flowOf(
    await googleStart(
      g,
      {
        intent: opts.intent,
        ...(opts.invitationToken === undefined ? {} : { invitationToken: opts.invitationToken }),
        ...(opts.returnTo === undefined ? {} : { returnTo: opts.returnTo }),
      },
      opts.session === undefined ? {} : { session: opts.session },
    ),
  );
  const code = g.fake.codeFor({ ...opts.claims, nonce: flow.nonce });
  const callback = await googleCallback(g, { code, state: flow.state });
  const handoff = handoffOf(callback);
  const complete = await googleComplete(g, handoff, {
    binding: flow.binding,
    ...(opts.session === undefined ? {} : { session: opts.session }),
    ...(opts.completePath === undefined ? {} : { path: opts.completePath }),
  });
  return { flow, callback, handoff, complete };
}

const bearerOf = (s: FactorySession) => ({ authorization: `Bearer ${s.accessToken}` });

/** auth.googleNonce, or me.googleNonce with a (bearer) session, from the Android client. */
export function googleNonce(
  g: IdentityApi,
  intent: StartBody["intent"],
  opts: { session?: FactorySession } = {},
): Promise<InjectedResponse> {
  return call(
    g.app,
    "POST",
    opts.session === undefined ? "/auth/google/nonce" : "/me/google/nonce",
    { intent },
    opts.session === undefined ? {} : { headers: bearerOf(opts.session) },
  );
}

/** auth.googleAndroid (body delivery), or me.googleAndroid with a (bearer) session. */
export function googleAndroid(
  g: IdentityApi,
  body: { idToken: string; invitationToken?: string; deviceModel?: string },
  opts: { session?: FactorySession } = {},
): Promise<InjectedResponse> {
  return call(
    g.app,
    "POST",
    opts.session === undefined ? "/auth/google/android" : "/me/google/android",
    opts.session === undefined ? { ...body, tokenDelivery: "body" } : { idToken: body.idToken },
    opts.session === undefined ? {} : { headers: bearerOf(opts.session) },
  );
}

/** An ID token as Credential Manager returns it: aud = the web client, azp = the Android one. */
export function androidIdToken(g: GoogleApi, claims: FakeIdToken & { nonce: string }): string {
  return g.fake.idToken({ azp: ANDROID_CLIENT_ID, aud: WEB_CLIENT_ID, ...claims });
}

/** Nonce → an Android ID token with it → googleAndroid. */
export async function runAndroidFlow(
  g: GoogleApi,
  opts: {
    intent: StartBody["intent"];
    claims: FakeIdToken;
    invitationToken?: string;
    session?: FactorySession;
  },
): Promise<{ nonce: string; idToken: string; res: InjectedResponse }> {
  const nonceRes = await googleNonce(
    g,
    opts.intent,
    opts.session === undefined ? {} : { session: opts.session },
  );
  expect(nonceRes.status, nonceRes.body).toBe(200);
  const { nonce } = nonceRes.json() as { nonce: string };
  const idToken = androidIdToken(g, { ...opts.claims, nonce });
  const res = await googleAndroid(
    g,
    {
      idToken,
      ...(opts.invitationToken === undefined ? {} : { invitationToken: opts.invitationToken }),
    },
    opts.session === undefined ? {} : { session: opts.session },
  );
  return { nonce, idToken, res };
}

export interface HeldToken {
  /** Resolves when the token request reaches the fake (the callback is mid-exchange). */
  readonly reached: Promise<void>;
  /** Lets the held response through: a successful exchange for the claims given. */
  release(): void;
}

/**
 * A-125 (TP-6.42): the fake's next token response, held open until `release()`; it then answers
 * with an ID token for `claims` (the code is ignored). The token request is recorded as usual.
 */
export function holdNextToken(g: GoogleApi, claims: FakeIdToken): HeldToken {
  let reach = (): void => undefined;
  let release = (): void => undefined;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  g.fake.answerNextToken(async () => {
    reach();
    await gate;
    return Response.json({
      access_token: "ya29.fake-access",
      expires_in: 3599,
      id_token: g.fake.idToken(claims),
      scope: "openid email profile",
      token_type: "Bearer",
    });
  });
  return {
    reached,
    release: () => {
      release();
    },
  };
}

/**
 * Waits until `held` is reached; fails if `pending` (the callback) answers first, as it then
 * never made the token request.
 */
export async function untilReached(held: HeldToken, pending: Promise<unknown>): Promise<void> {
  await Promise.race([
    held.reached,
    pending.then(() => {
      throw new Error("the callback answered without reaching the token request");
    }),
  ]);
}

/**
 * Runs `fn` in a transaction on a connection of the test database's own pool (not the API's),
 * then commits; rolls back if `fn` throws.
 */
export async function onOtherConnection<T>(
  g: IdentityApi,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await g.testDb.database.pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * `pending`'s answer. Fails as soon as a backend of the test database waits on a row lock while
 * `pending` is unsettled (it would wait for a held callback), or after 10 s.
 */
export async function answeredWithoutLockWait<T>(
  g: IdentityApi,
  pending: Promise<T>,
  what: string,
): Promise<T> {
  let settled = false;
  const isSettled = (): boolean => settled;
  const done = pending.finally(() => {
    settled = true;
  });
  const quiet = done.then(
    () => undefined,
    () => undefined,
  );
  for (let i = 0; i < 400 && !isSettled(); i += 1) {
    const { rows } = await g.testDb.database.handle.executeSql(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND wait_event IN ('transactionid', 'tuple')`,
    );
    if (!isSettled() && Number(rows[0]?.["n"]) > 0) throw new Error(`${what} waits on a row lock`);
    await Promise.race([quiet, new Promise((resolve) => setTimeout(resolve, 25))]);
  }
  if (!isSettled()) throw new Error(`${what} is still pending after 10 s`);
  return done;
}

/** base64url(sha256(s)): PKCE's S256 transform. */
export const s256 = (s: string): string => createHash("sha256").update(s).digest("base64url");

/** sha256(s) as stored in auth_challenges' hash columns. */
export const sha256Bytes = (s: string): Buffer => createHash("sha256").update(s).digest();

/** The auth_challenges rows of `kind`, oldest first. */
export async function challengeRows(
  h: DbHandle,
  kind: "google_web" | "google_nonce" | "google_signup" | "two_step",
): Promise<Record<string, unknown>[]> {
  return (
    await h.executeSql("SELECT * FROM auth_challenges WHERE kind = $1 ORDER BY created_at, id", [
      kind,
    ])
  ).rows;
}

/** The user's google_identities row, or undefined. */
export async function googleIdentityOf(
  h: DbHandle,
  userId: string,
): Promise<Record<string, unknown> | undefined> {
  return (
    await h.executeSql(
      "SELECT user_id, google_sub, email_at_link, linked_at, last_used_at FROM google_identities WHERE user_id = $1",
      [userId],
    )
  ).rows[0];
}

/** The count of google_identities rows. */
export async function googleIdentityCount(h: DbHandle): Promise<number> {
  return Number(
    (await h.executeSql("SELECT count(*)::int AS n FROM google_identities")).rows[0]?.["n"],
  );
}

/** The user's sessions (auth method, delivery, client kind, revoked), oldest first. */
export async function sessionsOf(h: DbHandle, userId: string): Promise<Record<string, unknown>[]> {
  return (
    await h.executeSql(
      "SELECT id, auth_method, delivery, client_kind, revoked_at, confirmed_at FROM sessions WHERE user_id = $1 ORDER BY created_at, id",
      [userId],
    )
  ).rows;
}

/** The P-§5.1 envelope of an identity error, with §6's fixed message. */
export const envelope = (code: string, status: number, message: string, data?: unknown) => ({
  defined: true,
  code,
  status,
  message,
  ...(data === undefined ? {} : { data }),
});

export const GOOGLE_SIGNIN_FAILED = envelope("GOOGLE_SIGNIN_FAILED", 400, "Google sign-in failed");
export const GOOGLE_UNAVAILABLE = envelope("GOOGLE_UNAVAILABLE", 503, "Google unavailable");
export const GOOGLE_EMAIL_UNVERIFIED = envelope(
  "GOOGLE_EMAIL_UNVERIFIED",
  400,
  "Google email not verified",
);
export const GOOGLE_ACCOUNT_IN_USE = envelope(
  "GOOGLE_ACCOUNT_IN_USE",
  409,
  "Google account already linked",
);
export const GOOGLE_OTHER_ACCOUNT_LINKED = envelope(
  "GOOGLE_OTHER_ACCOUNT_LINKED",
  409,
  "A different Google account is linked",
);
export const GOOGLE_ACCOUNT_NOT_ALLOWED = envelope(
  "GOOGLE_ACCOUNT_NOT_ALLOWED",
  403,
  "Google account not allowed",
);
export const ACCOUNT_CLOSED = envelope("ACCOUNT_CLOSED", 403, "Account closed");
export const SIGNUP_TICKET_INVALID = envelope(
  "SIGNUP_TICKET_INVALID",
  400,
  "Sign-up ticket invalid",
);
export const googleAccountUnknown = (email: string) =>
  envelope("GOOGLE_ACCOUNT_UNKNOWN", 404, "No account for this Google account", { email });
export const googleAccountMismatch = (email?: string) =>
  envelope(
    "GOOGLE_ACCOUNT_MISMATCH",
    400,
    "Wrong Google account",
    email === undefined ? undefined : { email },
  );
export const confirmationRequired = (factor: "two_step" | "password" | "google") =>
  envelope("CONFIRMATION_REQUIRED", 403, "Confirmation required", { factor });

/** The binding cookie, cleared (F-4 clearCookie on the tailnet host). */
export const BINDING_CLEARED = `${BINDING_COOKIE}=; Path=/api/v1; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
