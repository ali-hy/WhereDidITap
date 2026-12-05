// F-158: the page behind the emailed reset link: a new password, and a code when two-step is on.
import { Link, useNavigate } from "@tanstack/solid-router";
import { createEffect, createSignal, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError } from "../../api/errors.js";
import { messages } from "../../i18n/messages.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button } from "../../ui/Button.js";
import { PasswordField } from "../../ui/PasswordField.js";
import { RateLimitNotice, createRateLimitGate } from "../../ui/RateLimitNotice.js";
import { SignedOutColumn } from "../../ui/SignedOutColumn.js";
import { setDocumentTitle } from "../../ui/a11y.js";
import { FormErrorSummary } from "../../ui/forms.js";
import { showToast } from "../../ui/Toaster.js";
import { TwoStepForm, type TwoStepResult, type TwoStepValue } from "../components/TwoStepForm.js";
import { identityErrorMessage } from "../errorMessages.js";
import { identityMessages as m } from "../messages.js";
import { SLOT, splitAtSlot } from "../slotText.js";
import { newPasswordProblem, weakPasswordMessage } from "../passwordRules.js";
import { readFragmentToken } from "../session/fragment.js";
import { useSession } from "../session/SessionProvider.js";
import { requestNewCodes } from "../settings/newCodesIntent.js";

const PASSWORD_ID = "reset-password";

const STORE_KEY = "budmon.reset";
const KEEP_MS = 30 * 60 * 1000;
const TOKEN_PATTERN = /^bmp_[A-Za-z0-9_-]{43}$/;

/** The token kept for this tab (reloads), for 30 minutes. */
function loadStoredToken(): string | null {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (raw === null) return null;
    const { t, at } = JSON.parse(raw) as { t?: unknown; at?: unknown };
    if (
      typeof t === "string" &&
      typeof at === "number" &&
      Date.now() - at < KEEP_MS &&
      TOKEN_PATTERN.test(t)
    ) {
      return t;
    }
    sessionStorage.removeItem(STORE_KEY);
  } catch {
    // Unreadable storage: the token stays in component state only.
  }
  return null;
}

function storeToken(token: string): void {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ t: token, at: Date.now() }));
  } catch {
    // Blocked storage: a reload loses the token.
  }
}

