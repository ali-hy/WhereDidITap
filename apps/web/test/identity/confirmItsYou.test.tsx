// F-166 withConfirmation with concurrent callers (identity LLD A-83). TP-4.37, an S-4 row written in
// S-3 because the code exists: one dialog for both callers; confirming reruns each run() in call
// order, cancelling resolves each with undefined. TP-5.20 (A-113, A-115): requestConfirmation.
import { ORPCError } from "@orpc/client";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../../src/api/ApiProvider.js";
import type { ApiClient } from "../../src/api/client.js";
import {
  ConfirmItsYouDialog,
  requestConfirmation,
  withConfirmation,
} from "../../src/identity/components/ConfirmItsYou.js";
import { renderWithI18n } from "../support/render.js";

const confirmationRequired = () =>
  new ORPCError("CONFIRMATION_REQUIRED", {
    defined: true,
    status: 403,
    message: "Confirmation required",
    data: { factor: "password" },
  });

/** A run() that throws CONFIRMATION_REQUIRED the first time and returns `result` after; calls go to `log`. */
function runner(name: string, result: string, log: string[]): () => Promise<string> {
  let calls = 0;
  return () => {
    calls += 1;
    log.push(`${name}${String(calls)}`);
    return calls === 1 ? Promise.reject(confirmationRequired()) : Promise.resolve(result);
  };
}

function mount() {
  const confirm = vi.fn(() => Promise.resolve({ confirmedUntil: "2026-11-17T10:10:00.000Z" }));
  const api = { me: { confirm } } as unknown as ApiClient;
  renderWithI18n(() => (
    <ApiProvider api={api}>
      <ConfirmItsYouDialog />
    </ApiProvider>
  ));
  return { confirm };
}

describe("TP-4.37: withConfirmation with two concurrent callers (A-83)", () => {
  it("TP-4.37: confirming in the one dialog runs each caller's run() once more, in call order, and each resolves with its own result", async () => {
    const { confirm } = mount();
    const log: string[] = [];

    const a = withConfirmation(runner("A", "result A", log));
    const b = withConfirmation(runner("B", "result B", log));
    await screen.findByRole("dialog");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.input(screen.getByLabelText("Password"), {
      target: { value: "violet staircase umbrella" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await expect(a).resolves.toBe("result A");
    await expect(b).resolves.toBe("result B");
    expect(log).toEqual(["A1", "B1", "A2", "B2"]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith({ password: "violet staircase umbrella" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("TP-4.37: cancelling the one dialog resolves both callers with undefined; neither run() runs again", async () => {
    const { confirm } = mount();
    const log: string[] = [];

    const c = withConfirmation(runner("C", "result C", log));
    const d = withConfirmation(runner("D", "result D", log));
    await screen.findByRole("dialog");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await expect(c).resolves.toBeUndefined();
    await expect(d).resolves.toBeUndefined();
    expect(log).toEqual(["C1", "D1"]);
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});

// TP-5.20 (A-113, A-115): requestConfirmation opens the dialog before a form, without a failing call.
describe("TP-5.20: requestConfirmation (F-166)", () => {
  const typePasswordAndConfirm = () => {
    fireEvent.input(screen.getByLabelText("Password"), {
      target: { value: "violet staircase umbrella" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  };

  it("TP-5.20 (a): requestConfirmation('password') opens the password dialog; Confirm → true after one me.confirm with the password; the dialog closed", async () => {
    const { confirm } = mount();

    const outcome = requestConfirmation("password");
    await screen.findByRole("dialog");
    expect(confirm).not.toHaveBeenCalled();
    typePasswordAndConfirm();

    await expect(outcome).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith({ password: "violet staircase umbrella" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("TP-5.20 (b): requestConfirmation('password'), then Cancel → false; no me.confirm request; the dialog closed", async () => {
    const { confirm } = mount();

    const outcome = requestConfirmation("password");
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await expect(outcome).resolves.toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("TP-5.20 (c): requestConfirmation('two_step') while a withConfirmation call's dialog is open, then Confirm → no second dialog; true, and the caller's run() retried once", async () => {
    const { confirm } = mount();
    const log: string[] = [];

    const caller = withConfirmation(runner("A", "result A", log));
    await screen.findByRole("dialog");
    const joined = requestConfirmation("two_step");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByLabelText("Code from your authenticator app")).toBeNull();
    typePasswordAndConfirm();

    await expect(joined).resolves.toBe(true);
    await expect(caller).resolves.toBe("result A");
    expect(log).toEqual(["A1", "A2"]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("TP-5.20 (d): the same, then Cancel → requestConfirmation false and the withConfirmation caller undefined; run() not retried", async () => {
    const { confirm } = mount();
    const log: string[] = [];

    const caller = withConfirmation(runner("B", "result B", log));
    await screen.findByRole("dialog");
    const joined = requestConfirmation("two_step");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await expect(joined).resolves.toBe(false);
    await expect(caller).resolves.toBeUndefined();
    expect(log).toEqual(["B1"]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("TP-5.20x: requestConfirmation('two_step') opens the code factor (Code from your authenticator app), not the password field", async () => {
    mount();

    const outcome = requestConfirmation("two_step");
    await screen.findByRole("dialog");

    expect(screen.getByLabelText("Code from your authenticator app")).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(outcome).resolves.toBe(false);
  });

  it("TP-5.20x: two requestConfirmation calls share one dialog: both true after one me.confirm", async () => {
    const { confirm } = mount();

    const first = requestConfirmation("password");
    await screen.findByRole("dialog");
    const second = requestConfirmation("password");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    typePasswordAndConfirm();

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
