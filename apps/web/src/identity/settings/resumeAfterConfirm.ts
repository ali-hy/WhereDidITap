// F-177: the tab's one pending "reopen after the Google step-up" intent, in sessionStorage.
// Never in the URL and never a typed value; single use, for the same user, within 10 minutes.

export const RESUME_KEY = "budmon.resumeAfterConfirm";
export const RESUME_TTL_MS = 600_000;

export type ResumeAction = "add_password";

const ACTIONS: readonly string[] = ["add_password"] satisfies ResumeAction[];

/** Keeps the pending action for `userId`, replacing any earlier one. Never throws. */
export function rememberResume(action: ResumeAction, userId: string): void {
  try {
    sessionStorage.setItem(RESUME_KEY, JSON.stringify({ action, userId, at: Date.now() }));
  } catch {
    // Blocked storage: nothing reopens.
  }
}

/** Drops the pending action. Never throws. */
export function clearResume(): void {
  try {
    sessionStorage.removeItem(RESUME_KEY);
  } catch {
    // Nothing to remove.
  }
}

/**
 * True once, when the stored action matches, for the same user, and is fresh.
 * Removes the key, except a fresh valid intent for another action stays.
 */
export function takeResume(action: ResumeAction, userId: string | undefined): boolean {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(RESUME_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = null;
  }
  const stored =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const valid =
    typeof stored.action === "string" &&
    ACTIONS.includes(stored.action) &&
    typeof stored.userId === "string" &&
    typeof stored.at === "number";
  const age = valid ? Date.now() - (stored.at as number) : -1;
  const fresh = age >= 0 && age < RESUME_TTL_MS;
  if (valid && fresh && stored.action !== action) return false;
  // Single use: if the key can't be removed, nothing resumes.
  try {
    sessionStorage.removeItem(RESUME_KEY);
  } catch {
    return false;
  }
  return valid && fresh && userId !== undefined && stored.userId === userId;
}
