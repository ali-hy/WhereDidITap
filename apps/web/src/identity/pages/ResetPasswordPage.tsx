// F-158: the page behind the emailed reset link: a new password, and a code when two-step is on.
import { useNavigate } from "@tanstack/solid-router";
import { createEffect, createSignal, onMount, Show, type JSX } from "solid-js";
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
import { newPasswordProblem, weakPasswordMessage } from "../passwordRules.js";
import { readFragmentToken } from "../session/fragment.js";
import { useSession } from "../session/SessionProvider.js";
import { requestNewCodes } from "../settings/newCodesIntent.js";

const PASSWORD_ID = "reset-password";

type State =
  | { kind: "checking" }
  | { kind: "ready"; twoStepRequired: boolean }
  | { kind: "invalid"; tooManyCodes: boolean }
  | { kind: "failed" };

export function ResetPasswordPage(): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const session = useSession();
  const navigate = useNavigate();
  const gate = createRateLimitGate();

  // The token lives in this variable only; the fragment is cleared as it is read.
  let token: string | null = null;
  const [state, setState] = createSignal<State>({ kind: "checking" });
  const [password, setPassword] = createSignal("");
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [summary, setSummary] = createSignal<{ text: string }[]>([]);
  const [busy, setBusy] = createSignal(false);

  createEffect(() => {
    setDocumentTitle(t(state().kind === "invalid" ? m.resetTitle : m.resetNewTitle), t);
  });

  const preview = async (): Promise<void> => {
    setState({ kind: "checking" });
    if (token === null) {
      setState({ kind: "invalid", tooManyCodes: false });
      return;
    }
    try {
      const result = await api.auth.previewReset({ token });
      setState({ kind: "ready", twoStepRequired: result.twoStepRequired });
    } catch (err) {
      const app = toAppError(err);
      if (app.kind === "defined" && app.key === "RESET_LINK_INVALID") {
        setState({ kind: "invalid", tooManyCodes: false });
        return;
      }
      const { descriptor, values } = identityErrorMessage(app, "read");
      setSummary([{ text: t(descriptor, values) }]);
      setState({ kind: "failed" });
    }
  };
  onMount(() => {
    token = readFragmentToken("t");
    void preview();
  });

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
    setBusy(true);
    try {
      const result = await api.auth.resetPassword({
        token,
        newPassword: password(),
        ...factor,
        tokenDelivery: "cookie",
      });
      token = null;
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
          const reason = (app.data as { reason?: unknown } | undefined)?.reason;
          setState({ kind: "invalid", tooManyCodes: reason === "too_many_codes" });
          return;
        }
        if (app.key === "TWO_STEP_CODE_INVALID") return t(m.twostepCodeWrong);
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
      <Show when={state().kind === "failed"}>
        <div class="flex flex-col gap-4">
          <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
            {t(m.resetNewTitle)}
          </h1>
          <FormErrorSummary messages={summary()} />
          <div data-button-row>
            <Button variant="secondary" onClick={() => void preview()}>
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
              <a href="/forgot-password">{t(m.resetRequestNew)}</a>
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
