// F-88: GET /api/v1/auth/google/callback, a plain Fastify route outside oRPC. It answers 303 only.
import type { FastifyInstance } from "fastify";
import { handleGoogleCallback } from "./googleService.js";
import type { IdentityDeps } from "./identityModule.js";

const MAX_PARAM_LENGTH = 2048;

/** A query value that is a string of at most 2048 characters; anything else counts as missing. */
function param(query: Record<string, unknown>, name: string): string | null {
  const value = query[name];
  return typeof value === "string" && value.length <= MAX_PARAM_LENGTH ? value : null;
}

export function registerGoogleCallbackRoute(app: FastifyInstance, deps: IdentityDeps): void {
  app.get("/api/v1/auth/google/callback", async (request, reply) => {
    let location: string;
    if (deps.config.api?.googleSignIn === undefined || deps.google === null) {
      location = "/sign-in?error=unavailable";
    } else {
      const query = (request.query ?? {}) as Record<string, unknown>;
      try {
        ({ location } = await handleGoogleCallback(
          deps,
          {
            code: param(query, "code"),
            state: param(query, "state"),
            error: param(query, "error"),
          },
          { ip: request.ip },
        ));
      } catch (err) {
        // An unexpected failure is reported and logged; the visitor only sees the redirect.
        const route = "/api/v1/auth/google/callback";
        deps.reporter.report(err, { requestId: request.id, route, errorKey: "INTERNAL" });
        deps.logger.error(
          "request_failed",
          { errorKey: "INTERNAL", requestId: request.id, route },
          err,
        );
        location = "/sign-in?error=google_failed";
      }
    }
    return reply
      .code(303)
      .header("location", location)
      .header("cache-control", "no-store")
      .header("referrer-policy", "no-referrer")
      .send();
  });
}
