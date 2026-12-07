// F-160: "Continue with Google", shown according to `auth.methods`.
import { createQuery } from "@tanstack/solid-query";
import { createSignal, Show, type JSX } from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError, type AppError } from "../../api/errors.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button } from "../../ui/Button.js";
import { identityMessages as m } from "../messages.js";

export interface GoogleButtonProps {
  intent: "sign_in" | "sign_up";
  invitationToken?: string;
  returnTo: string;
  /** Puts "or" below the button and its note (sign-in). */
  withSeparator?: boolean;
  /** Called with the failure of `auth.googleStart`; the page shows it. */
  onError: (e: AppError) => void;
}

/** The `auth.methods` query; its `data.google` says whether Google is offered. */
export function useGoogleMethod() {
  const api = useApi();
  return createQuery(() => ({
    queryKey: ["auth", "methods"],
    queryFn: () => api.auth.methods({}),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  }));
}

export function GoogleButton(props: GoogleButtonProps): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const [starting, setStarting] = createSignal(false);
  const methods = useGoogleMethod();

  const start = async (): Promise<void> => {
    if (starting()) return;
    setStarting(true);
    try {
      const { authorizationUrl } = await api.auth.googleStart({
        intent: props.intent,
        ...(props.invitationToken === undefined ? {} : { invitationToken: props.invitationToken }),
        returnTo: props.returnTo,
      });
      // The page leaves for Google; the spinner stays until it does.
      location.assign(authorizationUrl);
    } catch (e) {
      setStarting(false);
      props.onError(toAppError(e));
    }
  };

  return (
    <Show when={methods.data?.google !== undefined && methods.data.google !== "unavailable"}>
      <div class="flex flex-col gap-2">
        <Button
          variant="secondary"
          icon="google"
          fullWidth
          busy={starting()}
          onClick={() => void start()}
        >
          {t(m.signinGoogle)}
        </Button>
        <Show when={methods.data?.google === "this_computer_only"}>
          <p class="text-sm text-fg-muted">{t(m.googleThisComputerOnly)}</p>
        </Show>
        <Show when={props.withSeparator === true}>
          <p class="text-center text-fg-muted">{t(m.signinOr)}</p>
        </Show>
      </div>
    </Show>
  );
}
