// F-161, F-159: the Google sign-up ticket held in memory between the return page and set-up.
import { createSignal } from "solid-js";

export type GoogleSignUp = { ticket: string; googleEmail: string; suggestedName: string };

const [signUp, setSignUp] = createSignal<GoogleSignUp | null>(null);

/** The pending Google sign-up, if any. */
export const googleSignUp = signUp;

/** Keeps the ticket for set-up; null drops it. */
export function setGoogleSignUp(value: GoogleSignUp | null): void {
  setSignUp(value);
}
