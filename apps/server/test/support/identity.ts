// Identity's test helpers (identity LLD §10.1), owned by the test-architect.
//
// - buildIdentityApi(opts): an API container on a fresh test database with a memory email sender
//   and a 5-entry common-password set (and an optional config fixture), plus its server.
// - buildIdentityWorker(opts): a general worker container (same sender) on a test database, and
//   runJob(name, payload, attempt), which calls identityHandlers(c)'s handler directly.
// - setCookies(res): every set-cookie value of an inject response; cookieJar(res) and
//   cookieHeader(jar) turn them into a request's cookie header.
// - tokenFromEmail(sender, kind): the `#t=` token of the last email whose subject matches.
// - fakeGoogle(opts) (S-6): an in-process Google for F-80: RS256 ID tokens, a token-endpoint
//   fetch and a local JWKS.
import {
  generateKeyPairSync,
  randomUUID,
  sign,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import { fixedClock, Temporal, type Clock, type MutableClock } from "@budmon/shared";
import type { FastifyInstance } from "fastify";
import { errors as joseErrors } from "jose";
import type { WorkerContainer } from "../../src/platform/container.js";
import { createApiServer } from "../../src/platform/http/server.js";
import { createMemoryObjectStore } from "../../src/platform/storage/memoryObjectStore.js";
import { createMemoryEmailSender, type MemoryEmailSender } from "../../src/identity/emailSender.js";
import { identityHandlers } from "../../src/identity/identityJobs.js";
import type { IdentityOverrides } from "../../src/identity/identityModule.js";
import { buildApiContainer, observed, type InjectedResponse, type Observed } from "./api.js";
import type { Fixture } from "./configEnv.js";
import type { ApiContainerOverrides } from "../../src/platform/container.js";
import type { ApiContainer } from "../../src/platform/container.js";
import type { JobContext } from "./jobs.js";
import { recordingLogger, type LoggedLine } from "./platform.js";
import { createTestDatabase, type TestDatabase } from "./testDatabase.js";
import { testWorkerConfig } from "./worker.js";
import { createWorkerContainer } from "../../src/platform/container.js";

/** §10.1: the small common-password set tests use unless they need the real list. */
export const TEST_COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  "password1234",
  "123456789012",
  "qwertyuiopas",
  "letmeinletmein",
  "budmonbudmon",
]);

/** A fixed start instant for clock-controlled tests. */
export const T0 = "2026-11-02T10:00:00.000Z";

export interface IdentityApi {
  app: FastifyInstance;
  container: ApiContainer;
  sender: MemoryEmailSender;
  clock: MutableClock;
  testDb: TestDatabase;
  obs: Observed;
  close(): Promise<void>;
}

export async function buildIdentityApi(
  opts: {
    identityOverrides?: IdentityOverrides;
    env?: Record<string, string | undefined>;
    clock?: MutableClock;
    /** Other container overrides (for example `registry: templateJobRegistry()`). */
    overrides?: ApiContainerOverrides;
    /** The configuration fixture (default devApi), for tests that need known key rings. */
    fixture?: () => Fixture;
  } = {},
): Promise<IdentityApi> {
  const clock = opts.clock ?? fixedClock(T0);
  const sender = createMemoryEmailSender();
  const obs = observed();
  const built = await buildApiContainer(
    {
      ...obs.overrides,
      clock,
      objectStore: createMemoryObjectStore(clock),
      ...opts.overrides,
      identityOverrides: {
        sender,
        commonPasswords: TEST_COMMON_PASSWORDS,
        ...opts.identityOverrides,
      },
    },
    opts.env ?? {},
    opts.fixture,
  );
  const app = await createApiServer(built.container);
  return {
    app,
    container: built.container,
    sender,
    clock,
    testDb: built.testDb,
    obs,
    close: async () => {
      await app.close();
      await built.close();
    },
  };
}

