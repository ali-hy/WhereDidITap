// S-5 passwords in the browser (identity LLD §8.1, F-157, F-158, F-164's password section,
// F-166's requestConfirmation; HLD J-8, J-17; A-113, A-115): TP-5.10, TP-5.11, TP-5.15, TP-5.19,
// TP-5.22, TP-5.23, TP-5.25 (f), TP-5.28 to TP-5.30 (A-119, A-121), plus extra cases ending in "x". Add a password (J-18) is S-6's.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
//
// - Reset emails come from the e2e stack's memory sender (GET /api/v1/__test/emails), filled by the
//   in-process general worker's identity.email-send job, so tests poll for them. Their links point
//   at PUBLIC_ORIGIN, so a test takes the token and opens /reset-password#t=… on its own origin.
// - The new-password field (reset page and change dialog) is found by its label `password.new`.
// - Texts are §8.1's English; `reset.sentTitle`, `reset.resendButton`, `password.title`,
//   `password.new` and `password.changedOthers` are A-113's, pending the owner.
import type { APIRequestContext, Locator, Route } from "@playwright/test";
import {
  catalogText,
  createUser,
  E2E_PASSWORD,
  expect,
  isPost,
  looseText,
  signInByApi,
  signUpThroughUi,
  submitSignIn,
  createInvitation,
  enableTwoStep,
  expectEmailInBdi,
  ISOLATE_MARK,
  openInvitation,
  signOutFromMenu,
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
const RECOVERY_USED_SUBJECT = /^A recovery code was used to sign in$/;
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

const saveButton = (page: Page) =>
  page.locator("main").getByRole("button", { name: catalogText("Save password") });

/** A two-step user signed up and set up in `page` (codes acknowledged). */
async function twoStepUser(page: Page, request: APIRequestContext, name: string) {
  const email = uniqueEmail();
  const { token } = await createInvitation(request, { email });
  await signUpThroughUi(page, token, name);
  const { auth, codes } = await enableTwoStep(page, { acknowledge: true });
  return { email, auth, codes };
}

/** Requests a link for `email` over the API and returns its token. */
async function requestResetToken(request: APIRequestContext, email: string): Promise<string> {
  const requested = await request.post("/api/v1/auth/password-reset/request", {
    headers: WEB_CLIENT,
    data: { email },
  });
  expect(requested.status()).toBe(200);
  return resetTokenFor(request, email);
}

/** Requests a link for `email` over the API and opens it signed out. */
async function openResetLink(page: Page, request: APIRequestContext, email: string) {
  const token = await requestResetToken(request, email);
  await page.context().clearCookies();
  await page.goto(`/reset-password#t=${token}`);
  await expect(page.locator("main h1")).toHaveText(catalogText("Choose a new password"));
}

/** Marks the current document, so a full page load (which drops the marker) shows. */
async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __marker?: number }).__marker = 1;
  });
}

const marker = (page: Page) =>
  page.evaluate(() => (window as unknown as { __marker?: number }).__marker ?? null);

/** The `<h1>` reads `text` (a catalog text), has focus and was announced in #live-polite. */
async function expectFocusedHeading(page: Page, text: string): Promise<void> {
  const h1 = page.locator("main h1");
  await expect(h1).toHaveText(catalogText(text));
  await expect(h1).toBeFocused();
  await expect(page.locator("#live-polite")).toHaveText(catalogText(text));
}