function clearStoredToken(): void {
  try {
    sessionStorage.removeItem(STORE_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** The fragment's token when valid (and stored), else the stored one; null when none is usable. */
function resolveToken(): string | null {
  const fragment = readFragmentToken("t");
  if (fragment === null) return loadStoredToken();
  if (!TOKEN_PATTERN.test(fragment)) return null;
  storeToken(fragment);
  return fragment;
}

type State =
  | { kind: "checking" }
  | { kind: "signedInAsOther" }
  | { kind: "ready"; twoStepRequired: boolean }
  | { kind: "invalid"; tooManyCodes: boolean }
  | { kind: "failed" };

export function ResetPasswordPage(): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const session = useSession();
  const navigate = useNavigate();
  const gate = createRateLimitGate();

  // The fragment is cleared as it is read; the token is kept here and in this tab's storage.
  let token: string | null = null;
  // Set by a submit or Retry: the next settled state moves focus to its heading.
  let focusPending = false;
  // Each run (load, hashchange, Retry, preview after sign-out) takes a number; older answers are dropped.
  let sequence = 0;
  const [state, setState] = createSignal<State>({ kind: "checking" });
  const [password, setPassword] = createSignal("");
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [summary, setSummary] = createSignal<{ text: string }[]>([]);
  const [busy, setBusy] = createSignal(false);

  createEffect(() => {
    setDocumentTitle(t(state().kind === "invalid" ? m.resetTitle : m.resetNewTitle), t);
  });

  createEffect(
    on(
      () => state().kind,
      (kind) => {
        if (!focusPending || kind === "checking") return;
        focusPending = false;
        focusHeading();
      },
      { defer: true },
    ),
  );

  const focusHeading = (): void => {
    setTimeout(() => document.querySelector<HTMLElement>("main h1")?.focus(), 0);
  };

  /** Previews the current token for run `mine`; `focus` moves focus to the settled state's heading. */
  const preview = async (mine: number, focus = false): Promise<void> => {
    const settle = (next: State): void => {
      setState(next);
      if (focus) focusHeading();
    };
    setState({ kind: "checking" });
    if (token === null) {
      clearStoredToken();
      settle({ kind: "invalid", tooManyCodes: false });
      return;
    }
    const status = await session.ready();
    if (mine !== sequence) return;
    if (status === "signed_in") {
      settle({ kind: "signedInAsOther" });
      return;
    }
    try {
      const result = await api.auth.previewReset({ token });
      if (mine !== sequence) return;
      settle({ kind: "ready", twoStepRequired: result.twoStepRequired });
    } catch (err) {
      if (mine !== sequence) return;
      const app = toAppError(err);
      if (app.kind === "defined" && app.key === "RESET_LINK_INVALID") {
        clearStoredToken();
        settle({ kind: "invalid", tooManyCodes: false });
        return;
      }
      const { descriptor, values } = identityErrorMessage(app, "read");
      setSummary([{ text: t(descriptor, values) }]);
      settle({ kind: "failed" });
    }
  };
  onMount(() => {
    sequence += 1;
    token = resolveToken();
    void preview(sequence);

    // A link pasted into this tab changes only the fragment.
    const onHashChange = (): void => {
      if (!new URLSearchParams(location.hash.slice(1)).has("t")) return;
      // During a save the link is only stripped.
      if (busy()) {
        readFragmentToken("t");
        return;
      }
      sequence += 1;
      token = resolveToken();
      setPassword("");
      setError(undefined);
      setSummary([]);
      void preview(sequence, true);
    };
    window.addEventListener("hashchange", onHashChange);
    onCleanup(() => {
      window.removeEventListener("hashchange", onHashChange);
    });
  });

  /** Ends the visitor's session without leaving the page, then previews the same link. */
  const signOutAndContinue = async (): Promise<void> => {
    setSummary([]);
    try {
      await session.signOut({ navigate: false });
    } catch (err) {
      const { descriptor, values } = identityErrorMessage(toAppError(err), "mutation");
      setSummary([{ text: t(descriptor, values) }]);
      return;
    }
    focusPending = true;
    sequence += 1;
    await preview(sequence);
    focusPending = false;
  };

  const signedInParts = (): [string, string] =>
    splitAtSlot(t(m.resetSignedInAsOther, { email: SLOT }));

  /** Sends the new password (and the code); a string result is shown on the code field. */
  const save = async (factor: TwoStepValue): Promise<TwoStepResult> => {
    setSummary([]);
    if (busy() || token === null) return;
    const found = newPasswordProblem(password());
    if (found !== undefined) {
      setError(t(found));
      document.getElementById(PASSWORD_ID)?.focus();
      return;
    }
    setError(undefined);
    if (factor.code !== undefined && gate.blockedFor() > 0) return;
    focusPending = true;
    setBusy(true);
    try {
      const result = await api.auth.resetPassword({
        token,
        newPassword: password(),
        ...factor,
        tokenDelivery: "cookie",
      });
      token = null;
      clearStoredToken();
      await session.markSignedIn();
      await navigate({ href: "/" });
      showToast({ tone: "success", message: t(m.resetDone) });
      const left = result.status === "signed_in" ? result.recoveryCodesLeft : null;
      if (typeof left === "number") {
        // As the two-step sign-in's prompt: 3 or fewer left keeps the toast, with an action.
        const low = left <= 3;
        showToast({
          tone: "info",
          message: t(m.twostepRecoveryLeft, { n: left }),
          ...(low
            ? {
                persistent: true,
                action: {
                  label: t(m.twostepCreateNew),
                  onClick: () => {
                    const id = session.me()?.id;
                    if (id !== undefined) requestNewCodes(id);
                    void navigate({ to: "/settings/security" });
                  },
                },
              }
            : {}),
        });
      }
    } catch (err) {
      const app = toAppError(err);
      if (app.kind === "defined") {
        if (app.key === "RESET_LINK_INVALID") {
          clearStoredToken();
          const reason = (app.data as { reason?: unknown } | undefined)?.reason;
          setState({ kind: "invalid", tooManyCodes: reason === "too_many_codes" });
          return;
        }
        if (app.key === "TWO_STEP_CODE_INVALID") {
          return t(factor.recoveryCode === undefined ? m.twostepCodeWrong : m.twostepRecoveryWrong);
        }
        if (app.key === "PASSWORD_TOO_WEAK") {
          const reason = (app.data as { reason?: unknown } | undefined)?.reason;
          const weak = weakPasswordMessage(reason);
          if (weak !== undefined) {
            setError(t(weak));
            document.getElementById(PASSWORD_ID)?.focus();
            return;
          }
        }
        if (app.key === "RATE_LIMITED") {
          const seconds = (app.data as { retryAfterSeconds?: unknown } | undefined)
            ?.retryAfterSeconds;
          gate.block(typeof seconds === "number" ? seconds : undefined);
          return;
        }
      }
      const { descriptor, values } = identityErrorMessage(app, "mutation");
      setSummary([{ text: t(descriptor, values) }]);
    } finally {
      focusPending = false;
      setBusy(false);
    }
  };

  const invalidState = () => {
    const s = state();
    return s.kind === "invalid" ? s : undefined;
  };
  const readyState = () => {
    const s = state();
    return s.kind === "ready" ? s : undefined;
  };

  const passwordField = (): JSX.Element => (
    <PasswordField
      id={PASSWORD_ID}
      label={t(m.passwordNew)}
      hint={t(m.setupPasswordHint)}
      autocomplete="new-password"
      value={password()}
      readonly={busy()}
      onInput={(v) => {
        setPassword(v);
        if (error() !== undefined) {
          const found = newPasswordProblem(v);
          setError(found === undefined ? undefined : t(found));
        }
      }}
      error={error()}
    />
  );

  return (
    <SignedOutColumn>
      <Show when={state().kind === "checking"}>
        <div aria-busy="true">
          <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
            {t(m.resetNewTitle)}
          </h1>
        </div>
      </Show>
      <Show when={state().kind === "signedInAsOther"}>
        <div class="flex flex-col gap-4">
          <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
            {t(m.resetNewTitle)}
          </h1>
          <FormErrorSummary messages={summary()} />
          <p class="text-fg [overflow-wrap:anywhere]">
            {signedInParts()[0]}
            <bdi dir="ltr">{session.me()?.email ?? ""}</bdi>
            {signedInParts()[1]}
          </p>
          <div data-button-row>
            <Button variant="primary" fullWidth onClick={() => void signOutAndContinue()}>
              {t(m.inviteSignOutContinue)}
            </Button>
          </div>
        </div>
      </Show>
      <Show when={state().kind === "failed"}>
        <div class="flex flex-col gap-4">
          <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
            {t(m.resetNewTitle)}
          </h1>
          <FormErrorSummary messages={summary()} />
          <div data-button-row>
            <Button
              variant="secondary"
              onClick={() => {
                focusPending = true;
                sequence += 1;
                void preview(sequence).finally(() => {
                  focusPending = false;
                });
              }}
            >
              {t(messages.errorFallbackRetry)}
            </Button>
          </div>
        </div>
      </Show>
      <Show when={invalidState()}>
        {(invalid) => (
          <div class="flex flex-col gap-4">
            <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
              {t(m.resetTitle)}
            </h1>
            <p class="text-fg">
              {t(invalid().tooManyCodes ? m.resetTooManyCodes : m.resetInvalid)}
            </p>
            <p>
              <Link to="/forgot-password">{t(m.resetRequestNew)}</Link>
            </p>
          </div>
        )}
      </Show>
      <Show when={readyState()}>
        {(ready) => (
          <div class="flex flex-col gap-4">
            <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
              {t(m.resetNewTitle)}
            </h1>
            <FormErrorSummary messages={summary()} />
            <RateLimitNotice secondsLeft={gate.blockedFor()} />
            <Show
              when={ready().twoStepRequired}
              fallback={
                <form
                  class="flex flex-col gap-4"
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (gate.blockedFor() > 0) return;
                    void save({});
                  }}
                >
                  {passwordField()}
                  <div data-button-row>
                    <Button
                      variant="primary"
                      type="submit"
                      fullWidth
                      busy={busy()}
                      disabled={gate.blockedFor() > 0}
                    >
                      {t(m.resetSave)}
                    </Button>
                  </div>
                </form>
              }
            >
              <div class="flex flex-col gap-4">
                {passwordField()}
                <TwoStepForm
                  onSubmit={save}
                  allowRecovery
                  busy={busy()}
                  codeLabel={m.confirmCode}
                  submitLabel={m.resetSave}
                />
              </div>
            </Show>
          </div>
        )}
      </Show>
    </SignedOutColumn>
  );
}
