// S-5 passwords in the browser (identity LLD §8.1, F-157, F-158, F-164's password section,
// F-166's requestConfirmation; HLD J-8, J-17; A-113): TP-5.10, TP-5.11, TP-5.15, plus extra cases
// ending in "x". Add a password (J-18) is S-6's.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
//
// - Reset emails come from the e2e stack's memory sender (GET /api/v1/__test/emails), filled by the
//   in-process general worker's identity.email-send job, so tests poll for them. Their links point
//   at PUBLIC_ORIGIN, so a test takes the token and opens /reset-password#t=… on its own origin.
// - The new-password field (reset page and change dialog) is found by its label `password.new`.
// - Texts are §8.1's English; `reset.sentTitle`, `reset.resendButton`, `password.title`,
//   `password.new` and `password.changedOthers` are A-113's, pending the owner.
import type { APIRequestContext, Locator } from "@playwright/test";
import {
  catalogText,
  createUser,
  E2E_PASSWORD,
  expect,
  isPost,
  looseText,
  signInByApi,
  signUpThroughUi,
  createInvitation,
  test,
  toastWith,
  uniqueEmail,
  unconfirmSessions,
  WEB_CLIENT,
  type Page,
} from "../identity.js";

test.describe.configure({ timeout: 120_000 });

/** 12+ characters, not common, without an e2e email's local part. */
const NEW_PASSWORD = "copper lantern meadow";
const RESET_SUBJECT = /^Reset your wDit password$/;
const CHANGED_SUBJECT = /^Your wDit password was changed$/;
const RESET_TOKEN = /\/reset-password#t=(bmp_[A-Za-z0-9_-]{43})/;
const CONFIRM_ITS_YOU = "Confirm it's you";
const SENT_TITLE = "Check your email";
const NEW_PASSWORD_LABEL = "New password";
const CHANGED = "Password changed.";
const CHANGED_OTHERS = "Password changed. You've been signed out of other devices.";

/** `text` as a pattern for the start of a longer text, tolerating ar-XB's marks. */
function looseStart(text: string): RegExp {
  const full = looseText(text).source;
  return new RegExp(full.slice(0, full.lastIndexOf("$")));
}

interface SentEmail {
  to: string;
  subject: string;
  text: string;
}

async function emailsTo(request: APIRequestContext, to: string, subject: RegExp) {
  const res = await request.get("/api/v1/__test/emails");
  expect(res.status()).toBe(200);
  return ((await res.json()) as SentEmail[]).filter((m) => m.to === to && subject.test(m.subject));
}

/** Waits for the reset email to `email` and returns its link's token. */
async function resetTokenFor(request: APIRequestContext, email: string): Promise<string> {
  let token: string | undefined;
  await expect
    .poll(
      async () => {
        const [latest] = (await emailsTo(request, email, RESET_SUBJECT)).reverse();
        token = latest === undefined ? undefined : RESET_TOKEN.exec(latest.text)?.[1];
        return token ?? null;
      },
      { timeout: 30_000, intervals: [250] },
    )
    .not.toBeNull();
  if (token === undefined) throw new Error("no reset token");
  return token;
}

/** Opens Forgot password from the sign-in page and sends a reset link for `email`. */
async function requestResetThroughUi(page: Page, email: string): Promise<void> {
  await page.goto("/sign-in");
  await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
  await page
    .locator("main")
    .getByRole("link", { name: catalogText("Forgot password?") })
    .click();
  await expect(page).toHaveURL((u) => u.pathname === "/forgot-password");
  await expect(page.locator("main h1")).toHaveText(catalogText("Reset your password"));
  await page.getByLabel(catalogText("Email")).fill(email);
  const sent = page.waitForResponse(isPost("/api/v1/auth/password-reset/request"));
  await page
    .locator("main")
    .getByRole("button", { name: catalogText("Send reset link") })
    .click();
  expect((await sent).status()).toBe(200);
}

const sentText = (email: string) =>
  looseText(
    `If ${email} has an account, we've sent a link to reset the password. It expires in 30 minutes.`,
  );