// TP-5.22 (A-119 Q-1, D-3): the links between sign-in, forgot and reset are client-side.
test.describe("TP-5.22: sign-in and reset links navigate without a page load and focus the new h1", () => {
  const forgotLink = (page: Page) =>
    page.locator("main").getByRole("link", { name: catalogText("Forgot password?") });

  async function openSignIn(page: Page): Promise<void> {
    await page.goto("/sign-in");
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
  }

  test("TP-5.22 (a): Email '  ada@example.com ', then Enter on Forgot password? → /forgot-password?email=ada%40example.com, the field 'ada@example.com', focus on the h1 'Reset your password', announced; no document load", async ({
    page,
  }) => {
    await openSignIn(page);
    await page.getByLabel(catalogText("Email")).fill("  ada@example.com ");
    await markDocument(page);

    await forgotLink(page).press("Enter");

    await expect(page).toHaveURL(
      (u) => u.pathname === "/forgot-password" && u.search === "?email=ada%40example.com",
    );
    await expectFocusedHeading(page, "Reset your password");
    await expect(page.getByLabel(catalogText("Email"))).toHaveValue("ada@example.com");
    expect(await marker(page)).toBe(1);
  });

  test("TP-5.22 (b): Email empty, then Enter on Forgot password? → /forgot-password with no email parameter, the field empty, focus on the h1, announced; no document load", async ({
    page,
  }) => {
    await openSignIn(page);
    await expect(page.getByLabel(catalogText("Email"))).toHaveValue("");
    await markDocument(page);

    await forgotLink(page).press("Enter");

    await expect(page).toHaveURL(
      (u) => u.pathname === "/forgot-password" && !u.searchParams.has("email"),
    );
    await expectFocusedHeading(page, "Reset your password");
    await expect(page.getByLabel(catalogText("Email"))).toHaveValue("");
    expect(await marker(page)).toBe(1);
  });

  test("TP-5.22 (c): a used link's page, then Enter on Request new link → /forgot-password, focus on the h1 'Reset your password', announced; no document load", async ({
    page,
    request,
  }) => {
    const user = await createUser(request);
    const token = await requestResetToken(request, user.email);
    const used = await request.post("/api/v1/auth/password-reset/confirm", {
      headers: WEB_CLIENT,
      data: { token, newPassword: NEW_PASSWORD, tokenDelivery: "body" },
    });
    expect(used.status(), await used.text()).toBe(200);
    await page.goto(`/reset-password#t=${token}`);
    const main = page.locator("main");
    await expect(
      main.getByText(looseText("This link has expired. Request a new one.")),
    ).toBeVisible();
    await markDocument(page);

    await main.getByRole("link", { name: catalogText("Request new link") }).press("Enter");

    await expect(page).toHaveURL((u) => u.pathname === "/forgot-password");
    await expectFocusedHeading(page, "Reset your password");
    expect(await marker(page)).toBe(1);
  });

  test("TP-5.22 (d): Privacy notice from /sign-in → focus on the new page's h1, announced; no document load", async ({
    page,
  }) => {
    await openSignIn(page);
    await markDocument(page);

    await page
      .locator("main")
      .getByRole("link", { name: catalogText("Privacy notice") })
      .press("Enter");

    await expect(page).toHaveURL((u) => u.pathname === "/privacy");
    await expectFocusedHeading(page, "Privacy notice");
    expect(await marker(page)).toBe(1);
  });
});

// TP-5.23 (A-119 Q-2): the reset page focuses the new state's h1 after a submit or Retry.
test.describe("TP-5.23: the reset page moves focus to the new state's h1", () => {
  test("TP-5.23 (a): 5 wrong codes → the 'Too many wrong codes. Request a new link.' panel, its h1 'Reset your password' focused", async ({
    page,
    request,
  }) => {
    const { email, auth } = await twoStepUser(page, request, "Reset Focus Person");
    await openResetLink(page, request, email);
    const main = page.locator("main");
    await newPasswordField(main).fill(NEW_PASSWORD);
    const codeField = main.getByLabel(catalogText("Code from your authenticator app"));

    for (let i = 0; i < 5; i += 1) {
      await codeField.fill(auth.wrongCode());
      const answer = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));
      await saveButton(page).click();
      expect((await answer).status()).toBe(400);
    }

    await expect(
      main.getByText(looseText("Too many wrong codes. Request a new link.")),
    ).toBeVisible();
    const h1 = page.locator("main h1");
    await expect(h1).toHaveText(catalogText("Reset your password"));
    await expect(h1).toBeFocused();
  });

  test("TP-5.23 (b): a preview 500, then Try again → the form, focus on 'Choose a new password'", async ({
    page,
    request,
  }) => {
    const { email } = await twoStepUser(page, request, "Reset Retry Person");
    const token = await requestResetToken(request, email);
    await page.route(
      "**/api/v1/auth/password-reset/preview",
      (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            defined: false,
            code: "INTERNAL",
            status: 500,
            message: "Internal error",
          }),
        }),
      { times: 1 },
    );
    await page.context().clearCookies();
    await page.goto(`/reset-password#t=${token}`);
    const retry = page.locator("main").getByRole("button", { name: catalogText("Try again") });
    await expect(retry).toBeVisible();
    const previewed = page.waitForResponse(isPost("/api/v1/auth/password-reset/preview"));

    await retry.click();

    expect((await previewed).status()).toBe(200);
    const h1 = page.locator("main h1");
    await expect(h1).toHaveText(catalogText("Choose a new password"));
    await expect(newPasswordField(page.locator("main"))).toBeVisible();
    await expect(h1).toBeFocused();
  });
});

