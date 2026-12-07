// F-164: S-10's password section: when it was last changed and the change dialog (J-17), or
// Add a password (J-18) for a user without one.
import * as Dialog from "@kobalte/core/dialog";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import {
  createSignal,
  Match,
  on,
  onMount,
  createEffect,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError } from "../../api/errors.js";
import { messages } from "../../i18n/messages.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button } from "../../ui/Button.js";
import { PasswordField } from "../../ui/PasswordField.js";
import { Skeleton } from "../../ui/Skeleton.js";
import { showToast } from "../../ui/Toaster.js";
import { FormErrorSummary } from "../../ui/forms.js";
import { requestConfirmation, withConfirmation } from "../components/ConfirmItsYou.js";
import { identityErrorMessage } from "../errorMessages.js";
import { identityMessages as m } from "../messages.js";
import { newPasswordProblem, weakPasswordMessage } from "../passwordRules.js";
import { useSession } from "../session/SessionProvider.js";
import { clearResume, rememberResume, takeResume } from "./resumeAfterConfirm.js";

const OVERLAY = "fixed inset-0 bg-fg/40";
const CONTENT =
  "w-full max-w-[26.25rem] rounded-card border border-line bg-surface-raised p-6 shadow-overlay";
const FIELD_ID = "change-password-new";
const ADD_FIELD_ID = "add-password-new";

const [addRequests, setAddRequests] = createSignal(0);

/** Asks the password section to start Add a password (the Google section's own button). */
export function requestAddPassword(): void {
  setAddRequests((n) => n + 1);
}

