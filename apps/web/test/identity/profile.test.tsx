// S-7 profile and preferences, web units (identity LLD §4.14, §8.1, A-24, A-51).
// - F-152's theme effect: SessionProvider applies `me.theme` through P-A-513's setThemeSetting on
//   every `me` load (the device cache `localStorage["budmon.theme"]` and `<html data-mode>`), and
//   leaves the cache when `me` goes away (sign-out). TP-7.32's unit part, as TP-7.32x.
// - The catalog's S-7 texts (en.json): the profile page's texts (TP-7.30x), A-24's appearance labels
//   (TP-7.32x), A-51's name message (TP-7.34x), and A-140's page name and A-141's confirm button
//   (TP-7.38x).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "@solidjs/testing-library";
import { createSignal, type Accessor } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext, type I18n } from "../../src/i18n/useI18n.js";
import { SessionProvider } from "../../src/identity/session/SessionProvider.js";
import type { SessionStore } from "../../src/identity/session/sessionStore.js";

const EN = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../src/i18n/messages/en.json"),
    "utf8",
  ),
) as Record<string, string>;

const KEY = "budmon.theme";
const QUERY = "(prefers-color-scheme: dark)";

const ME = {
  id: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a01",
  email: "mona@example.com",
  displayName: "Mona Hassan",
  locale: "en",
  timeZone: "Africa/Cairo",
  theme: "system",
  baseCurrency: "EGP",
  status: "active",
  deletionScheduledFor: null,
  isOwner: false,
  hasPassword: true,
  passwordUpdatedAt: "2026-11-01T10:00:00.000Z",
  google: null,
  twoStep: { enabled: false, recoveryCodesLeft: 0, codesAcknowledged: false },
  confirmedUntil: null,
  sessionId: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a02",
};

/** A matchMedia stub whose dark-scheme answer is `dark`. */
function systemScheme(dark: boolean) {
  const mql = {
    matches: dark,
    media: QUERY,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  };
  return vi.fn(() => mql as unknown as MediaQueryList);
}

function fakeI18n(): I18n {
  return {
    locale: () => "en",
    dir: () => "ltr",
    t: (d: { id: string; defaultMessage?: string }) => d.defaultMessage ?? d.id,
    formatMoney: () => "",
    formatDate: () => "",
    formatInstant: () => "",
    formatRelative: () => "",
    setLocale: () => Promise.resolve(),
  } as unknown as I18n;
}

/** SessionProvider over a store whose `me` is the given accessor. */
function renderWithMe(me: Accessor<unknown>): void {
  const store = { me, status: () => (me() === null ? "signed_out" : "signed_in") };
  render(() => (
    <I18nContext.Provider value={fakeI18n()}>
      <SessionProvider store={store as unknown as SessionStore}>
        <p>child</p>
      </SessionProvider>
    </I18nContext.Provider>
  ));
}

const mode = () => document.documentElement.getAttribute("data-mode");
const cached = () => localStorage.getItem(KEY);

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-mode");
  vi.stubGlobal("matchMedia", systemScheme(false));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TP-7.32x: SessionProvider applies me.theme on every me load (F-152, A-24)", () => {
  it("TP-7.32x: while me is null nothing is written; me with theme 'dark' → the cache holds 'dark' and data-mode is dark", () => {
    const [me, setMe] = createSignal<unknown>(null);
    renderWithMe(me);
    expect(cached()).toBeNull();
    expect(mode()).toBeNull();

    setMe({ ...ME, theme: "dark" });

    expect(cached()).toBe("dark");
    expect(mode()).toBe("dark");
  });

  it("TP-7.32x: a later me with theme 'light' (after Save changes) → 'light' at once, no reload", () => {
    const [me, setMe] = createSignal<unknown>({ ...ME, theme: "dark" });
    renderWithMe(me);
    expect(mode()).toBe("dark");

    setMe({ ...ME, theme: "light" });

    expect(cached()).toBe("light");
    expect(mode()).toBe("light");
  });

  it("TP-7.32x: theme 'system' with a dark device → the cache holds 'system' and data-mode is dark", () => {
    vi.stubGlobal("matchMedia", systemScheme(true));
    const [me] = createSignal<unknown>({ ...ME, theme: "system" });

    renderWithMe(me);

    expect(cached()).toBe("system");
    expect(mode()).toBe("dark");
  });

  it("TP-7.32x: every me load re-applies the account's value, even an unchanged one (another tab changed the cache)", () => {
    const [me, setMe] = createSignal<unknown>({ ...ME, theme: "dark" });
    renderWithMe(me);
    localStorage.setItem(KEY, "light");

    setMe({ ...ME, theme: "dark" });

    expect(cached()).toBe("dark");
    expect(mode()).toBe("dark");
  });

  it("TP-7.32x: me going away (sign-out) leaves the cache and the mode as they were", () => {
    const [me, setMe] = createSignal<unknown>({ ...ME, theme: "dark" });
    renderWithMe(me);

    setMe(null);

    expect(cached()).toBe("dark");
    expect(mode()).toBe("dark");
  });
});

describe("TP-7.30x, TP-7.32x, TP-7.34x and TP-7.38x: S-7's catalog texts (§8.1, A-140, A-141)", () => {
  it.each([
    ["TP-7.34x", "profile.name.invalidCharacters", "Remove the hidden characters from your name."],
    ["TP-7.32x", "profile.theme.label", "Appearance"],
    ["TP-7.32x", "profile.theme.system", "System"],
    ["TP-7.32x", "profile.theme.light", "Light"],
    ["TP-7.32x", "profile.theme.dark", "Dark"],
    ["TP-7.32x", "profile.theme.hint", "System follows your device's setting."],
    ["TP-7.30x", "profile.save", "Save changes"],
    ["TP-7.30x", "profile.saved", "Saved."],
    ["TP-7.30x", "profile.emailNote", "Contact the administrator to change your email."],
    [
      "TP-7.30x",
      "profile.currencyConfirm",
      "Change base currency to {code}? Totals and budgets will be shown in {code}. Your accounts keep their own currencies.",
    ],
    [
      "TP-7.30x",
      "profile.timeZoneHint",
      "Dates of existing transactions won't change. 'Today' will follow {zone}.",
    ],
    ["TP-7.38x", "profile.currencyChange", "Change currency"],
    ["TP-7.38x", "settings.profile", "Profile & preferences"],
  ])("%s: %s is %j", (_tp, id, text) => {
    expect(EN[id]).toBe(text);
  });
});
