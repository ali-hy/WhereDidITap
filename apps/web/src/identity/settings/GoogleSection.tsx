// F-164: S-10's Google section (J-19 connect, J-20 disconnect).
import * as AlertDialog from "@kobalte/core/alert-dialog";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, Match, Show, Suspense, Switch, type JSX } from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError } from "../../api/errors.js";
import { messages } from "../../i18n/messages.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button } from "../../ui/Button.js";
import { Skeleton } from "../../ui/Skeleton.js";
import { showToast } from "../../ui/Toaster.js";
import { FormErrorSummary } from "../../ui/forms.js";
import { useGoogleMethod } from "../components/GoogleButton.js";
import { requestConfirmation, withConfirmation } from "../components/ConfirmItsYou.js";
import { identityErrorMessage } from "../errorMessages.js";
import { rememberGoogleReturn } from "../googleReturn.js";
import { identityMessages as m } from "../messages.js";
import { SLOT, splitAtSlot } from "../slotText.js";
import { requestAddPassword } from "./PasswordSection.js";

const OVERLAY = "fixed inset-0 bg-fg/40";
const CONTENT =
  "w-full max-w-[26.25rem] rounded-card border border-line bg-surface-raised p-6 shadow-overlay";

export function GoogleSection(): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const queryClient = useQueryClient();
  // The same display query as the password section (data is `me`).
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
  const method = useGoogleMethod();

  const [connecting, setConnecting] = createSignal(false);
  const [opening, setOpening] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [summary, setSummary] = createSignal<{ text: string }[]>([]);
  // The button that opened the dialog; focus goes back to it on close.
  let opener: HTMLElement | undefined;

  const failToast = (e: unknown, operation: "read" | "mutation"): void => {
    const { descriptor, values } = identityErrorMessage(toAppError(e), operation);
    showToast({ tone: "error", message: t(descriptor, values) });
  };

  const connect = async (): Promise<void> => {
    if (connecting()) return;
    setConnecting(true);
    try {
      const result = await withConfirmation(() =>
        api.me.googleStart({ intent: "link", returnTo: "/settings/security" }),
      );
      if (result === undefined) {
        setConnecting(false);
        return;
      }
      rememberGoogleReturn("/settings/security");
      // The page leaves for Google; the button stays busy until it does.
      location.assign(result.authorizationUrl);
    } catch (e) {
      setConnecting(false);
      failToast(e, "mutation");
    }
  };

  /** Step-up first (J-20), from a fresh read of `me`; then the confirmation. */
  const begin = async (): Promise<void> => {
    if (opening()) return;
    setOpening(true);
    try {
      const me = await queryClient.query({
        queryKey: ["me"],
        queryFn: () => api.me.get(),
        staleTime: 0,
      });
      if (me.google === null || !me.hasPassword) {
        await queryClient.invalidateQueries({ queryKey: ["security", "password"] });
        return;
      }
      if (me.confirmedUntil === null) {
        const confirmed = await requestConfirmation(me.twoStep.enabled ? "two_step" : "password");
        if (!confirmed) return;
      }
      setSummary([]);
      setOpen(true);
    } catch (e) {
      failToast(e, "read");
    } finally {
      setOpening(false);
    }
  };

  const refresh = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["security", "password"] }),
      queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    ]);
  };

  const disconnect = async (): Promise<void> => {
    if (busy()) return;
    setSummary([]);
    setBusy(true);
    try {
      const result = await withConfirmation(() => api.me.disconnectGoogle({}));
      if (result === undefined) return;
      setOpen(false);
      await refresh();
      showToast({ tone: "success", message: t(m.googleDisconnected) });
      document.getElementById("security-google-title")?.focus();
    } catch (err) {
      const app = toAppError(err);
      if (app.kind === "defined" && (app.key === "NOT_FOUND" || app.key === "PASSWORD_REQUIRED")) {
        setOpen(false);
        await refresh();
        document.getElementById("security-google-title")?.focus();
        return;
      }
      const { descriptor, values } = identityErrorMessage(app, "mutation");
      setSummary([{ text: t(descriptor, values) }]);
    } finally {
      setBusy(false);
    }
  };

  const restoreFocus = (e: Event): void => {
    e.preventDefault();
    // After a disconnect the button is gone and focus went to the heading already.
    if (opener?.isConnected === true) opener.focus();
  };

  const statusLoading = (
    <div class="mt-4">
      <Skeleton rows={1} shape="row" />
    </div>
  );

  return (
    <section
      class="mt-6"
      aria-labelledby="security-google-title"
      aria-busy={status.isPending ? "true" : undefined}
    >
      <h2 id="security-google-title" tabindex="-1" class="text-lg font-semibold text-fg">
        {t(m.googleSection)}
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
                  when={me().google}
                  fallback={
                    <>
                      <p class="text-fg">{t(m.googleNotConnected)}</p>
                      <Show when={method() !== undefined && method() !== "unavailable"}>
                        <div data-button-row>
                          <Button
                            variant="secondary"
                            icon="google"
                            busy={connecting()}
                            onClick={() => void connect()}
                          >
                            {t(m.googleConnect)}
                          </Button>
                        </div>
                        <Show when={method() === "this_computer_only"}>
                          <p class="text-sm text-fg-muted">{t(m.googleThisComputerOnly)}</p>
                        </Show>
                      </Show>
                    </>
                  }
                >
                  {(google) => (
                    <>
                      <p class="text-fg [overflow-wrap:anywhere]">
                        {(() => {
                          const [before, after] = splitAtSlot(
                            t(m.googleConnectedAs, { email: SLOT }),
                          );
                          return (
                            <>
                              {before}
                              <bdi dir="ltr">{google().email}</bdi>
                              {after}
                            </>
                          );
                        })()}
                      </p>
                      <Show
                        when={me().hasPassword}
                        fallback={
                          <>
                            <p id="security-google-need-password" class="text-fg">
                              {t(m.googleNeedPassword)}
                            </p>
                            <div data-button-row>
                              <Button
                                variant="secondary"
                                aria-describedby="security-google-need-password"
                                onClick={requestAddPassword}
                              >
                                {t(m.passwordAdd)}
                              </Button>
                            </div>
                          </>
                        }
                      >
                        <div data-button-row>
                          <Button
                            variant="secondary"
                            busy={opening()}
                            onClick={(e) => {
                              opener = e.currentTarget as HTMLElement;
                              void begin();
                            }}
                          >
                            {t(m.googleDisconnect)}
                          </Button>
                        </div>
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            )}
          </Match>
        </Switch>
      </Suspense>

      <AlertDialog.Root
        open={open()}
        onOpenChange={(next) => {
          if (!next && busy()) return;
          setOpen(next);
        }}
        modal
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay class={OVERLAY} />
          <div class="fixed inset-0 z-10 flex items-center justify-center p-4">
            <AlertDialog.Content class={CONTENT} onCloseAutoFocus={restoreFocus}>
              <div class="flex flex-col gap-4">
                <AlertDialog.Title class="text-2xl font-semibold text-fg">
                  {t(m.googleSection)}
                </AlertDialog.Title>
                <FormErrorSummary messages={summary()} />
                <AlertDialog.Description class="text-fg">
                  {t(m.googleDisconnectConfirm)}
                </AlertDialog.Description>
                <div class="flex gap-2" data-button-row>
                  <Button variant="primary" busy={busy()} onClick={() => void disconnect()}>
                    {t(m.googleDisconnect)}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy()}
                    onClick={() => {
                      setOpen(false);
                    }}
                  >
                    {t(m.confirmCancel)}
                  </Button>
                </div>
              </div>
            </AlertDialog.Content>
          </div>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </section>
  );
}
