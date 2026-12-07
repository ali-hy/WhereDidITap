// F-177 resumeAfterConfirm (identity LLD A-131): the tab's one pending "reopen after the Google
// step-up" intent in sessionStorage. TP-6.52 (a) to (i). Time is vi's fake system time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESUME_KEY,
  RESUME_TTL_MS,
  clearResume,
  rememberResume,
  takeResume,
} from "../../src/identity/settings/resumeAfterConfirm.js";

const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const raw = (): string | null => sessionStorage.getItem("budmon.resumeAfterConfirm");
const store = (value: string): void => {
  sessionStorage.setItem("budmon.resumeAfterConfirm", value);
};

beforeEach(() => {
  sessionStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("TP-6.52: rememberResume, takeResume, clearResume (F-177, A-131)", () => {
  it("TP-6.52: the key is budmon.resumeAfterConfirm and the window 600 000 ms", () => {
    expect(RESUME_KEY).toBe("budmon.resumeAfterConfirm");
    expect(RESUME_TTL_MS).toBe(600_000);
  });

  it("TP-6.52 (a): remember for u1, take for u1 → true, the key gone; a second take → false", () => {
    rememberResume("add_password", "u1");

    expect(takeResume("add_password", "u1")).toBe(true);
    expect(raw()).toBeNull();
    expect(takeResume("add_password", "u1")).toBe(false);
  });

  it("TP-6.52 (b): remember for u1, take for u2 → false, the key gone", () => {
    rememberResume("add_password", "u1");

    expect(takeResume("add_password", "u2")).toBe(false);
    expect(raw()).toBeNull();
  });

  it("TP-6.52 (c): take with no user (undefined) → false, the key gone", () => {
    rememberResume("add_password", "u1");

    expect(takeResume("add_password", undefined)).toBe(false);
    expect(raw()).toBeNull();
  });

  it("TP-6.52 (d): taken 599 999 ms after remembering → true", () => {
    rememberResume("add_password", "u1");
    vi.setSystemTime(T0 + 599_999);

    expect(takeResume("add_password", "u1")).toBe(true);
  });

  it("TP-6.52 (d): taken 600 000 ms after remembering → false, the key gone", () => {
    rememberResume("add_password", "u1");
    vi.setSystemTime(T0 + 600_000);

    expect(takeResume("add_password", "u1")).toBe(false);
    expect(raw()).toBeNull();
  });

  it("TP-6.52 (d): a stored at 1 ms in the future → false, the key gone", () => {
    store(JSON.stringify({ action: "add_password", userId: "u1", at: T0 + 1 }));

    expect(takeResume("add_password", "u1")).toBe(false);
    expect(raw()).toBeNull();
  });

  it.each([
    ["not JSON", "x"],
    ["an empty object", "{}"],
    ["at as a string", JSON.stringify({ action: "add_password", userId: "u1", at: "1" })],
    [
      "an action outside ResumeAction",
      JSON.stringify({ action: "request_export", userId: "u1", at: T0 }),
    ],
  ])("TP-6.52 (e): a stored value that is %s → false, the key gone", (_what, value) => {
    store(value);

    expect(takeResume("add_password", "u1")).toBe(false);
    expect(raw()).toBeNull();
  });

  it("TP-6.52 (f): remember for u1, then for u2, take for u2 → true (the later one replaces the earlier)", () => {
    rememberResume("add_password", "u1");
    rememberResume("add_password", "u2");

    expect(takeResume("add_password", "u2")).toBe(true);
  });

  it("TP-6.52 (g): remember, clearResume, take → false", () => {
    rememberResume("add_password", "u1");

    clearResume();

    expect(raw()).toBeNull();
    expect(takeResume("add_password", "u1")).toBe(false);
  });

  it.each(["getItem", "setItem", "removeItem"] as const)(
    "TP-6.52 (h): sessionStorage.%s throwing → none of the three functions throws; takeResume → false",
    (method) => {
      store(JSON.stringify({ action: "add_password", userId: "u1", at: T0 }));
      // jsdom's sessionStorage takes its methods from Storage.prototype.
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });

      expect(() => {
        rememberResume("add_password", "u1");
      }).not.toThrow();
      expect(() => {
        clearResume();
      }).not.toThrow();
      let taken: boolean | undefined;
      expect(() => {
        taken = takeResume("add_password", "u1");
      }).not.toThrow();
      expect(taken).toBe(false);
    },
  );

  it("TP-6.52 (i): the stored value is JSON with exactly action, userId and at (= the time remembered)", () => {
    rememberResume("add_password", "u1");

    const value = raw();
    expect(value).not.toBeNull();
    expect(JSON.parse(value ?? "null")).toEqual({ action: "add_password", userId: "u1", at: T0 });
  });
});
