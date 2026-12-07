// The e2e stack's test-only routes under /api/v1/__test/ (§10.1). They exist only when e2e:serve
// passes them in `identityOverrides.testRoutes`.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { INVITATION_TTL } from "./constants.js";
import { isValidEmail, normaliseEmail } from "./emailAddress.js";
import type { MemoryEmailSender } from "./emailSender.js";
import type { E2eFakeGoogle } from "./e2eFakeGoogle.js";
import type { IdentityDeps } from "./identityModule.js";
import * as invitationsRepo from "./invitationsRepo.js";
import * as sessionsRepo from "./sessionsRepo.js";
import { generateToken, hashToken } from "./tokens.js";
import * as usersRepo from "./usersRepo.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const UNCONFIRM_AGE_MS = 11 * 60 * 1000;

const Email = z.string().min(1).max(320);

const InvitationBody = z.strictObject({
  email: Email,
  inviterEmail: Email.optional(),
  state: z.enum(["pending", "expired", "revoked"]).optional(),
  expiresInSeconds: z.number().int().min(1).max(604800).optional(),
});

const UnconfirmBody = z.strictObject({ email: Email });

export function registerE2eTestRoutes(
  app: FastifyInstance,
  deps: IdentityDeps,
  opts: { sender: MemoryEmailSender; fakeGoogle: E2eFakeGoogle },
): void {
  const h = deps.database.handle;

  app.get("/api/v1/__test/emails", () => opts.sender.sent);

  app.delete("/api/v1/__test/emails", (_req, reply) => {
    opts.sender.clear();
    return reply.status(204).send();
  });

  // A direct invitation with a known token, bypassing the allowance and email.
  app.post("/api/v1/__test/invitations", async (req, reply) => {
    const parsed = InvitationBody.safeParse(req.body);
    const email = parsed.success ? normaliseEmail(parsed.data.email) : "";
    if (!parsed.success || !isValidEmail(email)) return reply.status(400).send();
    const { inviterEmail, state = "pending", expiresInSeconds } = parsed.data;

    const inviter =
      inviterEmail === undefined
        ? null
        : await usersRepo.findByEmail(h, normaliseEmail(inviterEmail));
    const now = deps.clock.now();
    const nowDate = new Date(now.epochMilliseconds);
    const expiresAt =
      state === "expired"
        ? new Date(now.epochMilliseconds - ONE_DAY_MS)
        : expiresInSeconds === undefined
          ? new Date(now.add(INVITATION_TTL).epochMilliseconds)
          : new Date(now.epochMilliseconds + expiresInSeconds * 1000);
    const id = deps.ids.next();
    const token = generateToken("invitation");
    await invitationsRepo.insert(h, {
      id,
      email,
      inviterUserId: inviter?.id ?? null,
      origin: "direct",
      expiresAt,
      tokenHash: hashToken(token),
      tokenIssuedAt: nowDate,
    });
    if (state === "expired") await invitationsRepo.expireIfDue(h, id, nowDate);
    if (state === "revoked") await invitationsRepo.revoke(h, id, null, nowDate);
    return { token, invitationId: id };
  });

  registerFakeGoogleRoutes(app, deps, opts.fakeGoogle);

  // Makes the next sensitive action ask for step-up, without a server clock.
  app.post("/api/v1/__test/sessions/unconfirm", async (req, reply) => {
    const parsed = UnconfirmBody.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send();
    const user = await usersRepo.findByEmail(h, normaliseEmail(parsed.data.email));
    if (user === null) return reply.status(404).send();
    const now = deps.clock.now();
    const at = new Date(now.epochMilliseconds - UNCONFIRM_AGE_MS);
    for (const session of await sessionsRepo.listLive(
      h,
      user.id,
      new Date(now.epochMilliseconds),
    )) {
      await sessionsRepo.setConfirmed(h, session.id, at);
    }
    return reply.status(204).send();
  });
}

const GoogleAccount = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  emailVerified: z.boolean(),
  name: z.string().nullable().optional(),
  cancel: z.boolean().optional(),
});

const GoogleCode = z.object({
  nonce: z.string().nullable(),
  claims: GoogleAccount,
});

/** The fake Google's authorize, token and certs routes (§10.1). */
function registerFakeGoogleRoutes(
  app: FastifyInstance,
  deps: IdentityDeps,
  fake: E2eFakeGoogle,
): void {
  const clientId = deps.config.api?.googleSignIn?.clientId ?? "";

  // The browser's "Google": the account comes from the `e2e_google_account` cookie.
  app.get("/api/v1/__test/google/authorize", (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const redirectUri = typeof q["redirect_uri"] === "string" ? q["redirect_uri"] : null;
    const state = typeof q["state"] === "string" ? q["state"] : null;
    const nonce = typeof q["nonce"] === "string" ? q["nonce"] : null;
    const cookie = req.cookies["e2e_google_account"];
    let account: z.infer<typeof GoogleAccount> | null = null;
    try {
      const parsed = GoogleAccount.safeParse(
        JSON.parse(Buffer.from(cookie ?? "", "base64url").toString("utf8")),
      );
      account = parsed.success ? parsed.data : null;
    } catch {
      account = null;
    }
    if (redirectUri === null || state === null || account === null) return reply.status(400).send();
    const back = new URL(redirectUri);
    if (account.cancel === true) {
      back.searchParams.set("error", "access_denied");
    } else {
      const code = Buffer.from(JSON.stringify({ nonce, claims: account }), "utf8").toString(
        "base64url",
      );
      back.searchParams.set("code", `e2e.${code}`);
    }
    back.searchParams.set("state", state);
    return reply.redirect(back.href, 303);
  });

  app.get("/api/v1/__test/google/certs", () => fake.publicJwks());

  // Form-encoded, as F-80 sends it; the parser lives only in this plugin's scope.
  void app.register((scope, _opts, done) => {
    scope.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 8192 },
      (_req, body, next) => {
        next(null, new URLSearchParams(body as string));
      },
    );
    scope.post("/api/v1/__test/google/token", (req, reply) => {
      const code = (req.body as URLSearchParams).get("code") ?? "";
      const invalid = () => reply.status(400).send({ error: "invalid_grant" });
      if (!code.startsWith("e2e.")) return invalid();
      try {
        const decoded = GoogleCode.safeParse(
          JSON.parse(Buffer.from(code.slice(4), "base64url").toString("utf8")),
        );
        if (!decoded.success) return invalid();
        const { nonce, claims } = decoded.data;
        return {
          id_token: fake.signIdToken(
            {
              sub: claims.sub,
              email: claims.email,
              emailVerified: claims.emailVerified,
              name: claims.name ?? null,
            },
            nonce,
            clientId,
          ),
        };
      } catch {
        return invalid();
      }
    });
    done();
  });
}