const resendButton = (page: Page) =>
  page.locator("main").getByRole("button", { name: catalogText("Send it again") });
const newPasswordField = (scope: Page | Locator) =>
  scope.getByLabel(catalogText(NEW_PASSWORD_LABEL));
const COUNTDOWN = /Send again in [‏⁨⁩]*\d+[‏⁨⁩]* seconds?/;

/** The bearer session answers /me with `status`. */
async function expectMeStatus(request: APIRequestContext, accessToken: string, status: number) {
  const res = await request.get("/api/v1/me", {
    headers: { ...WEB_CLIENT, authorization: `Bearer ${accessToken}` },
  });
  expect(res.status()).toBe(status);
}

test.describe("TP-5.10: forgot password, then the emailed link", () => {
  test("TP-5.10: Forgot password? → Send reset link → the sent state; the emailed link's page → a new password → signed in on the home with the toast; the other session is gone and the new password works", async ({
    page,
    request,
  }) => {
    const user = await createUser(request);
    const other = await signInByApi(request, user.email);

    await requestResetThroughUi(page, user.email);

    await expect(page.locator("main h1")).toHaveText(catalogText(SENT_TITLE));
    await expect(page.locator("main").getByText(sentText(user.email))).toBeVisible();
    const token = await resetTokenFor(request, user.email);
    await page.goto(`/reset-password#t=${token}`);
    await expect(page.locator("main h1")).toHaveText(catalogText("Choose a new password"));
    await newPasswordField(page.locator("main")).fill(NEW_PASSWORD);
    const done = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));
    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Save password") })
      .click();

    expect((await done).status()).toBe(200);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(
      toastWith(page, looseText("Password changed. You've been signed out everywhere else.")),
    ).toBeVisible();
    await expectMeStatus(request, other.accessToken, 401);
    await signInByApi(request, user.email, NEW_PASSWORD);
  });

  test('TP-5.10: right after sending, the sent state\'s <h1> "Check your email" is shown and "Send it again" is disabled with a visible countdown for 60 s; then it is enabled and sends a second request', async ({
    page,
    request,
  }) => {
    const user = await createUser(request);
    const requests: number[] = [];
    page.on("response", (r) => {
      if (isPost("/api/v1/auth/password-reset/request")(r)) requests.push(r.status());
    });
    await page.clock.install();

    await requestResetThroughUi(page, user.email);

    await expect(page.locator("main h1")).toHaveText(catalogText(SENT_TITLE));
    await expect(page.locator("main").getByText(sentText(user.email))).toBeVisible();
    await expect(resendButton(page)).toBeDisabled();
    await expect(page.locator("main").getByText(COUNTDOWN)).toBeVisible();
    await page.clock.runFor(30_000);
    await expect(resendButton(page)).toBeDisabled();
    await expect(page.locator("main").getByText(COUNTDOWN)).toBeVisible();
    await page.clock.runFor(31_000);
    await expect(resendButton(page)).toBeEnabled();
    await expect(page.locator("main").getByText(COUNTDOWN)).toHaveCount(0);

    const again = page.waitForResponse(isPost("/api/v1/auth/password-reset/request"));
    await resendButton(page).click();

    expect((await again).status()).toBe(200);
    expect(requests).toEqual([200, 200]);
    await expect(resendButton(page)).toBeDisabled();
  });

  test("TP-5.10x: an unknown email gets the same sent state (anti-enumeration)", async ({
    page,
  }) => {
    const email = uniqueEmail();

    await requestResetThroughUi(page, email);

    await expect(page.locator("main").getByText(sentText(email))).toBeVisible();
  });

  test("TP-5.10x: /forgot-password?email=… prefills the email field", async ({ page }) => {
    const email = uniqueEmail();

    await page.goto(`/forgot-password?email=${encodeURIComponent(email)}`);

    await expect(page.locator("main h1")).toHaveText(catalogText("Reset your password"));
    await expect(page.getByLabel(catalogText("Email"))).toHaveValue(email);
  });

  test("TP-5.10x: an empty email is caught on the client: 'Enter your email.', no request", async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/v1/auth/password-reset/request")
        requests.push(r.url());
    });
    await page.goto("/forgot-password");
    await expect(page.locator("main h1")).toHaveText(catalogText("Reset your password"));

    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Send reset link") })
      .click();

    await expect(page.locator("main").getByText(catalogText("Enter your email."))).toBeVisible();
    expect(requests).toEqual([]);
  });

  test("TP-5.10x: a used link → 'This link has expired. Request a new one.' with Request new link to /forgot-password", async ({
    page,
    request,
  }) => {
    const user = await createUser(request);
    await requestResetThroughUi(page, user.email);
    const token = await resetTokenFor(request, user.email);
    const used = await request.post("/api/v1/auth/password-reset/confirm", {
      headers: WEB_CLIENT,
      data: { token, newPassword: NEW_PASSWORD, tokenDelivery: "body" },
    });
    expect(used.status(), await used.text()).toBe(200);

    await page.goto(`/reset-password#t=${token}`);

    await expect(
      page.locator("main").getByText(catalogText("This link has expired. Request a new one.")),
    ).toBeVisible();
    await page
      .locator("main")
      .getByRole("link", { name: catalogText("Request new link") })
      .click();
    await expect(page).toHaveURL((u) => u.pathname === "/forgot-password");
  });

  test("TP-5.10x: a new password under 12 characters is caught on the client ('Use at least 12 characters.'), no reset request; the link still works", async ({
    page,
    request,
  }) => {
    const user = await createUser(request);
    await requestResetThroughUi(page, user.email);
    const token = await resetTokenFor(request, user.email);
    const confirms: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/v1/auth/password-reset/confirm")
        confirms.push(r.url());
    });
    await page.goto(`/reset-password#t=${token}`);
    await expect(page.locator("main h1")).toHaveText(catalogText("Choose a new password"));

    await newPasswordField(page.locator("main")).fill("short");
    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Save password") })
      .click();

    await expect(
      page.locator("main").getByText(catalogText("Use at least 12 characters.")),
    ).toBeVisible();
    expect(confirms).toEqual([]);
    const preview = await request.post("/api/v1/auth/password-reset/preview", {
      headers: WEB_CLIENT,
      data: { token },
    });
    expect(preview.status()).toBe(200);
  });

  test("TP-5.10x: the token is never kept in the URL after the page reads it, and no request carries it in a query string", async ({
    page,
    request,
  }) => {
    const user = await createUser(request);
    await requestResetThroughUi(page, user.email);
    const token = await resetTokenFor(request, user.email);
    const leaked: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes(token)) leaked.push(r.url());
    });

    await page.goto(`/reset-password#t=${token}`);

    await expect(page.locator("main h1")).toHaveText(catalogText("Choose a new password"));
    expect(leaked).toEqual([]);
  });
});