export interface IdentityWorker {
  container: WorkerContainer;
  sender: MemoryEmailSender;
  clock: MutableClock;
  testDb: TestDatabase;
  obs: Observed;
  /** What handlers logged on their JobContext's logger (A-6: F-32 logs there). */
  jobLog: LoggedLine[];
  /** Calls identityHandlers(c)'s handler for `name` with a JobContext (`attempt` as given). */
  runJob(name: string, payload: unknown, attempt?: number): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * A general worker container on `testDb` (a fresh copy when absent), with a memory sender, a
 * memory object store, an observed logger and the given identity overrides.
 */
export async function buildIdentityWorker(
  opts: {
    testDb?: TestDatabase;
    identityOverrides?: IdentityOverrides;
    clock?: MutableClock;
    sender?: MemoryEmailSender;
  } = {},
): Promise<IdentityWorker> {
  const testDb = opts.testDb ?? (await createTestDatabase("budmon_app"));
  const ownsDb = opts.testDb === undefined;
  const clock = opts.clock ?? fixedClock(T0);
  const sender = opts.sender ?? createMemoryEmailSender();
  const obs = observed();
  const container = createWorkerContainer(
    testWorkerConfig(testDb.endpoint, testDb.name, "general", { APP_ENV: "test" }),
    {
      ...obs.overrides,
      clock,
      objectStore: createMemoryObjectStore(clock),
      identityOverrides: {
        sender,
        commonPasswords: TEST_COMMON_PASSWORDS,
        ...opts.identityOverrides,
      },
    },
  );
  const handlers = new Map(identityHandlers(container));
  const jobLog: LoggedLine[] = [];
  return {
    jobLog,
    container,
    sender,
    clock,
    testDb,
    obs,
    runJob: (name, payload, attempt = 1) => {
      const handler = handlers.get(name);
      if (handler === undefined) {
        return Promise.reject(new Error(`no identity handler for ${name}`));
      }
      const ctx: JobContext = {
        jobId: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a10",
        attempt,
        createdOn: Temporal.Instant.from(T0),
        logger: recordingLogger(jobLog),
        signal: new AbortController().signal,
      };
      return handler(payload, ctx);
    },
    close: async () => {
      await container.close();
      if (ownsDb) await testDb.drop();
    },
  };
}

/** Every set-cookie value of a response, in order. */
export function setCookies(res: InjectedResponse): string[] {
  const value = res.headers["set-cookie"];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [String(value)];
}

/** The cookies a response sets, by name; cleared ones (`Max-Age=0`) are left out. */
export function cookieJar(res: InjectedResponse): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const value of setCookies(res)) {
    if (/;\s*Max-Age=0(;|$)/i.test(value)) continue;
    const pair = value.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return jar;
}

