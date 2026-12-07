/** Marks where an email goes, so a translated sentence can be split around a `<bdi>`. */
export const SLOT = "\u0000";

/** Splits a sentence translated with `SLOT` as the email, dropping only the marks next to the slot. */
export const splitAtSlot = (sentence: string): [string, string] => {
  const [before = "", after = ""] = sentence.replace(/\u2068?\u0000\u2069?/, SLOT).split(SLOT);
  return [before, after];
};
