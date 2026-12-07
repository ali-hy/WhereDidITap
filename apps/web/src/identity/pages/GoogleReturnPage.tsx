// F-161: where Google sends the browser back to. It completes the flow and moves on.
import { useQueryClient } from "@tanstack/solid-query";
import { useNavigate } from "@tanstack/solid-router";
import { onMount, type JSX } from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError } from "../../api/errors.js";
import { useI18n } from "../../i18n/useI18n.js";
import { SignedOutColumn } from "../../ui/SignedOutColumn.js";
import { Skeleton } from "../../ui/Skeleton.js";
import { showToast } from "../../ui/Toaster.js";
import { identityErrorMessage } from "../errorMessages.js";
import { setGoogleNotice, takeGoogleReturn, type GoogleNotice } from "../googleReturn.js";
import { setGoogleSignUp } from "../googleSignUp.js";
import { identityMessages as m } from "../messages.js";
import { readFragmentValues } from "../session/fragment.js";
import { useSession } from "../session/SessionProvider.js";
import { clearResume } from "../settings/resumeAfterConfirm.js";

const HANDOFF = /^bmh_[A-Za-z0-9_-]{43}$/;

export function GoogleReturnPage(): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const session = useSession();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const go = (href: string): Promise<void> => navigate({ href, replace: true });

  /** A failed outcome on a signed-in page: the toast. */
  const toastFailure = (notice: GoogleNotice): void => {
    switch (notice.kind) {
      case "cancelled":
        showToast({ tone: "info", message: t(m.googleCancelled) });
        return;
      case "failed":
        showToast({ tone: "error", message: t(m.errorGoogleSigninFailed) });
        return;
      case "unavailable":
        showToast({ tone: "error", message: t(m.errorGoogleUnavailable) });
        return;
      case "error": {
        const { descriptor, values } = identityErrorMessage(notice.error, "mutation");
        showToast({ tone: "error", message: t(descriptor, values) });
      }
    }
  };

  const run = async (): Promise<void> => {
    const { e, h } = readFragmentValues(["e", "h"]);
    const status = await session.ready();
    const signedIn = status === "signed_in";

    /** A failure: a notice for the sign-in or invitation page, or a toast when signed in. */
    const fail = async (notice: GoogleNotice): Promise<void> => {
      clearResume();
      if (signedIn) {
        await go(takeGoogleReturn());
        toastFailure(notice);
        return;
      }
      setGoogleNotice(notice);
      await go(sessionStorage.getItem("budmon.invite") === null ? "/sign-in" : "/invite");
    };

    if (e !== null) {
      await fail({
        kind: e === "cancelled" ? "cancelled" : e === "unavailable" ? "unavailable" : "failed",
      });
      return;
    }
    if (h === null || !HANDOFF.test(h)) {
      await fail({ kind: "failed" });
      return;
    }

    try {
      const result = signedIn
        ? await api.me.googleComplete({ handoff: h, tokenDelivery: "cookie" })
        : await api.auth.googleComplete({ handoff: h, tokenDelivery: "cookie" });
      // Only a confirmed step-up keeps the pending "reopen" intent.
      if (result.status !== "confirmed") clearResume();
      switch (result.status) {
        case "signed_in": {
          await session.markSignedIn();
          await go(result.returnTo);
          if (result.googleLinked === true) {
            showToast({ tone: "success", message: t(m.googleAutoLinked) });
          }
          return;
        }
        case "two_step_required":
          await go(
            result.returnTo === "/"
              ? "/sign-in/two-step"
              : `/sign-in/two-step?next=${encodeURIComponent(result.returnTo)}`,
          );
          return;
        case "sign_up":
          setGoogleSignUp({
            ticket: result.signUpTicket,
            googleEmail: result.googleEmail,
            suggestedName: result.suggestedName ?? "",
          });
          await go("/invite");
          return;
        case "linked":
          takeGoogleReturn();
          await queryClient.invalidateQueries({ queryKey: ["me"] });
          await go("/settings/security");
          showToast({ tone: "success", message: t(m.googleConnected) });
          return;
        case "confirmed":
          takeGoogleReturn();
          await queryClient.invalidateQueries({ queryKey: ["me"] });
          await go(result.returnTo);
          showToast({ tone: "success", message: t(m.confirmDone) });
          return;
      }
    } catch (err) {
      await fail({ kind: "error", error: toAppError(err) });
    }
  };

  onMount(() => {
    void run();
  });

  return (
    <SignedOutColumn>
      <Skeleton rows={1} shape="row" />
    </SignedOutColumn>
  );
}