/** A `cookie` request header from name → value pairs. */
export function cookieHeader(jar: Readonly<Record<string, string>>): string {
  return Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

/** The `#t=` token in the last sent email whose subject matches `subject`. */
export function tokenFromEmail(sender: MemoryEmailSender, subject: RegExp): string {
  const email = [...sender.sent].reverse().find((m) => subject.test(m.subject));
  if (email === undefined) throw new Error("no matching email");
  const match = /#t=(bm[a-z]_[A-Za-z0-9_-]{43})/.exec(email.text);
  if (match?.[1] === undefined) throw new Error("no token in the email");
  return match[1];
}

// ---- §10.1: the in-process fake Google (S-6) ----

/** What an ID token says; raw JWT fields (`aud`, `iat`, …) default from the fake. */
export interface FakeIdToken {
  sub?: string;
  email?: string;
  /** `email_verified` as sent (a string tests the strict `=== true` rule). */
  emailVerified?: unknown;
  name?: string | null;
  nonce?: string | null;
  aud?: string;
  azp?: string;
  iss?: string;
  /** Seconds since the epoch; default the clock's now. */
  iat?: number;
  /** Seconds since the epoch; default iat + 1 hour. */
  exp?: number;
  /** Claims to leave out of the token. */
  omit?: readonly string[];
}

export interface FakeGoogle {
  /** The authorization, token and JWKS URLs (none is ever reached over the network). */
  readonly endpoints: { authorization: URL; token: URL; jwks: URL };
  /** The token endpoint: exchanges a code from `codeFor`; any other code → 400 invalid_grant. */
  readonly fetch: typeof fetch;
  /** The key ID in every token's header. */
  readonly kid: string;
  /**
   * A local key set for `createGoogleOidc`'s `jwks`: the run's key, by `kid`. Another `kid` →
   * jose's `JWKSNoMatchingKey`, as a real key set; while `failJwks` holds an error, that error.
   */
  readonly jwks: (header: { kid?: string }) => Promise<KeyObject>;
  /** Makes `jwks` throw `error` (a key-source failure, F-80) until called with null. */
  failJwks(error: Error | null): void;
  /** Every token request: its URL, init and form body. */
  readonly tokenRequests: { url: string; init: RequestInit | undefined; form: URLSearchParams }[];
  publicJwks(): { keys: JsonWebKey[] };
  /** An RS256 JWT with exactly `payload` as its claims. */
  signJwt(payload: Record<string, unknown>): string;
  /** An ID token for `t`, with Google's claim names and the fake's defaults. */
  idToken(t: FakeIdToken): string;
  /** A one-time code the token endpoint exchanges for `idToken(t)`. */
  codeFor(t: FakeIdToken): string;
  /** The token endpoint's next answer, instead of the code lookup. */
  answerNextToken(answer: () => Promise<Response>): void;
  /** Clears the recorded token requests, queued answers, issued codes and any JWKS failure. */
  reset(): void;
}

let fakeCodes = 0;

/**
 * §10.1's fakeGoogle(): an in-process RS256 key pair, `signIdToken`, a token-endpoint fetch and a
 * local JWKS. Tests wire it as `createGoogleOidc(cfg, { fetch, jwks, clock, endpoints })`.
 */
export function fakeGoogle(opts: { clock: Clock; clientId: string; kid?: string }): FakeGoogle {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = opts.kid ?? `fake-${randomUUID()}`;
  const codes = new Map<string, FakeIdToken>();
  const queued: (() => Promise<Response>)[] = [];
  const tokenRequests: FakeGoogle["tokenRequests"] = [];
  let jwksFailure: Error | null = null;
  const part = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

  const signJwt = (payload: Record<string, unknown>): string => {
    const input = `${part({ alg: "RS256", kid, typ: "JWT" })}.${part(payload)}`;
    return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
  };

  const idToken = (t: FakeIdToken): string => {
    const iat = t.iat ?? Math.floor(opts.clock.now().epochMilliseconds / 1000);
    const claims: Record<string, unknown> = {
      iss: t.iss ?? "https://accounts.google.com",
      aud: t.aud ?? opts.clientId,
      azp: t.azp ?? opts.clientId,
      sub: t.sub ?? "google-sub-1",
      email: t.email ?? "someone@example.invalid",
      email_verified: "emailVerified" in t ? t.emailVerified : true,
      name: t.name === undefined ? "Google Person" : t.name,
      iat,
      exp: t.exp ?? iat + 3600,
      ...(t.nonce === null ? {} : { nonce: t.nonce ?? "nonce-unset" }),
    };
    const dropped = new Set<string>(t.omit ?? []);
    if (claims["name"] === null) dropped.add("name");
    return signJwt(Object.fromEntries(Object.entries(claims).filter(([k]) => !dropped.has(k))));
  };

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body;
    const form = new URLSearchParams(
      raw instanceof URLSearchParams ? raw.toString() : typeof raw === "string" ? raw : "",
    );
    tokenRequests.push({ url, init, form });
    const next = queued.shift();
    if (next !== undefined) return next();
    const claims = codes.get(form.get("code") ?? "");
    if (claims === undefined) return Response.json({ error: "invalid_grant" }, { status: 400 });
    codes.delete(form.get("code") ?? "");
    return Response.json({
      access_token: "ya29.fake-access",
      expires_in: 3599,
      id_token: idToken(claims),
      scope: "openid email profile",
      token_type: "Bearer",
    });
  };

  return {
    endpoints: {
      authorization: new URL("https://accounts.fake-google.test/o/oauth2/v2/auth"),
      token: new URL("https://oauth2.fake-google.test/token"),
      jwks: new URL("https://www.fake-google.test/oauth2/v3/certs"),
    },
    fetch: fakeFetch,
    kid,
    jwks: (header) =>
      jwksFailure !== null
        ? Promise.reject(jwksFailure)
        : header.kid === kid
          ? Promise.resolve(publicKey)
          : Promise.reject(new joseErrors.JWKSNoMatchingKey()),
    failJwks: (error) => {
      jwksFailure = error;
    },
    reset: () => {
      tokenRequests.length = 0;
      queued.length = 0;
      codes.clear();
      jwksFailure = null;
    },
    tokenRequests,
    publicJwks: () => ({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
    }),
    signJwt,
    idToken,
    codeFor: (t) => {
      fakeCodes += 1;
      const code = `4/fake-code-${String(fakeCodes)}-${randomUUID()}`;
      codes.set(code, t);
      return code;
    },
    answerNextToken: (answer) => {
      queued.push(answer);
    },
  };
}
