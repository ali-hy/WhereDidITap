// F-155, F-159: how a Google notice reads on a page.
import type { MessageDescriptor } from "@formatjs/intl";
import type { GoogleNotice } from "./googleReturn.js";
import { identityErrorMessage } from "./errorMessages.js";
import { identityMessages as m } from "./messages.js";

export type NoticeView =
  | { kind: "status"; descriptor: MessageDescriptor }
  | { kind: "summary"; descriptor: MessageDescriptor; values?: Record<string, string | number> }
  | { kind: "rate_limit"; seconds: number | undefined };

/** `rateLimit: "gate"` hands `RATE_LIMITED` to a rate-limit gate; "text" shows its message. */
export function noticeView(notice: GoogleNotice, rateLimit: "gate" | "text"): NoticeView {
  switch (notice.kind) {
    case "cancelled":
      return { kind: "status", descriptor: m.googleCancelled };
    case "failed":
      return { kind: "summary", descriptor: m.errorGoogleSigninFailed };
    case "unavailable":
      return { kind: "summary", descriptor: m.errorGoogleUnavailable };
    case "error": {
      const e = notice.error;
      if (rateLimit === "gate" && e.kind === "defined" && e.key === "RATE_LIMITED") {
        const seconds = (e.data as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
        return { kind: "rate_limit", seconds: typeof seconds === "number" ? seconds : undefined };
      }
      const { descriptor, values } = identityErrorMessage(e, "read");
      return { kind: "summary", descriptor, ...(values === undefined ? {} : { values }) };
    }
  }
}

/** F-82's `?error=` values on `/sign-in`; anything else shows nothing. */
export function errorParamView(value: unknown): NoticeView | null {
  switch (value) {
    case "cancelled":
      return noticeView({ kind: "cancelled" }, "gate");
    case "google_failed":
      return noticeView({ kind: "failed" }, "gate");
    case "unavailable":
      return noticeView({ kind: "unavailable" }, "gate");
    case "rate_limited":
      return { kind: "rate_limit", seconds: undefined };
    default:
      return null;
  }
}