// TP-5.25 (f) (A-119 Q-3): the token survives a reload of the tab.
test("TP-5.25 (f): open a valid link, reload, save → the form after the reload, then signed in on the home", async ({
  page,
  request,
}) => {
  const user = await createUser(request);
  const token = await requestResetToken(request, user.email);
  await page.goto(`/reset-password#t=${token}`);
  const main = page.locator("main");
  await expect(newPasswordField(main)).toBeVisible();

  await page.reload();

  await expect(page.locator("main h1")).toHaveText(catalogText("Choose a new password"));
  await expect(newPasswordField(main)).toBeVisible();
  await newPasswordField(main).fill(NEW_PASSWORD);
  const done = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));
  await saveButton(page).click();
  expect((await done).status()).toBe(200);
  await expect(page).toHaveURL((u) => u.pathname === "/");
  await signInByApi(request, user.email, NEW_PASSWORD);
});

// TP-5.28 (A-119 D-5): a signed-in visitor on a reset link is asked to sign out first.
test.describe("TP-5.28: a reset link opened while signed in", () => {
  const signedInAs = (email: string) =>
    looseText(`You're signed in as ${email}. Sign out to use this reset link.`);
  /** The notice's paragraph. */
  const signedInNotice = (page: Page, email: string) =>
    page.locator("main p").filter({ hasText: signedInAs(email) });

  /** Signs `email` in through the sign-in page and waits for the home. */
  async function signInThroughUi(page: Page, email: string): Promise<void> {
    await submitSignIn(page, email);
    await expect(page).toHaveURL((u) => u.pathname === "/");
  }

  /** Records the preview requests `page` sends. */
  function recordPreviews(page: Page): string[] {
    const previews: string[] = [];
    page.on("request", (r) => {
      if (
        r.method() === "POST" &&
        new URL(r.url()).pathname === "/api/v1/auth/password-reset/preview"
      ) {
        previews.push(r.url());
      }
    });
    return previews;
  }

  test("TP-5.28 (a), (b): signed in as A, B's link → 'You're signed in as <A>. Sign out to use this reset link.' (A's email alone in a <bdi dir=ltr>, no U+2068/U+2069) and no preview; Sign out and continue → the form with focus on its h1, then signed in as B", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Reset Signed In A" });
    const b = await createUser(request, { name: "Reset Signed In B" });
    await signInThroughUi(page, a.email);
    const token = await requestResetToken(request, b.email);
    const previews = recordPreviews(page);

    await page.goto(`/reset-password#t=${token}`);

    const main = page.locator("main");
    await expect(main.getByText(signedInAs(a.email))).toBeVisible();
    await expect(newPasswordField(main)).toHaveCount(0);
    expect(previews).toEqual([]);
    // A-121 B-1: the email in its own LTR <bdi>, and no isolation marks left in the sentence.
    const notice = signedInNotice(page, a.email);
    await expectEmailInBdi(notice, a.email);
    expect(await notice.textContent()).not.toMatch(ISOLATE_MARK);

    const previewed = page.waitForResponse(isPost("/api/v1/auth/password-reset/preview"));
    await main.getByRole("button", { name: catalogText("Sign out and continue") }).click();

    expect((await previewed).status()).toBe(200);
    await expect(newPasswordField(main)).toBeVisible();
    // A-121 G-2: focus moves to the form's <h1> once the preview settles.
    const h1 = page.locator("main h1");
    await expect(h1).toHaveText(catalogText("Choose a new password"));
    await expect(h1).toBeFocused();
    await newPasswordField(main).fill(NEW_PASSWORD);
    const done = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));
    await saveButton(page).click();
    expect((await done).status()).toBe(200);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    // The home greets the signed-in user by name.
    await expect(page.locator("main h1")).toHaveText(looseText(`Welcome, ${b.name}.`));
  });

  test("TP-5.28 (c): signed in as A, A's own link → the same 'You're signed in as <A>…' (email in a <bdi dir=ltr>) and no preview", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Reset Signed In Self" });
    await signInThroughUi(page, a.email);
    const token = await requestResetToken(request, a.email);
    const previews = recordPreviews(page);

    await page.goto(`/reset-password#t=${token}`);

    const main = page.locator("main");
    await expect(main.getByText(signedInAs(a.email))).toBeVisible();
    const notice = signedInNotice(page, a.email);
    await expectEmailInBdi(notice, a.email);
    expect(await notice.textContent()).not.toMatch(ISOLATE_MARK);
    await expect(
      main.getByRole("button", { name: catalogText("Sign out and continue") }),
    ).toBeVisible();
    await expect(newPasswordField(main)).toHaveCount(0);
    expect(previews).toEqual([]);
  });
});