test.describe("TP-5.11: changing the password from Sign-in & security", () => {
  test("TP-5.11: with a stale step-up, Change password reads me fresh and asks for the password first, then the form (Sign out of all other devices ticked); Save password → one toast 'Password changed. You've been signed out of other devices.'; the other session is signed out; the email is sent", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, "Change Person");
    const other = await signInByApi(request, email);
    await page.goto("/settings/security");
    await expect(page.locator("main h1")).toHaveText(looseText("Sign-in & security"));
    await unconfirmSessions(request, email);

    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Change password") })
      .click();

    const stepUp = page
      .getByRole("dialog")
      .filter({ has: page.getByText(catalogText(CONFIRM_ITS_YOU)) });
    await expect(stepUp).toBeVisible();
    await stepUp.getByLabel(catalogText("Password")).fill(E2E_PASSWORD);
    await stepUp.getByRole("button", { name: catalogText("Confirm") }).click();
    await expect(stepUp).toHaveCount(0);

    const form = page.getByRole("dialog");
    await expect(form).toBeVisible();
    const signOutOthers = form.getByRole("checkbox", {
      name: catalogText("Sign out of all other devices"),
    });
    await expect(signOutOthers).toBeChecked();
    await newPasswordField(form).fill(NEW_PASSWORD);
    const changed = page.waitForResponse(isPost("/api/v1/me/password/change"));
    await form.getByRole("button", { name: catalogText("Save password") }).click();

    const answer = await changed;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(JSON.parse(answer.request().postData() ?? "{}")).toEqual({
      newPassword: NEW_PASSWORD,
      signOutOthers: true,
    });
    await expect(toastWith(page, looseText(CHANGED_OTHERS))).toBeVisible();
    await expect(toastWith(page, looseText(CHANGED_OTHERS))).toHaveCount(1);
    await expect(toastWith(page, looseText(CHANGED))).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expectMeStatus(request, other.accessToken, 401);
    await expect
      .poll(async () => (await emailsTo(request, email, CHANGED_SUBJECT)).length, {
        timeout: 30_000,
      })
      .toBe(1);
    await signInByApi(request, email, NEW_PASSWORD);
  });

  test("TP-5.11x: with Sign out of all other devices unticked, me.changePassword gets signOutOthers false and the other session stays", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, "Keep Others Person");
    const other = await signInByApi(request, email);
    await page.goto("/settings/security");
    await expect(page.locator("main h1")).toHaveText(looseText("Sign-in & security"));

    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Change password") })
      .click();
    const form = page.getByRole("dialog");
    await expect(form).toBeVisible();
    await form
      .getByRole("checkbox", { name: catalogText("Sign out of all other devices") })
      .uncheck();
    await newPasswordField(form).fill(NEW_PASSWORD);
    const changed = page.waitForResponse(isPost("/api/v1/me/password/change"));
    await form.getByRole("button", { name: catalogText("Save password") }).click();

    const answer = await changed;
    expect(answer.status()).toBe(200);
    expect(JSON.parse(answer.request().postData() ?? "{}")).toEqual({
      newPassword: NEW_PASSWORD,
      signOutOthers: false,
    });
    await expect(toastWith(page, looseText(CHANGED))).toBeVisible();
    await expectMeStatus(request, other.accessToken, 200);
  });

  test("TP-5.11x: the current password as the new one → 'Choose a password you haven't used here just now.' and the dialog stays open", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, "Same Password Person");
    await page.goto("/settings/security");
    await expect(page.locator("main h1")).toHaveText(looseText("Sign-in & security"));

    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Change password") })
      .click();
    const form = page.getByRole("dialog");
    await newPasswordField(form).fill(E2E_PASSWORD);
    const changed = page.waitForResponse(isPost("/api/v1/me/password/change"));
    await form.getByRole("button", { name: catalogText("Save password") }).click();

    expect((await changed).status()).toBe(400);
    await expect(
      form.getByText(catalogText("Choose a password you haven't used here just now.")),
    ).toBeVisible();
    await expect(form).toBeVisible();
  });
});

