// Wrong-factor texts (identity LLD A-119 Q-4, D-4): TP-5.26's web part.
// - A wrong recovery code → `twostep.recovery.wrong`, on the two-step sign-in (F-156), the reset
//   page (F-158) and Confirm it's you (F-166); a wrong code keeps `twostep.code.wrong`.
// - A wrong password in Confirm it's you → `confirm.password.wrong`.
// Pages are mounted under a memory router with the real API client and MSW; the dialog gets a
// fake API client, as in confirmItsYou.test.tsx.
import { ORPCError } from "@orpc/client";
import { fireEvent, screen, within } from "@solidjs/testing-library";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../../src/api/ApiProvider.js";
import type { ApiClient } from "../../src/api/client.js";
import {
  ConfirmItsYouDialog,
  withConfirmation,
} from "../../src/identity/components/ConfirmItsYou.js";
import { ResetPasswordPage } from "../../src/identity/pages/ResetPasswordPage.js";
import { TwoStepPage } from "../../src/identity/pages/TwoStepPage.js";
import { mountPage } from "../support/pageHarness.js";
import { renderWithI18n } from "../support/render.js";

const CODE_WRONG = "That code didn't work. Check your app and try again.";
const RECOVERY_WRONG = "That recovery code didn't work. Check it, or try another one.";
const PASSWORD_WRONG = "That password is incorrect. Try again.";
const RECOVERY_CODE = "7KQ2-M3XD-4TRA";
const TOKEN = `bmp_${"A".repeat(43)}`;

const codeInvalid = () =>
  HttpResponse.json(
    {
      defined: true,
      code: "TWO_STEP_CODE_INVALID",
      status: 400,
      message: "Invalid two-step code",
      data: { attemptsLeft: 4 },
    },
    { status: 400 },
  );

const server = setupServer(
  http.post("*/api/v1/auth/two-step/verify", () => codeInvalid()),
  http.post("*/api/v1/auth/password-reset/preview", () =>
    HttpResponse.json({ twoStepRequired: true, kind: "reset" }),
  ),
  http.post("*/api/v1/auth/password-reset/confirm", () => codeInvalid()),
);

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});

const useRecovery = () => {
  fireEvent.click(screen.getByText("Use a recovery code instead"));
};

describe("TP-5.26: wrong-factor texts on the two-step sign-in (F-156)", () => {
  const mount = () => mountPage({ path: "/sign-in/two-step", component: TwoStepPage });

  it("TP-5.26: a wrong recovery code → 'That recovery code didn't work. Check it, or try another one.'", async () => {
    mount();
    await screen.findByLabelText("Code");
    useRecovery();
    fireEvent.input(screen.getByLabelText("Recovery code"), { target: { value: RECOVERY_CODE } });

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByText(RECOVERY_WRONG)).toBeTruthy();
    expect(screen.queryByText(CODE_WRONG)).toBeNull();
  });

  it("TP-5.26: a wrong code → still 'That code didn't work. Check your app and try again.'", async () => {
    mount();
    fireEvent.input(await screen.findByLabelText("Code"), { target: { value: "111111" } });

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByText(CODE_WRONG)).toBeTruthy();
  });
});

describe("TP-5.26: wrong-factor texts on the reset page (F-158)", () => {
  const mount = () =>
    mountPage({ path: "/reset-password", component: ResetPasswordPage, fragment: `#t=${TOKEN}` });

  const fillPassword = async () => {
    fireEvent.input(await screen.findByLabelText("New password"), {
      target: { value: "copper lantern meadow" },
    });
  };

  it("TP-5.26: a wrong recovery code → 'That recovery code didn't work. Check it, or try another one.'", async () => {
    mount();
    await fillPassword();
    useRecovery();
    fireEvent.input(screen.getByLabelText("Recovery code"), { target: { value: RECOVERY_CODE } });

    fireEvent.click(screen.getByRole("button", { name: "Save password" }));

    expect(await screen.findByText(RECOVERY_WRONG)).toBeTruthy();
    expect(screen.queryByText(CODE_WRONG)).toBeNull();
  });

  it("TP-5.26: a wrong code → still 'That code didn't work. Check your app and try again.'", async () => {
    mount();
    await fillPassword();
    fireEvent.input(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "111111" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save password" }));

    expect(await screen.findByText(CODE_WRONG)).toBeTruthy();
  });
});

describe("TP-5.26: wrong-factor texts in Confirm it's you (F-166)", () => {
  const defined = (code: string, status: number, message: string, data?: unknown) =>
    new ORPCError(code, { defined: true, status, message, data });

  /** Opens the dialog for `factor`; `confirm` answers `error` every time. */
  async function openDialog(factor: "two_step" | "password", error: ORPCError<string, unknown>) {
    const confirm = vi.fn(() => Promise.reject(error));
    const api = { me: { confirm } } as unknown as ApiClient;
    renderWithI18n(() => (
      <ApiProvider api={api}>
        <ConfirmItsYouDialog />
      </ApiProvider>
    ));
    void withConfirmation(() =>
      Promise.reject(defined("CONFIRMATION_REQUIRED", 403, "Confirmation required", { factor })),
    );
    return { dialog: await screen.findByRole("dialog"), confirm };
  }

  const codeError = () =>
    defined("TWO_STEP_CODE_INVALID", 400, "Invalid two-step code", { attemptsLeft: 4 });

  it("TP-5.26: a wrong recovery code → 'That recovery code didn't work. Check it, or try another one.'", async () => {
    const { dialog, confirm } = await openDialog("two_step", codeError());
    fireEvent.click(within(dialog).getByText("Use a recovery code instead"));
    fireEvent.input(within(dialog).getByLabelText("Recovery code"), {
      target: { value: RECOVERY_CODE },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));

    expect(await within(dialog).findByText(RECOVERY_WRONG)).toBeTruthy();
    expect(within(dialog).queryByText(CODE_WRONG)).toBeNull();
    // The dialog's state is module-level: close it so the next test opens its own.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("TP-5.26: a wrong code → still 'That code didn't work. Check your app and try again.'", async () => {
    const { dialog } = await openDialog("two_step", codeError());
    fireEvent.input(within(dialog).getByRole("textbox"), { target: { value: "111111" } });

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));

    expect(await within(dialog).findByText(CODE_WRONG)).toBeTruthy();
    // The dialog's state is module-level: close it so the next test opens its own.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  it("TP-5.26: a wrong password (INVALID_CREDENTIALS) → 'That password is incorrect. Try again.', not the sign-in text", async () => {
    const { dialog } = await openDialog(
      "password",
      defined("INVALID_CREDENTIALS", 401, "Invalid credentials"),
    );
    fireEvent.input(within(dialog).getByLabelText("Password"), {
      target: { value: "wrong password" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));

    expect(await within(dialog).findByText(PASSWORD_WRONG)).toBeTruthy();
    expect(within(dialog).queryByText("Email or password is incorrect.")).toBeNull();
    // The dialog's state is module-level: close it so the next test opens its own.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });
});
