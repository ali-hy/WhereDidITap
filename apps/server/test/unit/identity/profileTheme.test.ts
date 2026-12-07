// The appearance setting's wire shapes (identity LLD A-24, F-1, §5.1): THEME_SETTINGS in the
// contract and re-exported by F-1, `MeSchema.theme` and `ProfilePatch.theme`. Extra cases TP-7.3x
// (TP-7.3 checks the same through the HTTP layer).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { MeSchema, ProfilePatch, THEME_SETTINGS } from "@budmon/contract";
import { describe, expect, it } from "vitest";
import * as C from "../../../src/identity/constants.js";

/** A Me as me.get answers it, with `theme` as given (or left out when undefined). */
const me = (theme?: unknown) => ({
  id: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a01",
  email: "mona@example.com",
  displayName: "Mona Hassan",
  locale: "en",
  timeZone: "Africa/Cairo",
  ...(theme === undefined ? {} : { theme }),
  baseCurrency: "EGP",
  status: "active",
  deletionScheduledFor: null,
  isOwner: false,
  hasPassword: true,
  passwordUpdatedAt: null,
  google: null,
  twoStep: { enabled: false, recoveryCodesLeft: 0, codesAcknowledged: false },
  confirmedUntil: null,
  sessionId: "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a02",
});

describe("TP-7.3x: THEME_SETTINGS, MeSchema.theme and ProfilePatch.theme (A-24)", () => {
  it("TP-7.3x: THEME_SETTINGS is ['system', 'light', 'dark'], and F-1 re-exports the same array", () => {
    expect(THEME_SETTINGS).toEqual(["system", "light", "dark"]);
    expect((C as Record<string, unknown>)["THEME_SETTINGS"]).toBe(THEME_SETTINGS);
  });

  it.each(["system", "light", "dark"])("TP-7.3x: MeSchema accepts theme '%s'", (theme) => {
    expect(MeSchema.safeParse(me(theme)).success).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["'purple'", "purple"],
    ["null", null],
  ])("TP-7.3x: MeSchema refuses a theme that is %s", (_label, theme) => {
    expect(MeSchema.safeParse(me(theme)).success).toBe(false);
  });

  it("TP-7.3x: ProfilePatch takes an optional theme from THEME_SETTINGS and refuses any other", () => {
    expect(ProfilePatch.safeParse({ theme: "dark" })).toMatchObject({
      success: true,
      data: { theme: "dark" },
    });
    expect(ProfilePatch.safeParse({ displayName: "Mona" }).success).toBe(true);
    const purple = ProfilePatch.safeParse({ theme: "purple" });
    expect(purple.success).toBe(false);
    expect(purple.error?.issues.map((i) => i.path)).toEqual([["theme"]]);
  });
});
