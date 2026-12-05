// F-158's reset token (identity LLD A-119):
// - TP-5.24 (Q-5): a fragment `t` that's absent, empty or not ^bmp_[A-Za-z0-9_-]{43}$ shows the
//   expired panel and sends no auth.previewReset.
// - TP-5.25 (Q-3): the token is kept for the tab in sessionStorage["budmon.reset"] as { t, at }
//   for under 30 min (as invitations are), and removed after a reset, a rejected link or expiry.
// - TP-5.31 (A-121 G-1): the entry is also removed when the page has no usable token: a malformed
//   fragment (even with a usable token stored) or a stored entry that isn't { t, at }.
// The page is mounted under a memory router with the real API client; MSW records the previews.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ResetPasswordPage } from "../../src/identity/pages/ResetPasswordPage.js";
import { mountPage } from "../support/pageHarness.js";

const EXPIRED = "This link has expired. Request a new one.";
const STORE_KEY = "budmon.reset";
const KEEP_MS = 1_800_000;
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
/** 43 characters of the token alphabet. */
const BODY = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE";
const TOKEN = `bmp_${BODY}`;
const NEW_PASSWORD = "copper lantern meadow";

const linkInvalid = () =>
  HttpResponse.json(
    { defined: true, code: "RESET_LINK_INVALID", status: 400, message: "Reset link invalid" },
    { status: 400 },
  );

/** The token of each preview request, in order. */
let previewed: string[] = [];
const server = setupServer(
  http.post("*/api/v1/auth/password-reset/preview", async ({ request }) => {
    previewed.push(((await request.json()) as { token: string }).token);
    return linkInvalid();
  }),
);

