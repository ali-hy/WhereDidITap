// F-80 GoogleOidc (identity LLD §4.7, §7.1): the authorization URL, the code exchange and the ID
// token checks, against §10.1's in-process fake Google (local JWKS, fake token fetch) and a local
// JWKS endpoint for the default remote key set. TP-6.1, plus extra cases TP-6.1x.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { fixedClock, Temporal } from "@budmon/shared";
import { describe, expect, it } from "vitest";
import { createPkcePair } from "../../../src/platform/crypto/oauth.js";
import { Secret } from "../../../src/platform/observability/redaction.js";
import { createGoogleOidc, GoogleError } from "../../../src/identity/googleOidc.js";
import { fakeGoogle, T0 } from "../../support/identity.js";

const CLIENT_ID = "web-signin.apps.googleusercontent.com";
const OTHER_CLIENT = "other-client.apps.googleusercontent.com";
const NOW_S = Math.floor(Temporal.Instant.from(T0).epochMilliseconds / 1000);

const cfg = {
  clientId: CLIENT_ID,
  clientSecret: Secret.of("the-client-secret"),
  androidClientIds: [],
  callbackOrigin: new URL("http://localhost:8080"),
  appOrigins: [new URL("https://x.ts.net")],
};

function setup() {
  const clock = fixedClock(T0);
  const fake = fakeGoogle({ clock, clientId: CLIENT_ID });
  const oidc = createGoogleOidc(cfg, {
    fetch: fake.fetch,
    jwks: fake.jwks,
    clock,
    endpoints: fake.endpoints,
  });
  return { clock, fake, oidc };
}

const EXPECT = { audience: CLIENT_ID, authorizedParties: [CLIENT_ID] } as const;

/** The GoogleError a promise rejects with. */
async function googleErrorOf(p: Promise<unknown>): Promise<GoogleError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(GoogleError);
  return error as GoogleError;
}

describe("TP-6.1: authorizationUrl", () => {
  it("TP-6.1: the URL is the authorization endpoint with exactly F-80's parameters, login_hint included when given", () => {
    const { fake, oidc } = setup();

    const url = oidc.authorizationUrl({
      state: "bmg_state",
      nonce: "the-nonce",
      codeChallenge: "the-challenge",
      prompt: "select_account",
      loginHint: "mona@example.com",
    });

    expect(`${url.origin}${url.pathname}`).toBe(fake.endpoints.authorization.href);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: "http://localhost:8080/api/v1/auth/google/callback",
      response_type: "code",
      scope: "openid email profile",
      state: "bmg_state",
      nonce: "the-nonce",
      code_challenge: "the-challenge",
      code_challenge_method: "S256",
      prompt: "select_account",
      login_hint: "mona@example.com",
    });
    expect([...url.searchParams.keys()]).toHaveLength(10);
  });

  it("TP-6.1x: without loginHint there's no login_hint, and never access_type or include_granted_scopes", () => {
    const { oidc } = setup();

    const url = oidc.authorizationUrl({
      state: "s",
      nonce: "n",
      codeChallenge: "c",
      prompt: "select_account",
    });

    expect(url.searchParams.has("login_hint")).toBe(false);
    expect(url.searchParams.has("access_type")).toBe(false);
    expect(url.searchParams.has("include_granted_scopes")).toBe(false);
    expect([...url.searchParams.keys()].sort()).toEqual(
      [
        "client_id",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
        "nonce",
        "code_challenge",
        "code_challenge_method",
        "prompt",
      ].sort(),
    );
  });

  it("TP-6.1x: without endpoints, the URL is Google's https://accounts.google.com/o/oauth2/v2/auth", () => {
    const oidc = createGoogleOidc(cfg);

    const url = oidc.authorizationUrl({
      state: "s",
      nonce: "n",
      codeChallenge: "c",
      prompt: "select_account",
    });

    expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  });

  it("TP-6.1: a PKCE pair (P-F-119) has a 43-character verifier and challenge = base64url(sha256(verifier))", () => {
    const pkce = createPkcePair();

    const verifier = pkce.verifier.reveal();

    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pkce.challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(pkce.method).toBe("S256");
  });
});