export function PasswordSection(): JSX.Element {
  const { t, locale } = useI18n();
  const api = useApi();
  const queryClient = useQueryClient();
  const session = useSession();
  // Shown from a recent `me` (stale after 30 s, §8.1); the step-up's fresh read doesn't touch it.
  const status = createQuery(() => ({
    queryKey: ["security", "password"],
    queryFn: () =>
      queryClient.query({
        queryKey: ["me"],
        queryFn: () => api.me.get(),
        staleTime: 30_000,
        retry: false,
      }),
    retry: false,
    staleTime: 0,
  }));

  const [open, setOpen] = createSignal(false);
  const [opening, setOpening] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [password, setPassword] = createSignal("");
  const [signOutOthers, setSignOutOthers] = createSignal(true);
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [summary, setSummary] = createSignal<{ text: string }[]>([]);
  const [addOpen, setAddOpen] = createSignal(false);
  const [addOpening, setAddOpening] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [addPassword, setAddPassword] = createSignal("");
  const [addError, setAddError] = createSignal<string | undefined>(undefined);
  const [addSummary, setAddSummary] = createSignal<{ text: string }[]>([]);
  // The button that opened the dialog; focus goes back to it on close.
  let opener: HTMLElement | undefined;
  // The section's own Add a password button, where focus returns after a resumed dialog.
  let addButton: HTMLElement | undefined;

  const restoreFocus = (e: Event): void => {
    e.preventDefault();
    (opener?.isConnected === true
      ? opener
      : addButton?.isConnected === true
        ? addButton
        : document.getElementById("security-password-title")
    )?.focus();
  };

  const failToast = (e: unknown, operation: "read" | "mutation"): void => {
    const { descriptor, values } = identityErrorMessage(toAppError(e), operation);
    showToast({ tone: "error", message: t(descriptor, values) });
  };

  /** Step-up first (J-17), from a fresh read of `me`; then the form. */
  const begin = async (): Promise<void> => {
    if (opening()) return;
    setOpening(true);
    try {
      const me = await queryClient.query({
        queryKey: ["me"],
        queryFn: () => api.me.get(),
        staleTime: 0,
      });
      if (!me.hasPassword) {
        await queryClient.invalidateQueries({ queryKey: ["security", "password"] });
        return;
      }
      if (me.confirmedUntil === null) {
        const confirmed = await requestConfirmation(me.twoStep.enabled ? "two_step" : "password");
        if (!confirmed) return;
      }
      setPassword("");
      setSignOutOthers(true);
      setError(undefined);
      setSummary([]);
      setOpen(true);
    } catch (e) {
      failToast(e, "read");
    } finally {
      setOpening(false);
    }
  };

  /** Step-up first (J-18): a Google-only user confirms with Google and taps again. */
  const beginAdd = async (): Promise<void> => {
    if (addOpening()) return;
    setAddOpening(true);
    try {
      const me = await queryClient.query({
        queryKey: ["me"],
        queryFn: () => api.me.get(),
        staleTime: 0,
      });
      if (me.hasPassword) {
        await queryClient.invalidateQueries({ queryKey: ["security", "password"] });
        return;
      }
      if (me.confirmedUntil === null) {
        const factor = me.twoStep.enabled ? "two_step" : "google";
        if (factor === "google") rememberResume("add_password", me.id);
        const confirmed = await requestConfirmation(factor);
        if (!confirmed) {
          clearResume();
          return;
        }
      }
      setAddPassword("");
      setAddError(undefined);
      setAddSummary([]);
      setAddOpen(true);
    } catch (e) {
      failToast(e, "read");
    } finally {
      setAddOpening(false);
    }
  };

  /** Back from a Google step-up: reopens the empty add form only if the step-up still stands. */
  const resumeAdd = async (): Promise<void> => {
    if (addOpening()) return;
    setAddOpening(true);
    try {
      const me = await queryClient.query({
        queryKey: ["me"],
        queryFn: () => api.me.get(),
        staleTime: 0,
      });
      if (me.hasPassword) {
        await queryClient.invalidateQueries({ queryKey: ["security", "password"] });
        return;
      }
      if (me.confirmedUntil === null) return;
      setAddPassword("");
      setAddError(undefined);
      setAddSummary([]);
      setAddOpen(true);
    } catch (e) {
      failToast(e, "read");
    } finally {
      setAddOpening(false);
    }
  };

  onMount(() => {
    if (takeResume("add_password", session.me()?.id)) void resumeAdd();
  });

  createEffect(
    on(
      addRequests,
      () => {
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        void beginAdd();
      },
      { defer: true },
    ),
  );

  const saveAdd = async (e: SubmitEvent): Promise<void> => {
    e.preventDefault();
    if (adding()) return;
    setAddSummary([]);
    const found = newPasswordProblem(addPassword());
    if (found !== undefined) {
      setAddError(t(found));
      document.getElementById(ADD_FIELD_ID)?.focus();
      return;
    }
    setAddError(undefined);
    setAdding(true);
    try {
      const result = await withConfirmation(() =>
        api.me.addPassword({ newPassword: addPassword() }),
      );
      if (result === undefined) return;
      await finishAdd(true);
    } catch (err) {
      const app = toAppError(err);
      if (app.kind === "defined") {
        if (app.key === "PASSWORD_TOO_WEAK") {
          const weak = weakPasswordMessage((app.data as { reason?: unknown } | undefined)?.reason);
          if (weak !== undefined) {
            setAddError(t(weak));
            document.getElementById(ADD_FIELD_ID)?.focus();
            return;
          }
        }
        if (app.key === "PASSWORD_ALREADY_SET") {
          await finishAdd(false);
          return;
        }
      }
      const { descriptor, values } = identityErrorMessage(app, "mutation");
      setAddSummary([{ text: t(descriptor, values) }]);
    } finally {
      setAdding(false);
    }
  };

  /** Closes the add dialog and re-reads what depends on the password; `toast` on success. */
  const finishAdd = async (toast: boolean): Promise<void> => {
    setAddOpen(false);
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["security", "password"] }),
      queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    ]);
    // Add a password is gone now; focus goes to the section's heading.
    document.getElementById("security-password-title")?.focus();
    if (toast) showToast({ tone: "success", message: t(m.passwordAdded) });
  };

  const save = async (e: SubmitEvent): Promise<void> => {
    e.preventDefault();
    if (saving()) return;
    setSummary([]);
    const found = newPasswordProblem(password());
    if (found !== undefined) {
      setError(t(found));
      document.getElementById(FIELD_ID)?.focus();
      return;
    }
    setError(undefined);
    const sendOthers = signOutOthers();
    setSaving(true);
    try {
      // A step-up that lapsed while typing reopens its dialog, then this is sent again as typed.
      const result = await withConfirmation(() =>
        api.me.changePassword({ newPassword: password(), signOutOthers: sendOthers }),
      );
      if (result === undefined) return;
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["security", "password"] }),
        queryClient.invalidateQueries({ queryKey: ["sessions"] }),
      ]);
      showToast({
        tone: "success",
        message: t(sendOthers ? m.passwordChangedOthers : m.passwordChanged),
      });
    } catch (err) {
      const app = toAppError(err);
      if (app.kind === "defined") {
        if (app.key === "PASSWORD_TOO_WEAK") {
          const weak = weakPasswordMessage((app.data as { reason?: unknown } | undefined)?.reason);
          if (weak !== undefined) {
            setError(t(weak));
            document.getElementById(FIELD_ID)?.focus();
            return;
          }
        }
        if (app.key === "PASSWORD_REUSED") {
          setError(t(m.passwordReused));
          document.getElementById(FIELD_ID)?.focus();
          return;
        }
        if (app.key === "PASSWORD_REQUIRED") {
          setOpen(false);
          await queryClient.invalidateQueries({ queryKey: ["me"] });
          await queryClient.invalidateQueries({ queryKey: ["security", "password"] });
          return;
        }
      }
      const { descriptor, values } = identityErrorMessage(app, "mutation");
      setSummary([{ text: t(descriptor, values) }]);
    } finally {
      setSaving(false);
    }
  };

  const lastChanged = (iso: string, timeZone: string): string =>
    t(m.passwordLastChanged, {
      date: new Intl.DateTimeFormat(locale(), { dateStyle: "long", timeZone }).format(
        new Date(iso),
      ),
    });

  const statusLoading = (
    <div class="mt-4">
      <Skeleton rows={1} shape="row" />
    </div>
  );

  return (
    <section
      class="mt-6"
      aria-labelledby="security-password-title"
      aria-busy={status.isPending ? "true" : undefined}
    >
      <h2 id="security-password-title" tabindex="-1" class="text-lg font-semibold text-fg">
        {t(m.passwordTitle)}
      </h2>
      <Suspense fallback={statusLoading}>
        <Switch>
          <Match when={status.isPending}>{statusLoading}</Match>
          <Match when={status.isError}>
            <p class="mt-4 text-fg">
              {(() => {
                const { descriptor, values } = identityErrorMessage(
                  toAppError(status.error),
                  "read",
                );
                return t(descriptor, values);
              })()}
            </p>
            <div class="mt-4">
              <Button variant="secondary" onClick={() => void status.refetch()}>
                {t(messages.errorFallbackRetry)}
              </Button>
            </div>
          </Match>
          <Match when={status.data}>
            {(me) => (
              <div class="mt-3 flex flex-col gap-3">
                <Show
                  when={me().hasPassword}
                  fallback={
                    <>
                      <p class="text-fg">{t(m.passwordNone)}</p>
                      <div data-button-row>
                        <Button
                          variant="secondary"
                          busy={addOpening()}
                          ref={(el) => {
                            addButton = el;
                          }}
                          onClick={(e) => {
                            opener = e.currentTarget as HTMLElement;
                            void beginAdd();
                          }}
                        >
                          {t(m.passwordAdd)}
                        </Button>
                      </div>
                    </>
                  }
                >
                  <Show when={me().passwordUpdatedAt}>
                    {(at) => <p class="text-fg-muted">{lastChanged(at(), me().timeZone)}</p>}
                  </Show>
                  <div data-button-row>
                    <Button
                      variant="secondary"
                      busy={opening()}
                      onClick={(e) => {
                        opener = e.currentTarget as HTMLElement;
                        void begin();
                      }}
                    >
                      {t(m.passwordChange)}
                    </Button>
                  </div>
                </Show>
              </div>
            )}
          </Match>
        </Switch>
      </Suspense>

      <Dialog.Root
        open={open()}
        onOpenChange={(next) => {
          if (!next && saving()) return;
          setOpen(next);
        }}
        modal
      >
        <Dialog.Portal>
          <Dialog.Overlay class={OVERLAY} />
          <div class="fixed inset-0 z-10 flex items-center justify-center p-4">
            <Dialog.Content class={CONTENT} onCloseAutoFocus={restoreFocus}>
              <form class="flex flex-col gap-4" noValidate onSubmit={(e) => void save(e)}>
                <Dialog.Title class="text-2xl font-semibold text-fg">
                  {t(m.passwordChange)}
                </Dialog.Title>
                <FormErrorSummary messages={summary()} />
                <PasswordField
                  id={FIELD_ID}
                  label={t(m.passwordNew)}
                  hint={t(m.setupPasswordHint)}
                  autocomplete="new-password"
                  value={password()}
                  readonly={saving()}
                  onInput={(v) => {
                    setPassword(v);
                    if (error() !== undefined) {
                      const found = newPasswordProblem(v);
                      setError(found === undefined ? undefined : t(found));
                    }
                  }}
                  error={error()}
                />
                <label class="flex items-center gap-2 text-fg">
                  <input
                    type="checkbox"
                    class="size-5"
                    checked={signOutOthers()}
                    disabled={saving()}
                    onChange={(e) => {
                      setSignOutOthers(e.currentTarget.checked);
                    }}
                  />
                  {t(m.passwordSignOutOthers)}
                </label>
                <div class="flex gap-2" data-button-row>
                  <Button variant="primary" type="submit" busy={saving()}>
                    {t(m.passwordSave)}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={saving()}
                    onClick={() => {
                      setOpen(false);
                    }}
                  >
                    {t(m.confirmCancel)}
                  </Button>
                </div>
              </form>
            </Dialog.Content>
          </div>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={addOpen()}
        onOpenChange={(next) => {
          if (!next && adding()) return;
          setAddOpen(next);
        }}
        modal
      >
        <Dialog.Portal>
          <Dialog.Overlay class={OVERLAY} />
          <div class="fixed inset-0 z-10 flex items-center justify-center p-4">
            <Dialog.Content class={CONTENT} onCloseAutoFocus={restoreFocus}>
              <form class="flex flex-col gap-4" noValidate onSubmit={(e) => void saveAdd(e)}>
                <Dialog.Title class="text-2xl font-semibold text-fg">
                  {t(m.passwordAdd)}
                </Dialog.Title>
                <FormErrorSummary messages={addSummary()} />
                <PasswordField
                  id={ADD_FIELD_ID}
                  label={t(m.passwordNew)}
                  hint={t(m.setupPasswordHint)}
                  autocomplete="new-password"
                  value={addPassword()}
                  readonly={adding()}
                  onInput={(v) => {
                    setAddPassword(v);
                    if (addError() !== undefined) {
                      const found = newPasswordProblem(v);
                      setAddError(found === undefined ? undefined : t(found));
                    }
                  }}
                  error={addError()}
                />
                <div class="flex gap-2" data-button-row>
                  <Button variant="primary" type="submit" busy={adding()}>
                    {t(m.passwordSave)}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={adding()}
                    onClick={() => {
                      setAddOpen(false);
                    }}
                  >
                    {t(m.confirmCancel)}
                  </Button>
                </div>
              </form>
            </Dialog.Content>
          </div>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