// TP-5.15 (A-113): the step-up around Change password, cancelling, and the single toast.
test.describe("TP-5.15: Change password's step-up, cancel and toast", () => {
  const changeButton = (page: Page) =>
    page.locator("main").getByRole("button", { name: catalogText("Change password") });
  const stepUpDialog = (page: Page) =>
    page.getByRole("dialog").filter({ has: page.getByText(catalogText(CONFIRM_ITS_YOU)) });
  /** The change dialog, also while the step-up's modal hides it from the accessibility tree. */
  const changeDialog = (page: Page) =>
    page.locator('[role="dialog"]').filter({ has: page.getByText(catalogText("Change password")) });
  const signOutOthersBox = (dialog: Locator) =>
    dialog.getByRole("checkbox", { name: catalogText("Sign out of all other devices") });

  interface ChangeCall {
    status: number;
    body: unknown;
  }

  /** Records every me.changePassword answer (status and the request's body), in order. */
  function recordChanges(page: Page): ChangeCall[] {
    const calls: ChangeCall[] = [];
    page.on("response", (r) => {
      if (isPost("/api/v1/me/password/change")(r)) {
        calls.push({ status: r.status(), body: JSON.parse(r.request().postData() ?? "null") });
      }
    });
    return calls;
  }

  /** A user signed up in `page` (step-up fresh) with another session; on Sign-in & security. */
  async function onSecurityWithOther(page: Page, request: APIRequestContext, name: string) {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, name);
    const other = await signInByApi(request, email);
    await page.goto("/settings/security");
    await expect(page.locator("main h1")).toHaveText(looseText("Sign-in & security"));
    return { email, other };
  }

  /** Opens the change dialog (no step-up needed) and types NEW_PASSWORD. */
  async function openAndType(page: Page): Promise<Locator> {
    await changeButton(page).click();
    const dialog = changeDialog(page);
    await expect(dialog).toBeVisible();
    await newPasswordField(dialog).fill(NEW_PASSWORD);
    return dialog;
  }

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  /** Holds POSTs to `path` until `release()`; `arrived` settles when the first one is held. */
  async function holdPost(page: Page, path: string) {
    const arrived = deferred();
    const gate = deferred();
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      arrived.resolve();
      await gate.promise;
      await route.continue();
    });
    return { arrived: arrived.promise, release: gate.resolve };
  }

  test("TP-5.15 (a): the step-up lapses while typing: Save password → the step-up dialog over the change dialog; after confirming, me.changePassword is sent a second time with the same body → 200 and exactly one toast 'Password changed. You've been signed out of other devices.'", async ({
    page,
    request,
  }) => {
    const { email, other } = await onSecurityWithOther(page, request, "Lapse Person");
    const changes = recordChanges(page);
    const dialog = await openAndType(page);
    await unconfirmSessions(request, email);

    await dialog.getByRole("button", { name: catalogText("Save password") }).click();

    const stepUp = stepUpDialog(page);
    await expect(stepUp).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect.poll(() => changes.map((c) => c.status)).toEqual([403]);
    const confirmed = page.waitForResponse(isPost("/api/v1/me/confirm"));
    await stepUp.getByLabel(catalogText("Password")).fill(E2E_PASSWORD);
    await stepUp.getByRole("button", { name: catalogText("Confirm") }).click();
    expect((await confirmed).status()).toBe(200);

    await expect.poll(() => changes.map((c) => c.status)).toEqual([403, 200]);
    const body = { newPassword: NEW_PASSWORD, signOutOthers: true };
    expect(changes.map((c) => c.body)).toEqual([body, body]);
    await expect(toastWith(page, looseText(CHANGED_OTHERS))).toBeVisible();
    await expect(toastWith(page, looseText(CHANGED_OTHERS))).toHaveCount(1);
    await expect(toastWith(page, looseText(CHANGED))).toHaveCount(0);
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await expectMeStatus(request, other.accessToken, 401);
    await signInByApi(request, email, NEW_PASSWORD);
  });

  test("TP-5.15 (b): the step-up lapses while typing, then Cancel on the step-up → the change dialog still open with the typed password, no toast, the password unchanged", async ({
    page,
    request,
  }) => {
    const { email, other } = await onSecurityWithOther(page, request, "Lapse Cancel Person");
    const changes = recordChanges(page);
    const dialog = await openAndType(page);
    await unconfirmSessions(request, email);

    await dialog.getByRole("button", { name: catalogText("Save password") }).click();
    const stepUp = stepUpDialog(page);
    await expect(stepUp).toBeVisible();
    await stepUp.getByRole("button", { name: catalogText("Cancel") }).click();

    await expect(stepUp).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(newPasswordField(dialog)).toHaveValue(NEW_PASSWORD);
    await expect(signOutOthersBox(dialog)).toBeChecked();
    expect(changes.map((c) => c.status)).toEqual([403]);
    await expect(toastWith(page, looseStart("Password changed."))).toHaveCount(0);
    await expectMeStatus(request, other.accessToken, 200);
    await signInByApi(request, email, E2E_PASSWORD);
  });

  test("TP-5.15 (c), TP-5.15x: with a stale step-up, Change password reads me fresh and opens the step-up without a failing call; Cancel → no change dialog, focus on Change password", async ({
    page,
    request,
  }) => {
    // TP-5.15x: the fresh me.get and no me.changePassword request (F-164 steps 1 and 3).
    const { email } = await onSecurityWithOther(page, request, "Stale Cancel Person");
    const changes = recordChanges(page);
    await unconfirmSessions(request, email);
    const meRead = page.waitForResponse(
      (r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/v1/me",
    );

    await changeButton(page).click();

    expect((await meRead).status()).toBe(200);
    const stepUp = stepUpDialog(page);
    await expect(stepUp).toBeVisible();
    await stepUp.getByRole("button", { name: catalogText("Cancel") }).click();

    await expect(stepUp).toHaveCount(0);
    await expect(changeDialog(page)).toHaveCount(0);
    await expect(changeButton(page)).toBeFocused();
    expect(changes).toEqual([]);
  });

  test("TP-5.15 (d), TP-5.15x: saving with Sign out of all other devices unticked → exactly one toast 'Password changed.' (x: focus back on Change password)", async ({
    page,
    request,
  }) => {
    // TP-5.15x: F-164's Success: "focus to Change password (A-107)".
    const { other } = await onSecurityWithOther(page, request, "Unticked Person");
    const dialog = await openAndType(page);
    await signOutOthersBox(dialog).uncheck();
    const changed = page.waitForResponse(isPost("/api/v1/me/password/change"));

    await dialog.getByRole("button", { name: catalogText("Save password") }).click();

    expect((await changed).status()).toBe(200);
    await expect(toastWith(page, looseText(CHANGED))).toBeVisible();
    await expect(toastWith(page, looseText(CHANGED))).toHaveCount(1);
    await expect(toastWith(page, looseText(CHANGED_OTHERS))).toHaveCount(0);
    await expect(changeDialog(page)).toHaveCount(0);
    await expect(changeButton(page)).toBeFocused();
    await expectMeStatus(request, other.accessToken, 200);
  });

  test("TP-5.15 (e): the section's <h2> 'Password' with 'Last changed …'; the dialog titled 'Change password' with the field 'New password' and Sign out of all other devices ticked", async ({
    page,
    request,
  }) => {
    await onSecurityWithOther(page, request, "Section Person");
    const section = page.locator("main").getByRole("region", { name: catalogText("Password") });

    await expect(
      section.getByRole("heading", { level: 2, name: catalogText("Password") }),
    ).toBeVisible();
    await expect(section.getByText(looseStart("Last changed "))).toBeVisible();
    await section.getByRole("button", { name: catalogText("Change password") }).click();

    const dialog = page.getByRole("dialog", { name: catalogText("Change password") });
    await expect(dialog).toBeVisible();
    await expect(newPasswordField(dialog)).toBeVisible();
    await expect(newPasswordField(dialog)).toHaveValue("");
    await expect(signOutOthersBox(dialog)).toBeChecked();
  });

  test("TP-5.15x: with me.changePassword held, Escape leaves the change dialog open with Cancel disabled; the answer then closes it (A-104)", async ({
    page,
    request,
  }) => {
    // F-164: "Busy as A-104 (no close, Cancel disabled)".
    await onSecurityWithOther(page, request, "Busy Change Person");
    const held = await holdPost(page, "/api/v1/me/password/change");
    const dialog = await openAndType(page);
    const cancel = dialog.getByRole("button", { name: catalogText("Cancel") });
    await expect(cancel).toBeEnabled();
    const changed = page.waitForResponse(isPost("/api/v1/me/password/change"));

    await dialog.getByRole("button", { name: catalogText("Save password") }).click();
    await held.arrived;
    await expect(cancel).toBeDisabled();
    await page.keyboard.press("Escape");

    await expect(dialog).toBeVisible();
    await expect(cancel).toBeDisabled();
    held.release();
    expect((await changed).status()).toBe(200);
    await expect(changeDialog(page)).toHaveCount(0);
    await expect(toastWith(page, looseText(CHANGED_OTHERS))).toHaveCount(1);
  });
});