describe("TP-6.1: exchangeCode", () => {
  it("TP-6.1: 200 with id_token → { idToken }; one form-encoded POST to the token endpoint with F-80's fields, redirect manual and a signal", async () => {
    const { fake, oidc } = setup();
    const code = fake.codeFor({ sub: "s-1", email: "a@example.com", nonce: "n" });

    const result = await oidc.exchangeCode(code, "the-verifier");

    expect(result.idToken.split(".")).toHaveLength(3);
    expect(Object.keys(result)).toEqual(["idToken"]);
    expect(fake.tokenRequests).toHaveLength(1);
    const request = fake.tokenRequests[0];
    expect(request?.url).toBe(fake.endpoints.token.href);
    expect(request?.init?.method).toBe("POST");
    expect(request?.init?.redirect).toBe("manual");
    expect(request?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(request?.form ?? [])).toEqual({
      grant_type: "authorization_code",
      code,
      code_verifier: "the-verifier",
      client_id: CLIENT_ID,
      client_secret: "the-client-secret",
      redirect_uri: "http://localhost:8080/api/v1/auth/google/callback",
    });
  });

  it("TP-6.1x: the request body is form-encoded (a URLSearchParams body, or a string with content-type application/x-www-form-urlencoded)", async () => {
    const { fake, oidc } = setup();
    const code = fake.codeFor({ nonce: "n" });

    await oidc.exchangeCode(code, "v");

    const init = fake.tokenRequests[0]?.init;
    const body = init?.body;
    if (!(body instanceof URLSearchParams)) {
      expect(typeof body).toBe("string");
      expect(new Headers(init?.headers).get("content-type")).toMatch(
        /^application\/x-www-form-urlencoded/,
      );
    }
  });

  it("TP-6.1: 400 invalid_grant → GoogleError invalid_grant", async () => {
    const { oidc } = setup();

    const error = await googleErrorOf(oidc.exchangeCode("unknown-code", "v"));

    expect(error.reason).toBe("invalid_grant");
  });

  it("TP-6.1: another 400 (invalid_request) → GoogleError rejected", async () => {
    const { fake, oidc } = setup();
    fake.answerNextToken(() =>
      Promise.resolve(Response.json({ error: "invalid_request" }, { status: 400 })),
    );

    const error = await googleErrorOf(oidc.exchangeCode("c", "v"));

    expect(error.reason).toBe("rejected");
  });

  it("TP-6.1x: 401 invalid_client → GoogleError rejected", async () => {
    const { fake, oidc } = setup();
    fake.answerNextToken(() =>
      Promise.resolve(Response.json({ error: "invalid_client" }, { status: 401 })),
    );

    const error = await googleErrorOf(oidc.exchangeCode("c", "v"));

    expect(error.reason).toBe("rejected");
  });

  it("TP-6.1: 500 → GoogleError unavailable", async () => {
    const { fake, oidc } = setup();
    fake.answerNextToken(() =>
      Promise.resolve(Response.json({ error: "internal" }, { status: 500 })),
    );

    const error = await googleErrorOf(oidc.exchangeCode("c", "v"));

    expect(error.reason).toBe("unavailable");
  });

  it("TP-6.1: a timeout (the fetch rejects with TimeoutError) → GoogleError unavailable", async () => {
    const { fake, oidc } = setup();
    fake.answerNextToken(() =>
      Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    );

    const error = await googleErrorOf(oidc.exchangeCode("c", "v"));

    expect(error.reason).toBe("unavailable");
  });

  it("TP-6.1x: a network failure (fetch rejects with TypeError) → GoogleError unavailable", async () => {
    const { fake, oidc } = setup();
    fake.answerNextToken(() => Promise.reject(new TypeError("fetch failed")));

    const error = await googleErrorOf(oidc.exchangeCode("c", "v"));

    expect(error.reason).toBe("unavailable");
  });
});