// TP-5.30 (A-119 D-5, A-121): a failed sign-out keeps the signed-in notice.
test("TP-5.30: signed in as A, B's link, Sign out and continue with auth.signOut failing 500 → the platform's mutation text in the error summary; the notice and the button stay; no preview; A still signed in after a reload of /", async ({
  page,
  request,
}) => {
  const a = await createUser(request, { name: "Reset Sign Out Fails" });
  const b = await createUser(request, { name: "Reset Sign Out Other" });
  await submitSignIn(page, a.email);
  await expect(page).toHaveURL((u) => u.pathname === "/");
  const token = await requestResetToken(request, b.email);
  await page.route("**/api/v1/auth/sign-out", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        defined: false,
        code: "INTERNAL",
        status: 500,
        message: "Internal error",
      }),
    }),
  );
  const previews: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/v1/auth/password-reset/preview") previews.push(r.url());
  });
  await page.goto(`/reset-password#t=${token}`);
  const main = page.locator("main");
  const notice = main.getByText(
    looseText(`You're signed in as ${a.email}. Sign out to use this reset link.`),
  );
  await expect(notice).toBeVisible();
  const signOut = main.getByRole("button", { name: catalogText("Sign out and continue") });
  const failed = page.waitForResponse(isPost("/api/v1/auth/sign-out"));

  await signOut.click();

  expect((await failed).status()).toBe(500);
  // F-174 → P-F-203: a 500 on a mutation, outcome not stated.
  await expect(main.getByRole("alert")).toHaveText(
    looseText("We couldn't confirm this was saved. Check before trying again."),
  );
  await expect(notice).toBeVisible();
  await expect(signOut).toBeVisible();
  await expect(newPasswordField(main)).toHaveCount(0);
  expect(previews).toEqual([]);

  await page.unroute("**/api/v1/auth/sign-out");
  await page.goto("/");
  await expect(page.locator("main h1")).toHaveText(looseText(`Welcome, ${a.name}.`));
  expect(previews).toEqual([]);
});

