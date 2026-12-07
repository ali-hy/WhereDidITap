// F-176: what a Google round trip leaves for the next page: a notice (memory) and a return path.
import type { AppError } from "../api/errors.js";

export type GoogleNotice =
  | { kind: "cancelled" }
  | { kind: "failed" }
  | { kind: "unavailable" }
  | { kind: "error"; error: AppError };

const NOTICE_TTL_MS = 30_000;
const RETURN_TTL_MS = 600_000;
const RETURN_KEY = "budmon.googleReturn";
const DEFAULT_RETURN = "/settings/security";
const RETURN_PATTERN = /^\/[A-Za-z0-9/_-]{0,200}$/;

let held: { notice: GoogleNotice; at: number } | null = null;

/** Keeps `notice` for the next page; replaces any earlier one. */
export function setGoogleNotice(notice: GoogleNotice): void {
  held = { notice, at: performance.now() };
}

/** The held notice, cleared; null when there is none or it is 30 s old or older. */
export function takeGoogleNotice(): GoogleNotice | null {
  const current = held;
  held = null;
  if (current === null || performance.now() - current.at >= NOTICE_TTL_MS) return null;
  return current.notice;
}

/** Remembers where to come back to after Google (session storage; errors ignored). */
export function rememberGoogleReturn(returnTo: string): void {
  try {
    sessionStorage.setItem(RETURN_KEY, JSON.stringify({ returnTo, at: Date.now() }));
  } catch {
    // Storage unavailable: the return falls back to the default.
  }
}

/** The remembered path, removed; the default when missing, malformed or older than 10 minutes. */
export function takeGoogleReturn(): string {
  try {
    const raw = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    if (raw === null) return DEFAULT_RETURN;
    const entry = JSON.parse(raw) as { returnTo?: unknown; at?: unknown };
    const age = typeof entry.at === "number" ? Date.now() - entry.at : -1;
    if (
      typeof entry.returnTo === "string" &&
      RETURN_PATTERN.test(entry.returnTo) &&
      !entry.returnTo.startsWith("//") &&
      age >= 0 &&
      age < RETURN_TTL_MS
    ) {
      return entry.returnTo;
    }
  } catch {
    // Fall through to the default.
  }
  return DEFAULT_RETURN;
}
