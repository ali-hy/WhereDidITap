// F-89 suggestDisplayName (identity LLD §4.7, A-130): Google's `name` shortened for set-up's name
// field. TP-6.50 (a) to (l), plus the invariants every non-null result keeps.
import { describe, expect, it } from "vitest";
import { suggestDisplayName } from "../../../src/identity/googleService.js";

/** A combining acute accent (U+0301). */
const ACUTE = "\u0301";
/** A combining circumflex (U+0302). */
const CIRCUMFLEX = "\u0302";
/** "e" + U+0301: NFC composes it into U+00E9. */
const E_DECOMPOSED = `e${ACUTE}`;
/** Man, ZWJ, woman, ZWJ, girl: one grapheme cluster of 5 code points. */
const FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";

const codePoints = (s: string): number => Array.from(s).length;

/** Every non-null result: ≤ 80 code points, trimmed, a prefix of the NFC-normalised trimmed input. */
function expectShapedFrom(input: string, result: string | null): void {
  if (result === null) return;
  expect(codePoints(result)).toBeLessThanOrEqual(80);
  expect(result).toBe(result.trim());
  expect(input.normalize("NFC").trim().startsWith(result)).toBe(true);
}

describe("TP-6.50: suggestDisplayName (F-89, A-130)", () => {
  it("TP-6.50 (a): null → null", () => {
    expect(suggestDisplayName(null)).toBeNull();
  });

  it('TP-6.50 (b): "  Mona Haddad  " → "Mona Haddad" (trimmed)', () => {
    const input = "  Mona Haddad  ";

    const result = suggestDisplayName(input);

    expect(result).toBe("Mona Haddad");
    expectShapedFrom(input, result);
  });

  it('TP-6.50 (c): "" and "   " → null', () => {
    expect(suggestDisplayName("")).toBeNull();
    expect(suggestDisplayName("   ")).toBeNull();
  });

  it("TP-6.50 (d): 80 code points → unchanged", () => {
    const input = "a".repeat(80);

    const result = suggestDisplayName(input);

    expect(result).toBe(input);
    expectShapedFrom(input, result);
  });

  it("TP-6.50 (e): 81 code points → the first 80", () => {
    const input = "a".repeat(81);

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(80));
    expectShapedFrom(input, result);
  });

  it("TP-6.50 (f): 79 a's + a decomposed é + b → 79 a's + U+00E9 (NFC composes é, which then fits)", () => {
    const input = "a".repeat(79) + E_DECOMPOSED + "b";

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(79) + "\u00E9");
    expectShapedFrom(input, result);
  });

  it("TP-6.50 (g): 79 a's + x with two combining marks (a 3-code-point cluster NFC keeps) + b → 79 a's (the cluster isn't split)", () => {
    const input = "a".repeat(79) + `x${ACUTE}${CIRCUMFLEX}` + "b";
    expect(codePoints(input.normalize("NFC"))).toBe(83);

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(79));
    expectShapedFrom(input, result);
  });

  it("TP-6.50 (h): 77 a's + a 5-code-point ZWJ family + b → 77 a's (the cluster isn't split)", () => {
    const input = "a".repeat(77) + FAMILY + "b";

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(77));
    expectShapedFrom(input, result);
  });

  it("TP-6.50 (i): 79 a's + a space + bbbb → 79 a's (the cut's trailing space trimmed)", () => {
    const input = "a".repeat(79) + " " + "bbbb";

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(79));
    expectShapedFrom(input, result);
  });

  it("TP-6.50 (j): one grapheme cluster of 101 code points (a + 100 combining marks) → null", () => {
    expect(suggestDisplayName("a" + ACUTE.repeat(100))).toBeNull();
  });

  it("TP-6.50 (k): \"Ali\\u0007\" → passed on unchanged (F-90's control-character rule isn't applied)", () => {
    expect(suggestDisplayName("Ali\u0007")).toBe("Ali\u0007");
  });

  it("TP-6.50x: 79 a's + a no-break space (U+00A0) + bbbb → 79 a's (the cut's trailing non-ASCII space trimmed)", () => {
    const input = "a".repeat(79) + " " + "bbbb";

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(79));
    expectShapedFrom(input, result);
  });

  it('TP-6.50x: "\\u3000\\tMona\\n" → "Mona" (an ideographic space, a tab and a newline trimmed)', () => {
    const input = "　\tMona\n";

    const result = suggestDisplayName(input);

    expect(result).toBe("Mona");
    expectShapedFrom(input, result);
  });

  it("TP-6.50x: only non-ASCII whitespace (U+00A0, U+3000, U+2028) → null", () => {
    expect(suggestDisplayName(" 　 ")).toBeNull();
  });

  it("TP-6.50 (l): 79 a's + a decomposed é (81 code points before NFC, 80 after) → 79 a's + U+00E9", () => {
    const input = "a".repeat(79) + E_DECOMPOSED;
    expect(codePoints(input)).toBe(81);

    const result = suggestDisplayName(input);

    expect(result).toBe("a".repeat(79) + "\u00E9");
    expectShapedFrom(input, result);
  });
});
