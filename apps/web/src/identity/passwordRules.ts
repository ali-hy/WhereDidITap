// §8.1's new-password rules: the client's length rules and the server's reasons as messages.
import type { MessageDescriptor } from "@formatjs/intl";
import { identityMessages as m } from "./messages.js";

const MIN_PASSWORD = 12;
const MAX_PASSWORD = 128;

/** The first client-side problem with a new password (length in code points), or undefined. */
export function newPasswordProblem(password: string): MessageDescriptor | undefined {
  const n = Array.from(password.normalize("NFC")).length;
  if (n < MIN_PASSWORD) return m.passwordTooShort;
  return n > MAX_PASSWORD ? m.passwordTooLong : undefined;
}

/** The message for a PASSWORD_TOO_WEAK reason, or undefined for one this build doesn't know. */
export function weakPasswordMessage(reason: unknown): MessageDescriptor | undefined {
  switch (reason) {
    case "too_short":
      return m.passwordTooShort;
    case "too_long":
      return m.passwordTooLong;
    case "common":
      return m.passwordCommon;
    case "contains_email":
      return m.passwordContainsEmail;
    default:
      return undefined;
  }
}