// TP-5.29 (A-119 Q-1, A-121): the invite and two-step links to /sign-in are client-side.
test.describe("TP-5.29: invite and two-step links to /sign-in navigate without a page load and focus its h1", () => {
  test("TP-5.29 (a): an expired invitation's Sign in → /sign-in, focus on the h1 'Sign in', announced; no document load", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail(), state: "expired" });
    await page.goto(`/invite#t=${token}`);
    const main = page.locator("main");
    await expect(main.locator("h1")).toHaveText(catalogText("This invitation can't be used"));
    await markDocument(page);

    await main.getByRole("link", { name: catalogText("Sign in") }).press("Enter");

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expectFocusedHeading(page, "Sign in");
    expect(await marker(page)).toBe(1);
  });

  test("TP-5.29 (b): join's 'Already have an account? Sign in' → /sign-in, focus on the h1 'Sign in', announced; no document load", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await openInvitation(page, token);
    await markDocument(page);

    await page
      .locator("main")
      .getByRole("link", { name: catalogText("Already have an account? Sign in") })
      .press("Enter");

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expectFocusedHeading(page, "Sign in");
    expect(await marker(page)).toBe(1);
  });

  test("TP-5.29 (c): on /sign-in/two-step after the password step, Back to sign in → /sign-in, focus on the h1 'Sign in', announced; no document load", async ({
    page,
    request,
  }) => {
    const { email } = await twoStepUser(page, request, "Back Link Person");
    await signOutFromMenu(page);
    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await submitSignIn(page, email);
    await expect(page).toHaveURL((u) => u.pathname === "/sign-in/two-step");
    await expect(page.locator("main h1")).toHaveText(catalogText("Two-step verification"));
    await markDocument(page);

    await page
      .locator("main")
      .getByRole("link", { name: catalogText("Back to sign in") })
      .press("Enter");

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expectFocusedHeading(page, "Sign in");
    expect(await marker(page)).toBe(1);
  });
});