describe("TP-6.1: verifyIdToken", () => {
  it("TP-6.1: a valid token → { sub, email, emailVerified: true, name, iat, nonce }", async () => {
    const { fake, oidc } = setup();
    const token = fake.idToken({
      sub: "1234567890",
      email: "Mona@Example.com",
      emailVerified: true,
      name: "Mona Hassan",
      nonce: "the-nonce",
    });

    const claims = await oidc.verifyIdToken(token, EXPECT);

    expect(claims).toEqual({
      sub: "1234567890",
      email: "Mona@Example.com",
      emailVerified: true,
      name: "Mona Hassan",
      iat: NOW_S,
      nonce: "the-nonce",
    });
  });

  it("TP-6.1: a wrong aud → GoogleError invalid_token", async () => {
    const { fake, oidc } = setup();

    const error = await googleErrorOf(
      oidc.verifyIdToken(fake.idToken({ aud: OTHER_CLIENT }), EXPECT),
    );

    expect(error.reason).toBe("invalid_token");
  });

  it("TP-6.1: an azp not in authorizedParties → GoogleError invalid_token", async () => {
    const { fake, oidc } = setup();

    const error = await googleErrorOf(
      oidc.verifyIdToken(fake.idToken({ azp: OTHER_CLIENT }), EXPECT),
    );

    expect(error.reason).toBe("invalid_token");
  });

  it("TP-6.1: a wrong iss → GoogleError invalid_token", async () => {
    const { fake, oidc } = setup();

    const error = await googleErrorOf(
      oidc.verifyIdToken(fake.idToken({ iss: "https://evil.example" }), EXPECT),
    );

    expect(error.reason).toBe("invalid_token");
  });

  it("TP-6.1x: iss accounts.google.com (without https://) is accepted", async () => {
    const { fake, oidc } = setup();

    const claims = await oidc.verifyIdToken(
      fake.idToken({ iss: "accounts.google.com", sub: "s-2", nonce: "n" }),
      EXPECT,
    );

    expect(claims.sub).toBe("s-2");
  });

  it("TP-6.1: expired by 61 s (past the 60 s tolerance) → GoogleError invalid_token", async () => {
    const { fake, oidc } = setup();

    const error = await googleErrorOf(
      oidc.verifyIdToken(fake.idToken({ iat: NOW_S - 3661, exp: NOW_S - 61 }), EXPECT),
    );

    expect(error.reason).toBe("invalid_token");
  });

  it("TP-6.1x: expired by 59 s (inside the tolerance) still verifies", async () => {
    const { fake, oidc } = setup();

    const claims = await oidc.verifyIdToken(
      fake.idToken({ sub: "s-3", iat: NOW_S - 3659, exp: NOW_S - 59, nonce: "n" }),
      EXPECT,
    );

    expect(claims.sub).toBe("s-3");
  });

  it('TP-6.1: email_verified "true" (a string) → emailVerified false', async () => {
    const { fake, oidc } = setup();

    const claims = await oidc.verifyIdToken(
      fake.idToken({ emailVerified: "true", nonce: "n" }),
      EXPECT,
    );

    expect(claims.emailVerified).toBe(false);
  });

  it("TP-6.1x: email_verified false or absent → emailVerified false", async () => {
    const { fake, oidc } = setup();

    const falseClaims = await oidc.verifyIdToken(
      fake.idToken({ emailVerified: false, nonce: "n" }),
      EXPECT,
    );
    const absentClaims = await oidc.verifyIdToken(
      fake.idToken({ nonce: "n", omit: ["email_verified"] }),
      EXPECT,
    );

    expect(falseClaims.emailVerified).toBe(false);
    expect(absentClaims.emailVerified).toBe(false);
  });

  it("TP-6.1x: no name and no nonce → name null and nonce null", async () => {
    const { fake, oidc } = setup();

    const claims = await oidc.verifyIdToken(fake.idToken({ name: null, nonce: null }), EXPECT);

    expect(claims.name).toBeNull();
    expect(claims.nonce).toBeNull();
  });

  it("TP-6.1x: an empty sub, an empty email or a missing email → GoogleError invalid_token", async () => {
    const { fake, oidc } = setup();

    const reasons = [
      (await googleErrorOf(oidc.verifyIdToken(fake.idToken({ sub: "" }), EXPECT))).reason,
      (await googleErrorOf(oidc.verifyIdToken(fake.idToken({ email: "" }), EXPECT))).reason,
      (await googleErrorOf(oidc.verifyIdToken(fake.idToken({ omit: ["email"] }), EXPECT))).reason,
    ];

    expect(reasons).toEqual(["invalid_token", "invalid_token", "invalid_token"]);
  });

  it("TP-6.1x: an azp listed among several authorized parties (an Android client) verifies", async () => {
    const { fake, oidc } = setup();
    const android = "android-1.apps.googleusercontent.com";

    const claims = await oidc.verifyIdToken(
      fake.idToken({ azp: android, sub: "s-4", nonce: "n" }),
      {
        audience: CLIENT_ID,
        authorizedParties: ["android-0.apps.googleusercontent.com", android],
      },
    );

    expect(claims.sub).toBe("s-4");
  });
});

