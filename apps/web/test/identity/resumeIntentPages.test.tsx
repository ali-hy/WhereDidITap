// F-177's resume intent as the pages keep it (identity LLD A-131):
// - F-161 GoogleReturnPage: every outcome except `confirmed` calls clearResume(); `confirmed`
//   leaves the intent for the page it returns to.
// - F-164 Add a password: only a Google step-up stores the intent; a two-step one never does.
// Pages are mounted under a memory router with the real API client; MSW answers it.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfirmItsYouDialog } from "../../src/identity/components/ConfirmItsYou.js";
import { GoogleReturnPage } from "../../src/identity/pages/GoogleReturnPage.js";
import type { SessionStore } from "../../src/identity/session/sessionStore.js";
import { PasswordSection } from "../../src/identity/settings/PasswordSection.js";
import { mountPage, signedOutStore } from "../support/pageHarness.js";

const RESUME_KEY = "budmon.resumeAfterConfirm";
const RETURN_KEY = "budmon.googleReturn";
const HANDOFF = "bmh_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE";

/** A Google-only user (no password) without a valid step-up. */
const ME = {
  id: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a11",
  email: "mona@example.com",
  displayName: "Mona Hassan",
  locale: "en",
  timeZone: "Africa/Cairo",
  baseCurrency: "EGP",
  status: "active",
  deletionScheduledFor: null,
  isOwner: false,
  hasPassword: false,
  passwordUpdatedAt: null,
  google: { email: "mona@gmail.example" },
  twoStep: { enabled: false, recoveryCodesLeft: 0, codesAcknowledged: false },
  confirmedUntil: null,
  sessionId: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a12",
};

/** An intent as `rememberResume("add_password", ME.id)` stores it. */
const intent = (): string =>
  JSON.stringify({ action: "add_password", userId: ME.id, at: Date.now() });

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  server.resetHandlers();
  sessionStorage.clear();
});
afterAll(() => {
  server.close();
});

/** A signed-in session store whose actions are spies. */
function signedInStore(): SessionStore {
  return {
    ...signedOutStore(),
    status: () => "signed_in",
    me: () => ME,
    ready: () => Promise.resolve("signed_in"),
  } as unknown as SessionStore;
}

// ---- F-161 ----

describe("TP-6.53x (A-131): GoogleReturnPage clears the resume intent on every outcome except confirmed (F-161, F-177)", () => {
  const mountReturn = (session: SessionStore) =>
    mountPage({
      path: "/auth/google",
      component: GoogleReturnPage,
      fragment: `#h=${HANDOFF}`,
      session,
      otherPaths: ["/settings/security", "/sign-in/two-step", "/invite"],
    });

  it("TP-6.53x: signed in, me.googleComplete answers linked → the intent removed", async () => {
    sessionStorage.setItem(RESUME_KEY, intent());
    sessionStorage.setItem(RETURN_KEY, JSON.stringify({ returnTo: "/settings", at: Date.now() }));
    server.use(
      http.post("*/api/v1/me/google/complete", () =>
        HttpResponse.json({ status: "linked", returnTo: "/settings/security" }),
      ),
    );

    mountReturn(signedInStore());

    // `linked` takes the remembered return path: the page has handled the outcome.
    await waitFor(() => {
      expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
    });
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("TP-6.53x: signed out, auth.googleComplete answers signed_in → the intent removed, then markSignedIn()", async () => {
    sessionStorage.setItem(RESUME_KEY, intent());
    server.use(
      http.post("*/api/v1/auth/google/complete", () =>
        HttpResponse.json({
          status: "signed_in",
          tokens: null,
          recoveryCodesLeft: null,
          returnTo: "/",
        }),
      ),
    );
    let atMarkSignedIn: string | null | undefined;
    const markSignedIn = vi.fn(() => {
      atMarkSignedIn = sessionStorage.getItem(RESUME_KEY);
      return Promise.resolve();
    });

    mountReturn({ ...signedOutStore(), markSignedIn });

    await waitFor(() => {
      expect(markSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(atMarkSignedIn).toBeNull();
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("TP-6.53x: signed in, me.googleComplete answers confirmed → the intent kept for the page it returns to", async () => {
    const stored = intent();
    sessionStorage.setItem(RESUME_KEY, stored);
    sessionStorage.setItem(
      RETURN_KEY,
      JSON.stringify({ returnTo: "/settings/security", at: Date.now() }),
    );
    server.use(
      http.post("*/api/v1/me/google/complete", () =>
        HttpResponse.json({
          status: "confirmed",
          confirmedUntil: "2026-12-07T10:10:00.000Z",
          returnTo: "/settings/security",
        }),
      ),
    );

    mountReturn(signedInStore());

    await waitFor(() => {
      expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
    });
    expect(sessionStorage.getItem(RESUME_KEY)).toBe(stored);
  });
});

// ---- F-164 ----

describe("TP-6.53x (A-131): Add a password stores the resume intent only for a Google step-up (F-164, F-177)", () => {
  function mountSection(me: typeof ME): void {
    server.use(http.get("*/api/v1/me", () => HttpResponse.json(me)));
    mountPage({
      path: "/settings/security",
      component: () => (
        <>
          <PasswordSection />
          <ConfirmItsYouDialog />
        </>
      ),
      session: signedInStore(),
    });
  }

  /** Cancels the open step-up dialog. */
  async function cancelDialog(): Promise<void> {
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  }

  // The dialog's state outlives an unmount: a test that stops with it open mustn't leak it.
  afterEach(async () => {
    if (screen.queryByRole("dialog") !== null) await cancelDialog();
  });

  it("TP-6.53x: a Google-only user with two-step → the two-step step-up opens and no intent is stored", async () => {
    mountSection({
      ...ME,
      twoStep: { enabled: true, recoveryCodesLeft: 10, codesAcknowledged: true },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Add a password" }));

    await screen.findByLabelText("Code from your authenticator app");
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    await cancelDialog();
  });

  it("TP-6.53x: a Google-only user without two-step → the Google step-up opens with the intent stored for the user", async () => {
    mountSection(ME);

    fireEvent.click(await screen.findByRole("button", { name: "Add a password" }));

    await screen.findByRole("button", { name: "Continue with Google" });
    const raw = sessionStorage.getItem(RESUME_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw ?? "null")).toMatchObject({ action: "add_password", userId: ME.id });
    await cancelDialog();
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });
});