// TP-5.19 (A-113, A-115): the reset page's two-step branch and the plain form's rate limit.
test.describe("TP-5.19: the reset page with two-step, and its rate limit", () => {
  const STEP_UP_CODE = "Code from your authenticator app";
  const WRONG_CODE = "That code didn't work. Check your app and try again.";
  const RESET_DONE = "Password changed. You've been signed out everywhere else.";

  /** One toast (F-156's list item), with its action buttons. */
  const toastItem = (page: Page, text: RegExp) =>
    page.locator("ol > li").filter({ has: page.getByText(text) });

  /** Spends `codes` through auth.signIn and auth.verifyTwoStep (body delivery). */
  async function useRecoveryCodes(request: APIRequestContext, email: string, codes: string[]) {
    for (const recoveryCode of codes) {
      const signIn = await request.post("/api/v1/auth/sign-in", {
        headers: WEB_CLIENT,
        data: { email, password: E2E_PASSWORD, tokenDelivery: "body" },
      });
      expect(signIn.status(), await signIn.text()).toBe(200);
      const { challengeToken } = (await signIn.json()) as { challengeToken: string };
      const verify = await request.post("/api/v1/auth/two-step/verify", {
        headers: WEB_CLIENT,
        data: { challengeToken, recoveryCode, tokenDelivery: "body" },
      });
      expect(verify.status(), await verify.text()).toBe(200);
    }
  }

  test("TP-5.19 (a): the two-step user's link: the field labelled 'Code from your authenticator app'; a wrong code → 'That code didn't work…' on it with the new password kept; then the right code → the home with 'Password changed. You've been signed out everywhere else.'", async ({
    page,
    request,
  }) => {
    const { email, auth } = await twoStepUser(page, request, "Reset Code Person");
    await openResetLink(page, request, email);
    const main = page.locator("main");
    const codeField = main.getByLabel(catalogText(STEP_UP_CODE));
    await expect(codeField).toBeVisible();
    await newPasswordField(main).fill(NEW_PASSWORD);
    await codeField.fill(auth.wrongCode());
    const wrong = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));

    await saveButton(page).click();

    const wrongAnswer = await wrong;
    expect(wrongAnswer.status()).toBe(400);
    expect(await wrongAnswer.json()).toMatchObject({ code: "TWO_STEP_CODE_INVALID" });
    await expect(main.getByText(looseText(WRONG_CODE))).toBeVisible();
    // On the code field: its error, described by it (unanchored: a hint may come first).
    await expect(codeField).toHaveAttribute("aria-invalid", "true");
    await expect(codeField).toHaveAccessibleDescription(
      new RegExp(looseText(WRONG_CODE).source.slice(1, -1)),
    );
    await expect(newPasswordField(main)).toHaveValue(NEW_PASSWORD);

    await codeField.fill(await auth.nextCode());
    const right = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));
    await saveButton(page).click();

    expect((await right).status()).toBe(200);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(toastWith(page, looseText(RESET_DONE))).toBeVisible();
  });

  test("TP-5.19 (b): with 3 recovery codes left, a reset with a recovery code → 'Password changed…' and a persistent 'You used a recovery code. 2 codes left.' with Create new codes", async ({
    page,
    request,
  }) => {
    await page.clock.install();
    const { email, codes } = await twoStepUser(page, request, "Reset Recovery Person");
    await useRecoveryCodes(request, email, codes.slice(0, 7));
    // The 7 recovery_code_used emails queue ahead of the reset email; let them drain first.
    await expect
      .poll(async () => (await emailsTo(request, email, RECOVERY_USED_SUBJECT)).length, {
        timeout: 60_000,
        intervals: [500],
      })
      .toBe(7);
    await openResetLink(page, request, email);
    const main = page.locator("main");
    await newPasswordField(main).fill(NEW_PASSWORD);
    await main.getByRole("button", { name: catalogText("Use a recovery code instead") }).click();
    await main.getByLabel(catalogText("Recovery code")).fill(codes[7] ?? "");
    const done = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));

    await saveButton(page).click();

    const answer = await done;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(await answer.json()).toMatchObject({ status: "signed_in", recoveryCodesLeft: 2 });
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(toastWith(page, looseText(RESET_DONE))).toBeVisible();
    const left = toastItem(page, looseText("You used a recovery code. 2 codes left."));
    await expect(left).toBeVisible();
    await expect(left.getByRole("button", { name: catalogText("Create new codes") })).toBeVisible();
    // Persistent: still there well past the 6 s of a normal toast.
    await page.clock.runFor(20_000);
    await expect(left).toBeVisible();
  });

  test("TP-5.19 (c): without two-step, a 429 (Retry-After 30) → the rate-limit notice and Save password disabled; submitting again sends nothing; after 30 s it is enabled and the request is sent", async ({
    page,
    request,
  }) => {
    await page.clock.install();
    const user = await createUser(request);
    const confirms: string[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (r.method() === "POST" && path === "/api/v1/auth/password-reset/confirm") {
        confirms.push(r.url());
      }
    });
    const limited = async (route: Route) =>
      route.fulfill({
        status: 429,
        headers: { "Retry-After": "30" },
        contentType: "application/json",
        body: JSON.stringify({
          defined: true,
          code: "RATE_LIMITED",
          status: 429,
          message: "Too many requests",
          data: { retryAfterSeconds: 30 },
        }),
      });
    await page.route("**/api/v1/auth/password-reset/confirm", limited);
    await openResetLink(page, request, user.email);
    const main = page.locator("main");
    await expect(main.getByLabel(catalogText(STEP_UP_CODE))).toHaveCount(0);
    await newPasswordField(main).fill(NEW_PASSWORD);

    await saveButton(page).click();

    const notice = main.getByRole("status").filter({ hasText: /Too many attempts/ });
    await expect(notice).toBeVisible();
    await expect(saveButton(page)).toBeDisabled();
    // A second request would show up after the key press: give it 1.5 s (real time).
    const another = page
      .waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === "/api/v1/auth/password-reset/confirm",
        { timeout: 1_500 },
      )
      .then(
        () => true,
        (e: unknown) => {
          if (e instanceof Error && e.name === "TimeoutError") return false;
          throw e;
        },
      );
    await newPasswordField(main).press("Enter");
    expect(await another).toBe(false);
    await expect(saveButton(page)).toBeDisabled();
    expect(confirms).toHaveLength(1);

    await page.unroute("**/api/v1/auth/password-reset/confirm", limited);
    await page.clock.runFor(30_000);
    await expect(saveButton(page)).toBeEnabled();
    const sent = page.waitForResponse(isPost("/api/v1/auth/password-reset/confirm"));
    await saveButton(page).click();

    expect((await sent).status()).toBe(200);
    expect(confirms).toHaveLength(2);
    await expect(page).toHaveURL((u) => u.pathname === "/");
  });
});