/** Previews succeed (a form without two-step). */
function previewsSucceed(): void {
  server.use(
    http.post("*/api/v1/auth/password-reset/preview", async ({ request }) => {
      previewed.push(((await request.json()) as { token: string }).token);
      return HttpResponse.json({ twoStepRequired: false, kind: "reset" });
    }),
  );
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
  sessionStorage.clear();
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  previewed = [];
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

const mountWith = (fragment: string) =>
  mountPage({ path: "/reset-password", component: ResetPasswordPage, fragment });

const stored = (): unknown => {
  const raw = sessionStorage.getItem(STORE_KEY);
  return raw === null ? null : (JSON.parse(raw) as unknown);
};

/** Fills the new password and saves (the form without two-step). */
async function save(): Promise<void> {
  fireEvent.input(await screen.findByLabelText("New password"), {
    target: { value: NEW_PASSWORD },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
}

// ---- TP-5.24 ----

describe("TP-5.24: a missing, empty or malformed reset token sends no preview (F-158, A-119 Q-5)", () => {
  it.each([
    ["#t= (empty)", "#t="],
    ["#t=bmp_short", "#t=bmp_short"],
    ["#t=bmi_ + 43 valid characters (wrong prefix)", `#t=bmi_${BODY}`],
    ["no fragment", ""],
  ])(
    "TP-5.24: %s → the expired panel (reset.invalid) and 0 preview requests",
    async (_name, fragment) => {
      mountWith(fragment);

      expect(await screen.findByText(EXPIRED)).toBeTruthy();
      expect(previewed).toEqual([]);
    },
  );

  it("TP-5.24: #t=bmp_ + 43 valid characters → 1 preview request", async () => {
    mountWith(`#t=${TOKEN}`);

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([TOKEN]);
  });

  it("TP-5.24x: #t=bmp_ + 44 valid characters (one too many) → the expired panel and 0 preview requests", async () => {
    mountWith(`#t=${TOKEN}A`);

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([]);
  });

  it("TP-5.24x: #t=bmp_ + 42 valid characters and one '.' (outside the alphabet) → the expired panel and 0 preview requests", async () => {
    mountWith(`#t=bmp_${BODY.slice(0, 42)}.`);

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([]);
  });
});

// ---- TP-5.25 ----

describe("TP-5.25: the reset token is kept for the tab (F-158, A-119 Q-3)", () => {
  it("TP-5.25 (a): a valid fragment → sessionStorage['budmon.reset'] is { t, at: now }; after unmounting, a mount with no fragment previews the same token", async () => {
    previewsSucceed();
    const first = mountWith(`#t=${TOKEN}`);
    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(stored()).toEqual({ t: TOKEN, at: NOW });
    first.unmount();

    mountWith("");

    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(previewed).toEqual([TOKEN, TOKEN]);
  });

  it("TP-5.25 (b): a stored token saved 1 800 001 ms ago and no fragment → reset.invalid, no request, the entry removed", async () => {
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ t: TOKEN, at: NOW - KEEP_MS - 1 }));

    mountWith("");

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([]);
    expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
  });

  it("TP-5.25x: a stored token saved 1 799 999 ms ago and no fragment → previewed", async () => {
    previewsSucceed();
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ t: TOKEN, at: NOW - KEEP_MS + 1 }));

    mountWith("");

    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(previewed).toEqual([TOKEN]);
  });

  it("TP-5.25 (c): a successful reset removes the entry", async () => {
    previewsSucceed();
    server.use(
      http.post("*/api/v1/auth/password-reset/confirm", () =>
        HttpResponse.json({ status: "signed_in", tokens: null, recoveryCodesLeft: null }),
      ),
    );
    mountWith(`#t=${TOKEN}`);
    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(stored()).toEqual({ t: TOKEN, at: NOW });

    await save();

    await waitFor(() => {
      expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
    });
  });

  it("TP-5.25 (d): RESET_LINK_INVALID on submit removes the entry", async () => {
    previewsSucceed();
    server.use(http.post("*/api/v1/auth/password-reset/confirm", () => linkInvalid()));
    mountWith(`#t=${TOKEN}`);
    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(stored()).toEqual({ t: TOKEN, at: NOW });

    await save();

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
  });

  it("TP-5.25x: a rejected preview (RESET_LINK_INVALID) removes the entry", async () => {
    mountWith(`#t=${TOKEN}`);

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([TOKEN]);
    expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
  });

  it("TP-5.25 (e): a sessionStorage that throws → the valid fragment still previews and shows the form", async () => {
    previewsSucceed();
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    const throwing = {
      getItem: blocked,
      setItem: blocked,
      removeItem: blocked,
      clear: () => undefined,
      key: () => null,
      length: 0,
    };
    vi.spyOn(window, "sessionStorage", "get").mockReturnValue(throwing);

    mountWith(`#t=${TOKEN}`);

    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(previewed).toEqual([TOKEN]);
  });
});

// ---- TP-5.31 ----

describe("TP-5.31: a malformed fragment or stored entry drops the stored token (F-158, A-121 G-1)", () => {
  it("TP-5.31 (a): a usable stored token and #t=bmp_short → reset.invalid, 0 requests, the entry removed; a later mount with no fragment → reset.invalid, 0 requests", async () => {
    previewsSucceed();
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ t: TOKEN, at: NOW }));

    const first = mountWith("#t=bmp_short");

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([]);
    expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
    first.unmount();

    mountWith("");

    expect(await screen.findByText(EXPIRED)).toBeTruthy();
    expect(previewed).toEqual([]);
  });

  it.each([
    ["(b) the string 'nope' (not JSON)", "nope"],
    [
      "(c) { t: 'bmp_short', at: now } (a malformed token)",
      JSON.stringify({ t: "bmp_short", at: NOW }),
    ],
  ])(
    "TP-5.31 %s stored and no fragment → reset.invalid, 0 requests, the entry removed",
    async (_name, raw) => {
      previewsSucceed();
      sessionStorage.setItem(STORE_KEY, raw);

      mountWith("");

      expect(await screen.findByText(EXPIRED)).toBeTruthy();
      expect(previewed).toEqual([]);
      expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
    },
  );
});
