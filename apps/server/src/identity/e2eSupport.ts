// Identity's entry in the e2e stack (A-509, §10.1). Test-only: only scripts/e2eModules.ts imports
// this file, so the production bundle holds none of the e2e code.
import type { E2eModule } from "../../scripts/e2eModules.js";
import { randomBytes } from "node:crypto";
import { createE2eFakeGoogle } from "./e2eFakeGoogle.js";
import { createMemoryEmailSender } from "./emailSender.js";
import { registerE2eTestRoutes } from "./e2eTestRoutes.js";
import { systemClock } from "@budmon/shared";
import * as settingsRepo from "./settingsRepo.js";

/** The user cap an e2e run is given, so parallel tests and retries never hit it. */
const E2E_USER_CAP = 100000;
const E2E_GOOGLE_CLIENT_ID = "e2e-signin.apps.googleusercontent.com";

export const identityE2e: E2eModule = (ctx) => {
  // One mailbox shared by the worker (which sends) and the test routes (which read).
  const sender = createMemoryEmailSender();
  const fakeGoogle = createE2eFakeGoogle(systemClock);
  const web = ctx.webOrigin.origin;
  const api = ctx.apiOrigin.origin;
  return {
    // The API trusts X-Forwarded-For from vite preview's loopback proxy.
    apiEnv: {
      TRUSTED_PROXY: "127.0.0.1/32",
      GOOGLE_SIGNIN_CLIENT_ID: E2E_GOOGLE_CLIENT_ID,
      GOOGLE_SIGNIN_CLIENT_SECRET_FILE: ctx.file(
        "google-signin-secret",
        randomBytes(24).toString("hex"),
      ),
      GOOGLE_SIGNIN_CALLBACK_ORIGIN: web,
      GOOGLE_SIGNIN_APP_ORIGINS: web,
      GOOGLE_SIGNIN_ANDROID_CLIENT_IDS: "e2e-android.apps.googleusercontent.com",
    },
    apiOverrides: {
      identityOverrides: {
        sender,
        googleEndpoints: {
          authorization: new URL(`${web}/api/v1/__test/google/authorize`),
          token: new URL(`${api}/api/v1/__test/google/token`),
          jwks: new URL(`${api}/api/v1/__test/google/certs`),
        },
        testRoutes: (app, deps) => {
          registerE2eTestRoutes(app, deps, { sender, fakeGoogle });
        },
      },
    },
    workerOverrides: { identityOverrides: { sender } },
    afterSeed: async (worker) => {
      await settingsRepo.setUserCap(worker.database.handle, E2E_USER_CAP);
    },
  };
};