/** A local JWKS endpoint answering by `mode`; every connection is destroyed on close. */
async function jwksServer(
  mode: "keys" | "500" | "hang" | "not_a_key_set",
  keys: () => unknown,
): Promise<{ url: URL; requests: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => {
    requests += 1;
    if (mode === "hang") return;
    if (mode === "500") {
      res.writeHead(500, { "content-type": "application/json" }).end('{"error":"internal"}');
      return;
    }
    const body = mode === "keys" ? keys() : { not: "a key set" };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${String(port)}/oauth2/v3/certs`),
    requests: () => requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** F-80 with the default remote key set (no `jwks`) fetching from `jwksUrl`. */
function remoteSetup(jwksUrl: URL) {
  const clock = fixedClock(T0);
  const fake = fakeGoogle({ clock, clientId: CLIENT_ID });
  const oidc = createGoogleOidc(cfg, {
    fetch: fake.fetch,
    clock,
    endpoints: { ...fake.endpoints, jwks: jwksUrl },
  });
  return { fake, oidc };
}

describe("TP-6.1: verifyIdToken, key-source failures (unavailable) and token failures (invalid_token) (A-123)", () => {
  it("TP-6.1x: the default remote key set, served by the JWKS endpoint, verifies a valid token", async () => {
    const clock = fixedClock(T0);
    const fake = fakeGoogle({ clock, clientId: CLIENT_ID });
    const server = await jwksServer("keys", () => fake.publicJwks());
    try {
      const oidc = createGoogleOidc(cfg, {
        fetch: fake.fetch,
        clock,
        endpoints: { ...fake.endpoints, jwks: server.url },
      });

      const claims = await oidc.verifyIdToken(fake.idToken({ sub: "s-r", nonce: "n" }), EXPECT);

      expect(claims.sub).toBe("s-r");
      expect(server.requests()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("TP-6.1: the JWKS endpoint refusing connections → GoogleError unavailable", async () => {
    const { fake, oidc } = remoteSetup(new URL("http://127.0.0.1:9/oauth2/v3/certs"));

    const error = await googleErrorOf(oidc.verifyIdToken(fake.idToken({ nonce: "n" }), EXPECT));

    expect(error.reason).toBe("unavailable");
  }, 20_000);

  it("TP-6.1: the JWKS endpoint answering 500 → GoogleError unavailable", async () => {
    const server = await jwksServer("500", () => ({}));
    try {
      const { fake, oidc } = remoteSetup(server.url);

      const error = await googleErrorOf(oidc.verifyIdToken(fake.idToken({ nonce: "n" }), EXPECT));

      expect(error.reason).toBe("unavailable");
      expect(server.requests()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("TP-6.1: the JWKS endpoint never answering (jose's 10 s timeout) → GoogleError unavailable", async () => {
    const server = await jwksServer("hang", () => ({}));
    try {
      const { fake, oidc } = remoteSetup(server.url);

      const error = await googleErrorOf(oidc.verifyIdToken(fake.idToken({ nonce: "n" }), EXPECT));

      expect(error.reason).toBe("unavailable");
    } finally {
      await server.close();
    }
  }, 25_000);

  it("TP-6.1x: the JWKS endpoint answering 200 with a body that isn't a key set → GoogleError unavailable", async () => {
    const server = await jwksServer("not_a_key_set", () => ({}));
    try {
      const { fake, oidc } = remoteSetup(server.url);

      const error = await googleErrorOf(oidc.verifyIdToken(fake.idToken({ nonce: "n" }), EXPECT));

      expect(error.reason).toBe("unavailable");
    } finally {
      await server.close();
    }
  });

  it("TP-6.1: an injected jwks that throws a TypeError → GoogleError unavailable", async () => {
    const { fake, oidc } = setup();
    fake.failJwks(new TypeError("fetch failed"));

    const error = await googleErrorOf(oidc.verifyIdToken(fake.idToken({ nonce: "n" }), EXPECT));

    expect(error.reason).toBe("unavailable");
  });

  it("TP-6.1: a token whose kid the served set lacks → GoogleError invalid_token", async () => {
    const clock = fixedClock(T0);
    const fake = fakeGoogle({ clock, clientId: CLIENT_ID });
    const stranger = fakeGoogle({ clock, clientId: CLIENT_ID, kid: "kid-not-in-the-set" });
    const server = await jwksServer("keys", () => fake.publicJwks());
    try {
      const oidc = createGoogleOidc(cfg, {
        fetch: fake.fetch,
        clock,
        endpoints: { ...fake.endpoints, jwks: server.url },
      });

      const error = await googleErrorOf(
        oidc.verifyIdToken(stranger.idToken({ nonce: "n" }), EXPECT),
      );

      expect(error.reason).toBe("invalid_token");
    } finally {
      await server.close();
    }
  });

  it("TP-6.1x: a token whose kid an injected local set lacks (jose's JWKSNoMatchingKey) → GoogleError invalid_token", async () => {
    const { oidc } = setup();
    const stranger = fakeGoogle({ clock: fixedClock(T0), clientId: CLIENT_ID, kid: "other-kid" });

    const error = await googleErrorOf(oidc.verifyIdToken(stranger.idToken({ nonce: "n" }), EXPECT));

    expect(error.reason).toBe("invalid_token");
  });

  it("TP-6.1: a token signed by another key under the set's kid → GoogleError invalid_token", async () => {
    const { fake, oidc } = setup();
    const forger = fakeGoogle({ clock: fixedClock(T0), clientId: CLIENT_ID, kid: fake.kid });

    const error = await googleErrorOf(oidc.verifyIdToken(forger.idToken({ nonce: "n" }), EXPECT));

    expect(error.reason).toBe("invalid_token");
  });

  it("TP-6.1: not-a-jwt → GoogleError invalid_token", async () => {
    const { oidc } = setup();

    const error = await googleErrorOf(oidc.verifyIdToken("not-a-jwt", EXPECT));

    expect(error.reason).toBe("invalid_token");
  });
});
