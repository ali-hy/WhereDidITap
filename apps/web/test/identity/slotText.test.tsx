// TP-5.35 (identity LLD A-122 N-a, N-b): F-175's splitAtSlot, and F-157 rendering its sent
// sentence through it.
// - splitAtSlot drops only the FSI/PDI right next to the slot; other values' marks and the
//   pseudo-RTL locale's RLMs are catalog text and stay.
// - F-157 is mounted under a memory router with the real API client; MSW answers the request.
import { fireEvent, screen } from "@solidjs/testing-library";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ForgotPasswordPage } from "../../src/identity/pages/ForgotPasswordPage.js";
import { SLOT, splitAtSlot } from "../../src/identity/slotText.js";
import { mountPage } from "../support/pageHarness.js";

const FSI = "\u2068";
const PDI = "\u2069";
const RLM = "\u200f";
const S = SLOT;

describe("TP-5.35: splitAtSlot (F-175)", () => {
  it("TP-5.35 (a): FSI S PDI at the start → ['', ' has an account.']", () => {
    expect(splitAtSlot(`${FSI}${S}${PDI} has an account.`)).toEqual(["", " has an account."]);
  });

  it("TP-5.35 (b): FSI S PDI at the end → ['Sent to ', '']", () => {
    expect(splitAtSlot(`Sent to ${FSI}${S}${PDI}`)).toEqual(["Sent to ", ""]);
  });

  it("TP-5.35 (c): the pseudo-RTL locale's RLMs around the slot and the sentence are kept", () => {
    const sentence = `${RLM}You're signed in as ${RLM}${FSI}${S}${PDI}${RLM}. Sign out.${RLM}`;

    expect(splitAtSlot(sentence)).toEqual([
      `${RLM}You're signed in as ${RLM}`,
      `${RLM}. Sign out.${RLM}`,
    ]);
  });

  it("TP-5.35 (d): another isolated value keeps its FSI/PDI", () => {
    expect(splitAtSlot(`${FSI}Mona${PDI} invited ${FSI}${S}${PDI}.`)).toEqual([
      `${FSI}Mona${PDI} invited `,
      ".",
    ]);
  });

  it("TP-5.35 (e): a slot without marks → ['Sent to ', '.']", () => {
    expect(splitAtSlot(`Sent to ${S}.`)).toEqual(["Sent to ", "."]);
  });

  it("TP-5.35 (f): no slot → [sentence, '']", () => {
    expect(splitAtSlot("No slot here.")).toEqual(["No slot here.", ""]);
  });
});

describe("TP-5.35: F-157's sent sentence goes through splitAtSlot", () => {
  const server = setupServer(
    http.post("*/api/v1/auth/password-reset/request", () => HttpResponse.json({ ok: true })),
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

  it("TP-5.35 (F-157): submit 'ada@example.com' → the sent paragraph has one bdi[dir=ltr] with exactly the address, and no U+2068 or U+2069", async () => {
    mountPage({ path: "/forgot-password", component: ForgotPasswordPage });
    fireEvent.input(await screen.findByLabelText("Email"), {
      target: { value: "ada@example.com" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));

    await screen.findByRole("heading", { level: 1, name: "Check your email" });
    const bdi = document.querySelector("p bdi");
    expect(bdi).not.toBeNull();
    const paragraph = bdi?.closest("p");
    expect(paragraph?.querySelectorAll('bdi[dir="ltr"]')).toHaveLength(1);
    expect(paragraph?.querySelectorAll("bdi")).toHaveLength(1);
    expect(bdi?.textContent).toBe("ada@example.com");
    expect(paragraph?.textContent).not.toMatch(/[\u2068\u2069]/);
    expect(paragraph?.textContent).toBe(
      "If ada@example.com has an account, we've sent a link to reset the password. It expires in 30 minutes.",
    );
  });
});
