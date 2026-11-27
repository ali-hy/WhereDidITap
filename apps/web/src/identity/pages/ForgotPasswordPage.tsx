// F-157: Forgot password: the email form, then the "check your email" state with a resend timer.
import { useSearch } from "@tanstack/solid-router";
import { createEffect, createSignal, on, onCleanup, Show, type JSX } from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError } from "../../api/errors.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button } from "../../ui/Button.js";
import { RateLimitNotice, createRateLimitGate } from "../../ui/RateLimitNotice.js";
import { SignedOutColumn } from "../../ui/SignedOutColumn.js";
import { TextField } from "../../ui/TextField.js";
import { setDocumentTitle } from "../../ui/a11y.js";
import { FormErrorSummary } from "../../ui/forms.js";
import { identityErrorMessage } from "../errorMessages.js";
import { identityMessages as m } from "../messages.js";

const EMAIL_ID = "forgot-email";
const COUNTDOWN_ID = "forgot-resend-in";
const RESEND_AFTER_MS = 60_000;
/** Marks where the address goes, so the catalog's sentence can be split around a `<bdi>`. */
const SLOT = "\u0000";

export function ForgotPasswordPage(): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const search: () => { email?: unknown } = useSearch({ strict: false });
  const gate = createRateLimitGate();

  const initial = search().email;
  const [email, setEmail] = createSignal(typeof initial === "string" ? initial : "");
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [summary, setSummary] = createSignal<{ text: string }[]>([]);
  const [busy, setBusy] = createSignal(false);
  // The address the link was sent to; set once a request succeeds.
  const [sentTo, setSentTo] = createSignal<string | null>(null);
  const [left, setLeft] = createSignal(0);

  let heading: HTMLHeadingElement | undefined;
  let sentAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopTimer = (): void => {
    clearInterval(timer);
    timer = undefined;
  };
  onCleanup(stopTimer);

  const tick = (): void => {
    const remaining = Math.max(
      0,
      Math.ceil((RESEND_AFTER_MS - (performance.now() - sentAt)) / 1000),
    );
    setLeft(remaining);
    if (remaining === 0) stopTimer();
  };
  const startCountdown = (): void => {
    stopTimer();
    sentAt = performance.now();
    tick();
    timer = setInterval(tick, 1000);
  };

  createEffect(() => {
    setDocumentTitle(t(sentTo() === null ? m.resetTitle : m.resetSentTitle), t);
  });
  // The sent state replaces the form in place, so the heading takes focus itself.
  createEffect(
    on(
      () => sentTo() !== null,
      (isSent) => {
        if (isSent) queueMicrotask(() => heading?.focus());
      },
      { defer: true },
    ),
  );

  const problem = (): string | undefined => {
    const value = email().trim();
    if (value === "") return t(m.formEmailRequired);
    return value.includes("@") ? undefined : t(m.formEmailInvalid);
  };

  const send = async (address: string): Promise<void> => {
    setSummary([]);
    if (busy() || gate.blockedFor() > 0) return;
    setBusy(true);
    try {
      await api.auth.requestPasswordReset({ email: address });
      setSentTo(address);
      startCountdown();
    } catch (err) {
      const app = toAppError(err);
      if (app.kind === "defined" && app.key === "RATE_LIMITED") {
        const seconds = (app.data as { retryAfterSeconds?: unknown } | undefined)
          ?.retryAfterSeconds;
        gate.block(typeof seconds === "number" ? seconds : undefined);
        return;
      }
      const { descriptor, values } = identityErrorMessage(app, "mutation");
      setSummary([{ text: t(descriptor, values) }]);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: SubmitEvent): void => {
    e.preventDefault();
    const found = problem();
    setError(found);
    if (found !== undefined) {
      document.getElementById(EMAIL_ID)?.focus();
      return;
    }
    void send(email().trim());
  };

  const sentParts = (): string[] =>
    t(m.resetSent, { email: SLOT }).replace(/[⁨⁩]/g, "").split(SLOT);

  return (
    <SignedOutColumn>
      <Show
        when={sentTo()}
        fallback={
          <form class="flex flex-col gap-4" noValidate onSubmit={submit}>
            <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
              {t(m.resetTitle)}
            </h1>
            <FormErrorSummary messages={summary()} />
            <RateLimitNotice secondsLeft={gate.blockedFor()} />
            <TextField
              id={EMAIL_ID}
              type="email"
              label={t(m.signinEmail)}
              autocomplete="username"
              value={email()}
              readonly={busy()}
              onInput={(v) => {
                setEmail(v);
                if (error() !== undefined) setError(problem());
              }}
              onBlur={() => {
                if (email() !== "") setError(problem());
              }}
              error={error()}
            />
            <div data-button-row>
              <Button
                variant="primary"
                type="submit"
                fullWidth
                busy={busy()}
                disabled={gate.blockedFor() > 0}
              >
                {t(m.resetSubmit)}
              </Button>
            </div>
          </form>
        }
      >
        {(address) => (
          <div class="flex flex-col gap-4">
            <h1
              ref={(el) => {
                heading = el;
              }}
              tabindex="-1"
              class="text-2xl font-semibold text-fg"
            >
              {t(m.resetSentTitle)}
            </h1>
            <p class="text-fg [overflow-wrap:anywhere]">
              {sentParts()[0] ?? ""}
              <bdi dir="ltr">{address()}</bdi>
              {sentParts()[1] ?? ""}
            </p>
            <p class="text-fg-muted">{t(m.resetResend)}</p>
            <FormErrorSummary messages={summary()} />
            <RateLimitNotice secondsLeft={gate.blockedFor()} />
            <div class="flex flex-wrap items-center gap-3" data-button-row>
              <Button
                variant="secondary"
                busy={busy()}
                disabled={left() > 0 || gate.blockedFor() > 0}
                {...(left() > 0 ? { "aria-describedby": COUNTDOWN_ID } : {})}
                onClick={() => void send(address())}
              >
                {t(m.resetResendButton)}
              </Button>
              <Show when={left() > 0}>
                <span id={COUNTDOWN_ID} class="text-fg-muted">
                  {t(m.resetResendIn, { s: left() })}
                </span>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </SignedOutColumn>
  );
}
