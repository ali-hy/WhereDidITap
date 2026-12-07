// F-80: Google's OpenID Connect client for sign-in: the authorization URL, the code exchange and
// the ID-token checks. It keeps no Google tokens and never logs a response body.
import { systemClock, type Clock } from "@budmon/shared";
import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTPayload,
} from "jose";
import type { Config } from "../platform/config/schema.js";
import type { GoogleClaims } from "./challengesRepo.js";

type GoogleConfig = NonNullable<NonNullable<Config["api"]>["googleSignIn"]>;

export interface GoogleOidc {
  authorizationUrl(p: {
    state: string;
    nonce: string;
    codeChallenge: string;
    prompt: "select_account";
    loginHint?: string;
  }): URL;
  exchangeCode(code: string, codeVerifier: string): Promise<{ idToken: string }>;
  verifyIdToken(
    idToken: string,
    expect: { audience: string; authorizedParties: readonly string[] },
  ): Promise<GoogleClaims & { nonce: string | null }>;
}

export type GoogleErrorReason = "invalid_grant" | "rejected" | "invalid_token" | "unavailable";

/** The message is only the reason; response bodies and tokens are never kept. */
export class GoogleError extends Error {
  constructor(readonly reason: GoogleErrorReason) {
    super(reason);
    this.name = "GoogleError";
  }
}

export interface GoogleEndpoints {
  authorization: URL;
  token: URL;
  jwks: URL;
}

const DEFAULT_ENDPOINTS: GoogleEndpoints = {
  authorization: new URL("https://accounts.google.com/o/oauth2/v2/auth"),
  token: new URL("https://oauth2.googleapis.com/token"),
  jwks: new URL("https://www.googleapis.com/oauth2/v3/certs"),
};

const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const TOKEN_TIMEOUT_MS = 10_000;
const CLOCK_TOLERANCE_SECONDS = 60;

const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export function createGoogleOidc(
  cfg: GoogleConfig,
  deps: {
    fetch?: typeof fetch;
    jwks?: JWTVerifyGetKey;
    clock?: Clock;
    endpoints?: GoogleEndpoints;
  } = {},
): GoogleOidc {
  const endpoints = deps.endpoints ?? DEFAULT_ENDPOINTS;
  const clock = deps.clock ?? systemClock;
  const redirectUri = `${cfg.callbackOrigin.origin}/api/v1/auth/google/callback`;
  const source: JWTVerifyGetKey =
    deps.jwks ??
    createRemoteJWKSet(endpoints.jwks, { timeoutDuration: 10_000, cooldownDuration: 30_000 });
  return {
    authorizationUrl(p) {
      const url = new URL(endpoints.authorization.href);
      url.searchParams.set("client_id", cfg.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", "openid email profile");
      url.searchParams.set("state", p.state);
      url.searchParams.set("nonce", p.nonce);
      url.searchParams.set("code_challenge", p.codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("prompt", p.prompt);
      if (p.loginHint !== undefined) url.searchParams.set("login_hint", p.loginHint);
      return url;
    },

    async exchangeCode(code, codeVerifier) {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret.reveal(),
        redirect_uri: redirectUri,
      });
      let response: Response;
      try {
        response = await (deps.fetch ?? globalThis.fetch)(endpoints.token.href, {
          method: "POST",
          body,
          signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
          redirect: "manual",
        });
      } catch {
        throw new GoogleError("unavailable");
      }
      if (response.status >= 500) {
        await response.body?.cancel();
        throw new GoogleError("unavailable");
      }
      let json: unknown = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      const record =
        typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
      if (response.status === 200) {
        if (!nonEmptyString(record["id_token"])) throw new GoogleError("rejected");
        return { idToken: record["id_token"] };
      }
      if (response.status === 400 && record["error"] === "invalid_grant") {
        throw new GoogleError("invalid_grant");
      }
      throw new GoogleError("rejected");
    },

    async verifyIdToken(idToken, expect) {
      let payload: JWTPayload;
      // An error from the key source itself (unreachable, timeout, bad key set) is "unavailable";
      // a missing or ambiguous key is a bad token.
      const keySource = { failed: false };
      const jwks: JWTVerifyGetKey = async (header, token) => {
        try {
          return await source(header, token);
        } catch (e) {
          if (
            !(e instanceof joseErrors.JWKSNoMatchingKey) &&
            !(e instanceof joseErrors.JWKSMultipleMatchingKeys)
          ) {
            keySource.failed = true;
          }
          throw e;
        }
      };
      try {
        ({ payload } = await jwtVerify(idToken, jwks, {
          issuer: ISSUERS,
          audience: expect.audience,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
          currentDate: new Date(clock.now().epochMilliseconds),
          requiredClaims: ["exp", "iat"],
        }));
      } catch {
        throw new GoogleError(keySource.failed ? "unavailable" : "invalid_token");
      }
      const { sub, email, azp, iat } = payload;
      if (
        !nonEmptyString(azp) ||
        !expect.authorizedParties.includes(azp) ||
        !nonEmptyString(sub) ||
        !nonEmptyString(email) ||
        typeof iat !== "number"
      ) {
        throw new GoogleError("invalid_token");
      }
      return {
        sub,
        email,
        emailVerified: payload["email_verified"] === true,
        name: nonEmptyString(payload["name"]) ? payload["name"] : null,
        iat,
        nonce: nonEmptyString(payload["nonce"]) ? payload["nonce"] : null,
      };
    },
  };
}
