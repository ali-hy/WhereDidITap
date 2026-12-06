// The e2e stack's fake Google (§10.1): an RS256 key pair per run that signs the ID tokens its
// token route hands out. Test-only; only e2eSupport.ts imports it.
import { generateKeyPairSync, randomUUID, sign, type JsonWebKey } from "node:crypto";
import type { Clock } from "@budmon/shared";

export interface E2eGoogleClaims {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
}

export interface E2eFakeGoogle {
  publicJwks(): { keys: JsonWebKey[] };
  signIdToken(claims: E2eGoogleClaims, nonce: string | null, clientId: string): string;
}

export function createE2eFakeGoogle(clock: Clock): E2eFakeGoogle {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = `e2e-${randomUUID()}`;
  const part = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
  return {
    publicJwks: () => ({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
    }),
    signIdToken(claims, nonce, clientId) {
      const iat = Math.floor(clock.now().epochMilliseconds / 1000);
      const payload: Record<string, unknown> = {
        iss: "https://accounts.google.com",
        aud: clientId,
        azp: clientId,
        sub: claims.sub,
        email: claims.email,
        email_verified: claims.emailVerified,
        ...(claims.name === null ? {} : { name: claims.name }),
        ...(nonce === null ? {} : { nonce }),
        iat,
        exp: iat + 3600,
      };
      const input = `${part({ alg: "RS256", kid, typ: "JWT" })}.${part(payload)}`;
      return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
    },
  };
}
