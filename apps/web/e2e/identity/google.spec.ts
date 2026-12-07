// S-6 Google sign-in in the browser (identity LLD §8.1, F-155 to F-161, F-164's Google and password
// sections, F-166's google factor, F-176; HLD J-18 to J-20; §10.1's e2e fake Google): TP-6.30 to
// TP-6.32, TP-6.34, TP-6.38, TP-6.39, TP-6.44 (A-126), TP-6.46 (A-127, A-135), TP-6.53 (A-131),
// TP-6.54 (A-132), TP-6.56 (A-133), TP-6.57 (A-134), plus extra cases ending in "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
//
// - Pages that use Google open http://localhost:<E2E_WEB_PORT> (§10.1 "Origins"); 127.0.0.1 isn't
//   an app origin, so auth.methods answers `unavailable` there.
// - "Google" is §10.1's fake: its authorize route reads the `e2e_google_account` cookie (base64url
//   JSON { sub, email, emailVerified, name }, or with "cancel": true) set on the web origin.
import { createPublicKey, randomUUID, verify, type JsonWebKey } from "node:crypto";
import type { APIRequestContext, Locator, Route } from "@playwright/test";
import {
  catalogText,
  createInvitation,
  createUser,
  E2E_PASSWORD,
  enableTwoStep,
  expect,
  expectEmailInBdi,
  isPost,
  looseText,
  openInvitation,
  signInByApi,
  signOutFromMenu,
  signUpThroughUi,
  submitSignIn,
  test,
  toastWith,
  twoStepSection,
  unconfirmSessions,
  uniqueEmail,
  WEB_CLIENT,
  type Page,
} from "../identity.js";

test.describe.configure({ timeout: 120_000 });

const WEB_PORT = process.env["E2E_WEB_PORT"] ?? "4173";
const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;
const LOOPBACK_ORIGIN = `http://127.0.0.1:${WEB_PORT}`;
const E2E_CLIENT_ID = "e2e-signin.apps.googleusercontent.com";

test.use({ baseURL: WEB_ORIGIN });

const CONTINUE_WITH_GOOGLE = "Continue with Google";
const THIS_COMPUTER_ONLY = "Works only in a browser on the computer that hosts this app.";
const CANCELLED = "Google sign-in was cancelled.";
const CONNECTED = "Google sign-in connected.";
const CONFIRMED = "Confirmed. You can continue now.";
const DISCONNECT_CONFIRM = "Disconnect Google? You'll sign in with your email and password.";
const NEED_PASSWORD = "Add a password first, so you can still sign in.";
const PASSWORD_ADDED = "Password added. You can now sign in with your email and password too.";
const AUTO_LINKED = "Google sign-in is now connected to your account.";
/** error.googleAccountInUse: Settings' one sentence. */
const IN_USE = "This Google account is already used by another account.";
/** invite.googleAccountInUse (A-132): the invitation page's two sentences. */
const INVITE_IN_USE =
  "This Google account is already used by another account. Use a different Google account or a password.";
/** google.disconnected (A-123 (11), confirmed by the owner 2026-12-06). */
const DISCONNECTED = "Google sign-in disconnected.";
/** In the server's common-password list (LD-5), 12 characters. */
const COMMON_PASSWORD = "password1234";
const CONFIRM_ITS_YOU = "Confirm it's you";
/** 12+ characters, not common, without an e2e email's local part. */
const ADDED_PASSWORD = "harbour pebble lighthouse";

interface GoogleAccount {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  cancel?: boolean;
}

/** A Google account with a fresh sub; verified unless `overrides` say otherwise. */
function googleAccount(overrides: Partial<GoogleAccount> = {}): GoogleAccount {
  return {
    sub: `e2e-sub-${randomUUID()}`,
    email: uniqueEmail(),
    emailVerified: true,
    name: "Gia Google",
    ...overrides,
  };
}

/** Sets §10.1's `e2e_google_account` cookie on the web origin: the account "Google" answers with. */
async function useGoogleAccount(page: Page, account: GoogleAccount): Promise<void> {
  const value = Buffer.from(JSON.stringify(account)).toString("base64url");
  await page.context().addCookies([{ name: "e2e_google_account", value, url: WEB_ORIGIN }]);
}

/** The JSON body of the next POST to `path`, recorded as the request leaves. */
function nextBody(page: Page, path: string): Promise<unknown> {
  return page
    .waitForRequest((r) => new URL(r.url()).pathname === path && r.method() === "POST")
    .then((r) => r.postDataJSON() as unknown);
}

/** F-164's Google section: the `<section aria-labelledby>` region named by its h2 "Google". */
const googleSection = (page: Page): Locator =>
  page.locator("main").getByRole("region", { name: catalogText("Google") });

/** F-164's password section, named by its h2 "Password" (A-113). */
const passwordSection = (page: Page): Locator =>
  page.locator("main").getByRole("region", { name: catalogText("Password") });

/** `text` anywhere in a string, tolerating ar-XB's marks (looseText without its anchors). */
const containingText = (text: string): RegExp => new RegExp(looseText(text).source.slice(1, -1));

/** `a` comes before `b` in document order (each locator one element). */
async function expectBefore(a: Locator, b: Locator): Promise<void> {
  await expect(a).toHaveCount(1);
  await expect(b).toHaveCount(1);
  const other = await b.elementHandle();
  expect(
    await a.evaluate((el, o) => (el.compareDocumentPosition(o as Node) & 4) !== 0, other),
  ).toBe(true);
}

/** Each locator comes before the next in document order. */
async function expectInOrder(...items: Locator[]): Promise<void> {
  for (let i = 1; i < items.length; i += 1) {
    const [a, b] = [items[i - 1], items[i]];
    if (a !== undefined && b !== undefined) await expectBefore(a, b);
  }
}

async function openSecurity(page: Page): Promise<void> {
  await page.goto("/settings/security");
  await expect(page.locator("main h1")).toHaveText(looseText("Sign-in & security"));
}

/**
 * Signs a new user up from an invitation with Google (F-159, F-161): Continue with Google →
 * set-up without a password → Create account → the first-run home. Returns the user's email
 * (the invited one) and the Google account.
 */
async function signUpWithGoogle(
  page: Page,
  request: APIRequestContext,
  name: string,
): Promise<{ email: string; google: GoogleAccount }> {
  const email = uniqueEmail();
  const google = googleAccount({ name });
  const { token } = await createInvitation(request, { email });
  await useGoogleAccount(page, google);
  await openInvitation(page, token);
  await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
  await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
  await page.getByRole("button", { name: catalogText("Create account") }).click();
  await expect(page).toHaveURL((u) => u.pathname === "/");
  await expect(page.locator("main h1")).toHaveText(looseText(`Welcome, ${name}.`));
  return { email, google };
}

/** F-166's "Confirm it's you" dialog. */
const confirmItsYou = (page: Page): Locator =>
  page.getByRole("dialog").filter({ has: page.getByText(catalogText(CONFIRM_ITS_YOU)) });

/** Waits for the toast showing `text` and checks its tone (the toaster's `data-tone`). */
async function expectToast(
  page: Page,
  tone: "success" | "error" | "info",
  text: RegExp,
): Promise<void> {
  const message = toastWith(page, text);
  await expect(message).toBeVisible();
  await expect(message.locator("xpath=ancestor::*[@data-tone][1]")).toHaveAttribute(
    "data-tone",
    tone,
  );
}

/** Connect Google from Sign-in & security for the signed-in user (fresh step-up); waits for "Connected as". */
async function connectGoogle(page: Page, google: GoogleAccount): Promise<void> {
  await useGoogleAccount(page, google);
  await openSecurity(page);
  await googleSection(page)
    .getByRole("button", { name: catalogText("Connect Google") })
    .click();
  await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
  await expect(
    googleSection(page).getByText(looseText(`Connected as ${google.email}`)),
  ).toBeVisible();
}

/** Every main-frame URL the page goes through (loads and history changes). */
function recordUrls(page: Page): string[] {
  const urls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) urls.push(frame.url());
  });
  return urls;
}

/** A user whose verified address Google sign-in auto-linked to `google`; signed out after. */
async function userLinkedTo(
  page: Page,
  request: APIRequestContext,
  google: GoogleAccount,
): Promise<void> {
  const owner = await createUser(request, { name: "Owner Of Google" });
  await useGoogleAccount(page, { ...google, email: owner.email });
  await page.goto("/sign-in");
  await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
  await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Owner Of Google."));
  await signOutFromMenu(page);
  await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
}

test.describe("TP-6.30: the Google button follows auth.methods", () => {
  test("TP-6.30: on http://127.0.0.1 (not an app origin) auth.methods answers unavailable and the sign-in page has no Google button", async ({
    page,
  }) => {
    const methods = page.waitForResponse(isPost("/api/v1/auth/methods"));

    await page.goto(`${LOOPBACK_ORIGIN}/sign-in`);

    const answer = await methods;
    expect(answer.status()).toBe(200);
    expect(await answer.json()).toEqual({ password: true, google: "unavailable" });
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await expect(page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) })).toHaveCount(
      0,
    );
    await expect(page.getByText(catalogText(THIS_COMPUTER_ONLY))).toHaveCount(0);
  });

  test("TP-6.30: on http://localhost (an app origin) the button shows, without the this-computer note", async ({
    page,
  }) => {
    const methods = page.waitForResponse(isPost("/api/v1/auth/methods"));

    await page.goto("/sign-in");

    const answer = await methods;
    expect(await answer.json()).toEqual({ password: true, google: "available" });
    await expect(
      page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }),
    ).toBeVisible();
    await expect(page.getByText(catalogText(THIS_COMPUTER_ONLY))).toHaveCount(0);
  });

  test("TP-6.30: auth.methods fulfilled with this_computer_only → the button plus the note 'Works only in a browser on the computer that hosts this app.'", async ({
    page,
  }) => {
    await page.route("**/api/v1/auth/methods", (route) =>
      route.fulfill({ status: 200, json: { password: true, google: "this_computer_only" } }),
    );

    await page.goto("/sign-in");

    await expect(
      page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }),
    ).toBeVisible();
    await expect(page.getByText(catalogText(THIS_COMPUTER_ONLY))).toBeVisible();
  });
});

test.describe("TP-6.46: sign-in's order and the Google hint; join's order (F-155, F-159, F-160; A-127)", () => {
  const GOOGLE_HINT = "Signed up with Google? Use Continue with Google.";
  const INVITE_ONLY = "You need an invitation to join. Got one? Open the link in the email.";
  const INVALID_CREDENTIALS = "Email or password is incorrect.";

  const main = (page: Page): Locator => page.locator("main");
  const googleButton = (page: Page): Locator =>
    main(page).getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) });
  const orText = (page: Page): Locator => main(page).getByText(catalogText("or"));
  const hint = (page: Page): Locator => main(page).getByText(catalogText(GOOGLE_HINT));
  const emailField = (page: Page): Locator => main(page).getByLabel(catalogText("Email"));
  const passwordInput = (page: Page): Locator => main(page).getByLabel(catalogText("Password"));
  const forgot = (page: Page): Locator =>
    main(page).getByRole("link", { name: catalogText("Forgot password?") });
  const signInButton = (page: Page): Locator =>
    main(page).getByRole("button", { name: catalogText("Sign in") });
  const inviteOnly = (page: Page): Locator => main(page).getByText(catalogText(INVITE_ONLY));
  const privacy = (page: Page): Locator =>
    page.getByRole("link", { name: catalogText("Privacy notice") });

  /** Matches a POST request to `path`. */
  const isPostRequest =
    (path: string) =>
    (r: { url(): string; method(): string }): boolean =>
      new URL(r.url()).pathname === path && r.method() === "POST";

  /** Every POST the page sends to `path` from now on. */
  function recordPosts(page: Page, path: string): string[] {
    const sent: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === path && r.method() === "POST") sent.push(r.url());
    });
    return sent;
  }

  test("TP-6.46 (a): Google available → h1, Continue with Google, 'or' (below the button), Email, Password, Forgot password?, Sign in, the Google hint, the invite-only note, Privacy notice, in document order; one auth/methods request", async ({
    page,
  }) => {
    const methods = recordPosts(page, "/api/v1/auth/methods");

    await page.goto("/sign-in");

    await expect(googleButton(page)).toBeVisible();
    await expect(hint(page)).toBeVisible();
    await expectInOrder(
      main(page).locator("h1"),
      googleButton(page),
      orText(page),
      emailField(page),
      passwordInput(page),
      forgot(page),
      signInButton(page),
      hint(page),
      inviteOnly(page),
      privacy(page),
    );
    const button = await googleButton(page).boundingBox();
    const or = await orText(page).boundingBox();
    expect(button).not.toBeNull();
    expect(or).not.toBeNull();
    if (button !== null && or !== null)
      expect(or.y).toBeGreaterThanOrEqual(button.y + button.height);
    expect(methods).toHaveLength(1);
  });

  test("TP-6.46 (b): this_computer_only → the button, google.thisComputerOnly, 'or', then Email; the hint shown", async ({
    page,
  }) => {
    await page.route("**/api/v1/auth/methods", (route) =>
      route.fulfill({ status: 200, json: { password: true, google: "this_computer_only" } }),
    );

    await page.goto("/sign-in");

    await expect(googleButton(page)).toBeVisible();
    await expectInOrder(
      googleButton(page),
      main(page).getByText(catalogText(THIS_COMPUTER_ONLY)),
      orText(page),
      emailField(page),
    );
    await expect(hint(page)).toBeVisible();
  });

  test("TP-6.46 (c): Google unavailable (http://127.0.0.1) → no Continue with Google, no 'or', no hint; Email, Forgot password?, Sign in, the invite-only note in order", async ({
    page,
  }) => {
    const methods = page.waitForResponse(isPost("/api/v1/auth/methods"));

    await page.goto(`${LOOPBACK_ORIGIN}/sign-in`);

    expect(await (await methods).json()).toMatchObject({ google: "unavailable" });
    await expect(emailField(page)).toBeVisible();
    await expect(googleButton(page)).toHaveCount(0);
    await expect(orText(page)).toHaveCount(0);
    await expect(hint(page)).toHaveCount(0);
    await expectInOrder(emailField(page), forgot(page), signInButton(page), inviteOnly(page));
  });

  test("TP-6.46 (d): Enter in the password field submits the password sign-in, not Google: one auth/sign-in, no auth/google/start, error.invalidCredentials in the summary, the hint still shown", async ({
    page,
  }) => {
    const signIns = recordPosts(page, "/api/v1/auth/sign-in");
    const starts = recordPosts(page, "/api/v1/auth/google/start");
    await page.goto("/sign-in");
    await expect(googleButton(page)).toBeVisible();
    await emailField(page).fill(uniqueEmail());
    await passwordInput(page).fill("not the right password");
    const answered = page.waitForResponse(isPost("/api/v1/auth/sign-in"));

    await passwordInput(page).press("Enter");

    await answered;
    await expect(main(page).getByRole("alert")).toContainText(containingText(INVALID_CREDENTIALS));
    expect(signIns).toHaveLength(1);
    expect(starts).toEqual([]);
    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(hint(page)).toBeVisible();
  });

  test("TP-6.46 (e): join on http://localhost → Continue with Google before Use a password, no 'or'", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });

    await openInvitation(page, token);

    await expect(googleButton(page)).toBeVisible();
    await expectBefore(
      googleButton(page),
      main(page).getByRole("button", { name: catalogText("Use a password") }),
    );
    await expect(orText(page)).toHaveCount(0);
  });

  test("TP-6.46 (f): while auth.methods is held → the h1, Email, Password, Forgot password?, Sign in and the invite-only note show, with no Continue with Google, no 'or' and no hint; once it answers available, all three show in (a)'s order (F-155, F-160; A-135)", async ({
    page,
  }) => {
    const held: Route[] = [];
    await page.route("**/api/v1/auth/methods", (route) => {
      held.push(route);
    });

    await page.goto("/sign-in");
    await expect.poll(() => held.length).toBe(1);

    await expect(main(page).locator("h1")).toHaveText(catalogText("Sign in"));
    await expect(emailField(page)).toBeVisible();
    await expect(passwordInput(page)).toBeVisible();
    await expect(forgot(page)).toBeVisible();
    await expect(signInButton(page)).toBeVisible();
    await expect(inviteOnly(page)).toBeVisible();
    await expect(googleButton(page)).toHaveCount(0);
    await expect(orText(page)).toHaveCount(0);
    await expect(hint(page)).toHaveCount(0);

    await held[0]?.fulfill({ status: 200, json: { password: true, google: "available" } });

    await expect(googleButton(page)).toBeVisible();
    await expect(orText(page)).toBeVisible();
    await expect(hint(page)).toBeVisible();
    await expectInOrder(
      main(page).locator("h1"),
      googleButton(page),
      orText(page),
      emailField(page),
      passwordInput(page),
      forgot(page),
      signInButton(page),
      hint(page),
      inviteOnly(page),
      privacy(page),
    );
  });

  test("TP-6.46 (f): while auth.methods is held, Email is prefilled with the stored last email (F-155)", async ({
    page,
  }) => {
    const last = uniqueEmail();
    await page.addInitScript((email) => {
      localStorage.setItem("budmon.lastEmail", email);
    }, last);
    const held: Route[] = [];
    await page.route("**/api/v1/auth/methods", (route) => {
      held.push(route);
    });

    await page.goto("/sign-in");
    await expect.poll(() => held.length).toBe(1);

    await expect(emailField(page)).toHaveValue(last);
    await expect(googleButton(page)).toHaveCount(0);
  });

  test("TP-6.46 (g): auth.methods failing with 500 → after the failed answer has rendered, the same form visible and usable, with no Continue with Google, no 'or' and no hint (F-155, F-160; A-135)", async ({
    page,
  }) => {
    await page.route("**/api/v1/auth/methods", (route) =>
      route.fulfill({
        status: 500,
        json: { defined: true, code: "INTERNAL", status: 500, message: "Internal error" },
      }),
    );
    const finished = page.waitForEvent("requestfinished", isPostRequest("/api/v1/auth/methods"));

    await page.goto("/sign-in");
    await finished;
    // Two frames after the failed answer, so the query's error state has rendered.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          }),
        ),
    );

    await expect(main(page).locator("h1")).toHaveText(catalogText("Sign in"));
    await expect(emailField(page)).toBeVisible();
    await expect(passwordInput(page)).toBeVisible();
    await expect(forgot(page)).toBeVisible();
    await expect(signInButton(page)).toBeVisible();
    await expect(inviteOnly(page)).toBeVisible();
    await expect(googleButton(page)).toHaveCount(0);
    await expect(orText(page)).toHaveCount(0);
    await expect(hint(page)).toHaveCount(0);
    await emailField(page).fill("someone@example.invalid");
    await passwordInput(page).fill("not the right password");
    await expect(emailField(page)).toHaveValue("someone@example.invalid");
    await expect(signInButton(page)).toBeEnabled();
  });
});

test.describe("TP-6.32: Google flows through the e2e fake Google", () => {
  test("TP-6.32: web sign-in with a linked Google account → home (the first Google sign-in links the verified address, the second signs in by the link)", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Linked Person" });
    await useGoogleAccount(page, googleAccount({ email: user.email }));
    // First Google sign-in: the verified address links (D-7 rule 2) and signs in.
    await page.goto("/sign-in");
    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Linked Person."));
    await signOutFromMenu(page);
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));

    const start = nextBody(page, "/api/v1/auth/google/start");
    const complete = page.waitForResponse(isPost("/api/v1/auth/google/complete"));
    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    expect(await start).toMatchObject({ intent: "sign_in" });
    const answer = await complete;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(await answer.json()).toMatchObject({ status: "signed_in" });
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Linked Person."));
  });

  test("TP-6.32: sign-up from an invitation: Continue with Google → set-up without a password, the Google email line and the name prefilled → Create account → the first-run home", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const google = googleAccount({ name: "Gia Google" });
    const { token } = await createInvitation(request, { email });
    await useGoogleAccount(page, google);
    await openInvitation(page, token);

    const start = nextBody(page, "/api/v1/auth/google/start");
    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    expect(await start).toEqual({ intent: "sign_up", invitationToken: token, returnTo: "/invite" });
    await expect(page).toHaveURL((u) => u.pathname === "/invite");
    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
    await expect(
      page.getByText(looseText(`You'll sign in with Google as ${google.email}.`)),
    ).toBeVisible();
    await expect(page.getByLabel(catalogText("Your name"))).toHaveValue("Gia Google");
    await expect(page.locator("main").getByLabel(catalogText("Password"))).toHaveCount(0);

    const accept = nextBody(page, "/api/v1/invitations/accept");
    await page.getByRole("button", { name: catalogText("Create account") }).click();

    expect(await accept).toMatchObject({
      token,
      displayName: "Gia Google",
      method: { kind: "google", ticket: expect.stringMatching(/^bmt_[A-Za-z0-9_-]{43}$/) },
    });
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Gia Google."));
    await expect(page.getByText(catalogText("Add your first account to start."))).toBeVisible();
  });

  test("TP-6.32: link from Settings: Connect Google → back on Sign-in & security with the toast 'Google sign-in connected.' and 'Connected as {email}'", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, "Link Person");
    const google = googleAccount();
    await useGoogleAccount(page, google);
    await openSecurity(page);
    await expect(googleSection(page).getByText(catalogText("Not connected"))).toBeVisible();

    const start = nextBody(page, "/api/v1/me/google/start");
    const complete = page.waitForResponse(isPost("/api/v1/me/google/complete"));
    await googleSection(page)
      .getByRole("button", { name: catalogText("Connect Google") })
      .click();

    expect(await start).toMatchObject({ intent: "link" });
    const answer = await complete;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(await answer.json()).toMatchObject({ status: "linked" });
    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expect(toastWith(page, looseText(CONNECTED))).toBeVisible();
    await expect(
      googleSection(page).getByText(looseText(`Connected as ${google.email}`)),
    ).toBeVisible();
    await expect(googleSection(page).getByText(catalogText("Not connected"))).toHaveCount(0);
  });

  test("TP-6.32: a Google-only user's Turn on with a stale step-up asks for Google, returns to /settings/security/two-step with 'Confirmed. You can continue now.' and the setup proceeds", async ({
    page,
    request,
  }) => {
    const { email } = await signUpWithGoogle(page, request, "Only Google");
    await openSecurity(page);
    await unconfirmSessions(request, email);

    await twoStepSection(page)
      .getByRole("button", { name: catalogText("Turn on") })
      .click();
    await expect(page).toHaveURL((u) => u.pathname === "/settings/security/two-step");
    const stepUp = page
      .getByRole("dialog")
      .filter({ has: page.getByText(catalogText(CONFIRM_ITS_YOU)) });
    await expect(stepUp).toBeVisible();
    await expect(stepUp.getByLabel(catalogText("Password"))).toHaveCount(0);

    const start = nextBody(page, "/api/v1/me/google/start");
    const complete = page.waitForResponse(isPost("/api/v1/me/google/complete"));
    const setup = page.waitForResponse(
      (r) => isPost("/api/v1/me/two-step/setup")(r) && r.status() === 200,
    );
    await stepUp.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    expect(await start).toEqual({ intent: "confirm", returnTo: "/settings/security/two-step" });
    const answer = await complete;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(await answer.json()).toMatchObject({
      status: "confirmed",
      returnTo: "/settings/security/two-step",
    });
    await expect(page).toHaveURL((u) => u.pathname === "/settings/security/two-step");
    await expect(toastWith(page, looseText(CONFIRMED))).toBeVisible();
    const { secret } = (await (await setup).json()) as { secret: string };
    await expect(page.locator("main").getByText(secret, { exact: true })).toBeVisible();
  });

  test("TP-6.32: a cancelled flow (\"cancel\": true) shows 'Google sign-in was cancelled.' on the sign-in page", async ({
    page,
  }) => {
    await useGoogleAccount(page, googleAccount({ cancel: true }));
    await page.goto("/sign-in");

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    await expect(page.getByText(catalogText(CANCELLED))).toBeVisible();
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await expect(page.getByLabel(catalogText("Email"))).toBeVisible();
  });
});

test.describe("TP-6.44: set-up's email lines and Choose another way (F-159, A-126; HLD J-2, S-6)", () => {
  /** setup.back (A-126, confirmed by the owner). */
  const SETUP_BACK = "Choose another way";
  const GOOGLE_AS = "You'll sign in with Google as";
  const exactly = (text: string): RegExp =>
    new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

  const setupBack = (page: Page): Locator =>
    page.locator("main").getByRole("button", { name: catalogText(SETUP_BACK) });
  const nameField = (page: Page): Locator => page.getByLabel(catalogText("Your name"));
  const passwordField = (page: Page): Locator =>
    page.locator("main").getByLabel(catalogText("Password"));
  const currencyField = (page: Page): Locator =>
    page.getByRole("combobox", { name: catalogText("Base currency") });
  /** A `<p>` in <main> holding a `<bdi dir="ltr">` whose whole text is `email`. */
  const emailParagraph = (page: Page, email: string): Locator =>
    page
      .locator("main p")
      .filter({ has: page.locator('bdi[dir="ltr"]', { hasText: exactly(email) }) });

  /** The setup.back button: a type="button" outside every [data-button-row], labelled as the catalog. */
  async function expectSetupBack(page: Page): Promise<void> {
    const back = setupBack(page);
    await expect(back).toHaveCount(1);
    await expect(back).toHaveAttribute("type", "button");
    expect(await back.evaluate((el) => el.closest("[data-button-row]") === null)).toBe(true);
  }

  async function expectSetup(page: Page): Promise<void> {
    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
  }

  async function expectJoin(page: Page): Promise<void> {
    await expect(page.locator("main h1")).toHaveText(catalogText("You've been invited"));
  }

  /** Every request to /api/ the page sends from now on. */
  function recordApi(page: Page): string[] {
    const sent: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/api/")) sent.push(r.url());
    });
    return sent;
  }

  /** A fresh invitation for a unique address, opened, then Continue with Google as `googleEmail` → set-up. */
  async function googleSetUp(
    page: Page,
    request: APIRequestContext,
    googleEmail: (invited: string) => string,
  ): Promise<{ invited: string; google: GoogleAccount; token: string }> {
    const invited = uniqueEmail();
    const { token } = await createInvitation(request, { email: invited });
    const google = googleAccount({ email: googleEmail(invited), name: "Mona G" });
    await useGoogleAccount(page, google);
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
    await expectSetup(page);
    return { invited, google, token };
  }

  /** Picks `code` in the Base currency combobox. */
  async function pickCurrency(page: Page, code: string): Promise<void> {
    const field = currencyField(page);
    await field.click();
    await field.press("ControlOrMeta+a");
    await page.keyboard.type(code);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(field).toHaveValue(new RegExp(`^${code}\\b`));
  }

  test("TP-6.44 (a): a Google email equal to the invited one ignoring case → set-up shows the invited email in <bdi dir=ltr>, no 'You'll sign in with Google as', no password field, name 'Mona G'", async ({
    page,
    request,
  }) => {
    const { invited } = await googleSetUp(page, request, (e) => e.toUpperCase());

    await expectEmailInBdi(emailParagraph(page, invited), invited);
    await expect(page.locator("main")).not.toContainText(containingText(GOOGLE_AS));
    await expect(passwordField(page)).toHaveCount(0);
    await expect(nameField(page)).toHaveValue("Mona G");
    await expectSetupBack(page);
  });

  test("TP-6.44 (b): another Google email → the invited email's paragraph, then 'You'll sign in with Google as {google}.' with the Google email in <bdi dir=ltr>, both before the name field", async ({
    page,
    request,
  }) => {
    const other = uniqueEmail();
    const { invited } = await googleSetUp(page, request, () => other);

    const invitedLine = emailParagraph(page, invited);
    await expectEmailInBdi(invitedLine, invited);
    await expect(invitedLine).not.toContainText(containingText(GOOGLE_AS));
    const googleLine = emailParagraph(page, other);
    await expect(googleLine).toHaveText(looseText(`${GOOGLE_AS} ${other}.`));
    await expectEmailInBdi(googleLine, other);
    await expectBefore(invitedLine, googleLine);
    await expectBefore(googleLine, nameField(page));
    await expect(passwordField(page)).toHaveCount(0);
    await expectSetupBack(page);
  });

  test("TP-6.44 (c): from (b)'s set-up, Choose another way → join (h1 focused, no alert, no google.cancelled), no request; Use a password → the password field, name 'Mona G' kept, no Google line; Create account sends method.kind password → home", async ({
    page,
    request,
  }) => {
    const { token } = await googleSetUp(page, request, () => uniqueEmail());
    const sent = recordApi(page);

    await setupBack(page).click();

    await expectJoin(page);
    await expect(page.locator("main h1")).toBeFocused();
    await expect(page.locator("main [role=alert]")).toHaveCount(0);
    await expect(page.getByText(catalogText(CANCELLED))).toHaveCount(0);
    expect(sent).toEqual([]);

    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expectSetup(page);
    await expect(passwordField(page)).toBeVisible();
    await expect(nameField(page)).toHaveValue("Mona G");
    await expect(page.locator("main")).not.toContainText(containingText(GOOGLE_AS));
    await expectSetupBack(page);
    await passwordField(page).fill(E2E_PASSWORD);
    const accept = nextBody(page, "/api/v1/invitations/accept");
    await page.getByRole("button", { name: catalogText("Create account") }).click();

    expect(await accept).toMatchObject({ token, method: { kind: "password" } });
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Mona G."));
  });

  test("TP-6.44 (d): password path: name 'Ann', a password and another currency typed, Choose another way, then Use a password again → the same name, password and currency, no field errors", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expectSetup(page);
    await expectSetupBack(page);
    await expect(currencyField(page)).not.toHaveValue(/^EGP\b/);
    await nameField(page).fill("Ann");
    await passwordField(page).fill(E2E_PASSWORD);
    await pickCurrency(page, "EGP");

    await setupBack(page).click();
    await expectJoin(page);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();

    await expectSetup(page);
    await expect(nameField(page)).toHaveValue("Ann");
    await expect(passwordField(page)).toHaveValue(E2E_PASSWORD);
    await expect(currencyField(page)).toHaveValue(/^EGP\b/);
    await expect(page.locator('main [aria-invalid="true"]')).toHaveCount(0);
    await expect(page.locator("main [role=alert]")).toHaveCount(0);
    await expectSetupBack(page);
  });

  test("TP-6.44 (e): Choose another way while the accept is in flight is ignored: still set-up until the accept answers, then home", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      reached = resolve;
    });
    // The accept is held until released (the LLD's 2 s delay, without a timer).
    await page.route("**/api/v1/invitations/accept", async (route) => {
      reached();
      await gate;
      await route.continue();
    });
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expectSetup(page);
    await expectSetupBack(page);
    await nameField(page).fill("Ann");
    await passwordField(page).fill(E2E_PASSWORD);

    await page.getByRole("button", { name: catalogText("Create account") }).click();
    await held;
    // Ignored while busy; force skips the enabled check, in case it's disabled meanwhile.
    await setupBack(page).click({ force: true });

    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
    expect(new URL(page.url()).pathname).toBe("/invite");
    release();
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Ann."));
  });

  test("TP-6.44 (f): a hashchange to another invitation resets set-up's values: B's join, then Use a password → an empty name and the default currency", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    const second = uniqueEmail();
    const b = await createInvitation(request, { email: second });
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expectSetup(page);
    await expectSetupBack(page);
    const defaultCurrency = await currencyField(page).inputValue();
    expect(defaultCurrency).not.toMatch(/^EGP\b/);
    await nameField(page).fill("Ann");
    await pickCurrency(page, "EGP");

    await page.evaluate((hash) => {
      location.hash = hash;
    }, `#t=${b.token}`);

    await expectJoin(page);
    await expect(emailParagraph(page, second)).toHaveCount(1);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expectSetup(page);
    await expect(nameField(page)).toHaveValue("");
    await expect(currencyField(page)).toHaveValue(defaultCurrency);
    await expectSetupBack(page);
  });
});

test.describe("TP-6.31: disconnecting Google (F-164, HLD J-20; A-123)", () => {
  /** A signed-up password user with a connected Google account, on Sign-in & security. */
  async function linkedPasswordUser(
    page: Page,
    request: APIRequestContext,
    name: string,
  ): Promise<{ email: string; google: GoogleAccount }> {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, name);
    const google = googleAccount();
    await connectGoogle(page, google);
    return { email, google };
  }

  /** Confirms the disconnect dialog and checks F-164's success: state, toast, focus. */
  async function confirmDisconnect(page: Page): Promise<void> {
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(looseText(DISCONNECT_CONFIRM))).toBeVisible();
    const disconnect = page.waitForResponse(isPost("/api/v1/me/google/disconnect"));
    await dialog.getByRole("button", { name: catalogText("Disconnect") }).click();

    const answer = await disconnect;
    expect(answer.status(), await answer.text()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(googleSection(page).getByText(catalogText("Not connected"))).toBeVisible();
    await expect(
      googleSection(page).getByRole("button", { name: catalogText("Connect Google") }),
    ).toBeVisible();
    await expectToast(page, "success", looseText(DISCONNECTED));
    await expect(page.locator("#security-google-title")).toBeFocused();
  }

  test("TP-6.31: a linked user with a password, fresh step-up: Disconnect → the confirmation dialog → Disconnect → 'Not connected' and Connect Google, a success toast google.disconnected, focus on the Google section's h2", async ({
    page,
    request,
  }) => {
    await linkedPasswordUser(page, request, "Disconnect Person");

    await googleSection(page)
      .getByRole("button", { name: catalogText("Disconnect") })
      .click();

    await expect(confirmItsYou(page)).toHaveCount(0);
    await confirmDisconnect(page);
  });

  test("TP-6.31: with a stale step-up (after __test/sessions/unconfirm): Disconnect asks Confirm it's you (password) first, then the dialog, then disconnects", async ({
    page,
    request,
  }) => {
    const { email } = await linkedPasswordUser(page, request, "Stale Disconnect");
    await unconfirmSessions(request, email);

    await googleSection(page)
      .getByRole("button", { name: catalogText("Disconnect") })
      .click();

    const stepUp = confirmItsYou(page);
    await expect(stepUp).toBeVisible();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await stepUp.getByLabel(catalogText("Password")).fill(E2E_PASSWORD);
    const confirm = page.waitForResponse(isPost("/api/v1/me/confirm"));
    await stepUp.getByRole("button", { name: catalogText("Confirm") }).click();
    expect((await confirm).status()).toBe(200);
    await expect(stepUp).toBeHidden();

    await confirmDisconnect(page);
  });

  test("TP-6.31x: Disconnect answering NOT_FOUND (Google disconnected meanwhile in another tab) → the dialog closes, no message, 'Not connected', focus on the Google section's h2 (A-107)", async ({
    page,
    request,
  }) => {
    await linkedPasswordUser(page, request, "Gone Elsewhere");
    await googleSection(page)
      .getByRole("button", { name: catalogText("Disconnect") })
      .click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    // The same browser session disconnects outside this page.
    const elsewhere = await page
      .context()
      .request.post("/api/v1/me/google/disconnect", { headers: WEB_CLIENT, data: {} });
    expect(elsewhere.status(), await elsewhere.text()).toBe(200);

    const disconnect = page.waitForResponse(isPost("/api/v1/me/google/disconnect"));
    await dialog.getByRole("button", { name: catalogText("Disconnect") }).click();

    const answer = await disconnect;
    expect(answer.status()).toBe(404);
    expect(((await answer.json()) as { code: string }).code).toBe("NOT_FOUND");
    await expect(dialog).toBeHidden();
    await expect(googleSection(page).getByText(catalogText("Not connected"))).toBeVisible();
    await expect(page.locator("#security-google-title")).toBeFocused();
    await expect(toastWith(page, looseText(DISCONNECTED))).toHaveCount(0);
    await expect(page.locator("main [role=alert]")).toHaveCount(0);
  });

  test("TP-6.31x: Disconnect answering PASSWORD_REQUIRED (the refreshed me has no password) → the dialog closes, no message, google.needPassword without Disconnect, focus on the Google section's h2 (A-107)", async ({
    page,
    request,
  }) => {
    await linkedPasswordUser(page, request, "Password Gone");
    let passwordGone = false;
    await page.route("**/api/v1/me/google/disconnect", (route) => {
      passwordGone = true;
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          defined: true,
          code: "PASSWORD_REQUIRED",
          status: 409,
          message: "Password required",
        }),
      });
    });
    // After the answer, `me` reads as the server's: no password.
    await page.route("**/api/v1/me", async (route) => {
      if (!passwordGone) return route.continue();
      const res = await route.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      return route.fulfill({ response: res, json: { ...body, hasPassword: false } });
    });
    await googleSection(page)
      .getByRole("button", { name: catalogText("Disconnect") })
      .click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();

    const disconnect = page.waitForResponse(isPost("/api/v1/me/google/disconnect"));
    await dialog.getByRole("button", { name: catalogText("Disconnect") }).click();

    expect((await disconnect).status()).toBe(409);
    await expect(dialog).toBeHidden();
    await expect(googleSection(page).getByText(looseText(NEED_PASSWORD))).toBeVisible();
    await expect(
      googleSection(page).getByRole("button", { name: catalogText("Disconnect") }),
    ).toHaveCount(0);
    await expect(page.locator("#security-google-title")).toBeFocused();
    await expect(toastWith(page, looseText(DISCONNECTED))).toHaveCount(0);
    await expect(page.locator("main [role=alert]")).toHaveCount(0);
  });

  test("TP-6.31: a Google-only user's Google section: 'Connected as {email}', google.needPassword and Add a password, no Disconnect (HLD J-20)", async ({
    page,
    request,
  }) => {
    const { google } = await signUpWithGoogle(page, request, "No Password");

    await openSecurity(page);

    await expect(
      googleSection(page).getByText(looseText(`Connected as ${google.email}`)),
    ).toBeVisible();
    await expect(googleSection(page).getByText(looseText(NEED_PASSWORD))).toBeVisible();
    await expect(
      googleSection(page).getByRole("button", { name: catalogText("Add a password") }),
    ).toBeVisible();
    await expect(
      googleSection(page).getByRole("button", { name: catalogText("Disconnect") }),
    ).toHaveCount(0);
  });
});

test.describe("TP-6.38: Google outcomes on the right page, never in the URL (F-155, F-156, F-159, F-161, F-176; A-123)", () => {
  test("TP-6.38 (a): sign-in with a verified address that has no account → /sign-in, h1 'Sign in', an alert with error.googleAccountUnknown naming the Google email; no URL of the page holds the email", async ({
    page,
  }) => {
    const google = googleAccount();
    await useGoogleAccount(page, google);
    const urls = recordUrls(page);
    await page.goto("/sign-in");

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      looseText(
        `There's no account for ${google.email}. You need an invitation: ask someone who already has an account to invite you.`,
      ),
    );
    const leaks = [...urls, page.url()].filter(
      (u) => u.includes(google.email) || u.includes(encodeURIComponent(google.email)),
    );
    expect(urls.length).toBeGreaterThan(1);
    expect(leaks).toEqual([]);
  });

  test("TP-6.38 (b): a Google account whose email isn't verified → /sign-in with error.googleEmailUnverified", async ({
    page,
  }) => {
    await useGoogleAccount(page, googleAccount({ emailVerified: false }));
    await page.goto("/sign-in");

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      looseText(
        "Google hasn't confirmed this email address. Sign in with your password, or use your invitation.",
      ),
    );
  });

  test("TP-6.38 (c): on an invitation's join, a Google account already linked to another user → back on /invite's join with invite.googleAccountInUse (both sentences, A-132) in its alert", async ({
    page,
    request,
  }) => {
    const google = googleAccount();
    await userLinkedTo(page, request, google);
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await openInvitation(page, token);

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    await expect(page).toHaveURL((u) => u.pathname === "/invite");
    await expect(page.locator("main h1")).toHaveText(catalogText("You've been invited"));
    await expect(page.locator("main").getByRole("alert")).toHaveText(looseText(INVITE_IN_USE));
    await expect(page.getByRole("button", { name: catalogText("Use a password") })).toBeVisible();
  });

  test("TP-6.38 (d): /auth/google#e=unavailable opened while an invitation is stored → /invite's join with error.googleUnavailable", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await openInvitation(page, token);

    await page.goto("/auth/google#e=unavailable");

    await expect(page).toHaveURL((u) => u.pathname === "/invite" && u.hash === "");
    await expect(page.locator("main h1")).toHaveText(catalogText("You've been invited"));
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      looseText("Couldn't reach Google. Try again, or use your password."),
    );
  });

  test("TP-6.38 (e): signed in, Connect Google with a Google account linked to another user → /settings/security, an error toast error.googleAccountInUse, still 'Not connected'", async ({
    page,
    request,
  }) => {
    const google = googleAccount();
    await userLinkedTo(page, request, google);
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await signUpThroughUi(page, token, "Second Person");
    await useGoogleAccount(page, google);
    await openSecurity(page);

    await googleSection(page)
      .getByRole("button", { name: catalogText("Connect Google") })
      .click();

    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expectToast(page, "error", looseText(IN_USE));
    await expect(googleSection(page).getByText(catalogText("Not connected"))).toBeVisible();
  });

  test("TP-6.38 (f): signed in, a cancelled link → /settings/security, an info toast google.cancelled", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await signUpThroughUi(page, token, "Cancel Link");
    await useGoogleAccount(page, googleAccount({ cancel: true }));
    await openSecurity(page);

    await googleSection(page)
      .getByRole("button", { name: catalogText("Connect Google") })
      .click();

    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expectToast(page, "info", catalogText(CANCELLED));
    await expect(googleSection(page).getByText(catalogText("Not connected"))).toBeVisible();
  });

  test("TP-6.38 (g): a Google-only user's step-up for Turn on with another Google account → /settings/security/two-step, an error toast error.googleAccountMismatch with the linked email", async ({
    page,
    request,
  }) => {
    const { email, google } = await signUpWithGoogle(page, request, "Wrong Google");
    await openSecurity(page);
    await unconfirmSessions(request, email);
    await useGoogleAccount(page, googleAccount());

    await twoStepSection(page)
      .getByRole("button", { name: catalogText("Turn on") })
      .click();
    const stepUp = confirmItsYou(page);
    await expect(stepUp).toBeVisible();
    const complete = page.waitForResponse(isPost("/api/v1/me/google/complete"));
    await stepUp.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    expect((await complete).status()).toBe(400);
    await expect(page).toHaveURL((u) => u.pathname === "/settings/security/two-step");
    await expectToast(
      page,
      "error",
      looseText(`Choose the Google account you connected (${google.email}).`),
    );
  });

  test("TP-6.38 (h): the first Google sign-in of a user without a link (automatic link, no two-step) → home with a success toast google.autoLinked", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Auto Linked" });
    await useGoogleAccount(page, googleAccount({ email: user.email }));
    await page.goto("/sign-in");
    const complete = page.waitForResponse(isPost("/api/v1/auth/google/complete"));

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    expect(await (await complete).json()).toMatchObject({
      status: "signed_in",
      googleLinked: true,
    });
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Auto Linked."));
    await expectToast(page, "success", looseText(AUTO_LINKED));
  });

  test("TP-6.38 (h): the same for a two-step user: /sign-in/two-step, then the code → home with a success toast google.autoLinked", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Auto Two Step" });
    await submitSignIn(page, user.email);
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Auto Two Step."));
    const { auth } = await enableTwoStep(page, { acknowledge: true });
    await signOutFromMenu(page);
    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await useGoogleAccount(page, googleAccount({ email: user.email }));
    await page.goto("/sign-in");

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
    await expect(page).toHaveURL((u) => u.pathname === "/sign-in/two-step");
    await expect(toastWith(page, looseText(AUTO_LINKED))).toHaveCount(0);
    const verify = page.waitForResponse(isPost("/api/v1/auth/two-step/verify"));
    await page
      .locator("main")
      .getByLabel(catalogText("Code"))
      .fill(await auth.nextCode());
    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Verify") })
      .click();

    expect(await (await verify).json()).toMatchObject({
      status: "signed_in",
      googleLinked: true,
    });
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expectToast(page, "success", looseText(AUTO_LINKED));
  });

  test("TP-6.38 (i): /auth/google with no fragment, signed out → /sign-in with error.googleSigninFailed and no auth/google/complete request", async ({
    page,
  }) => {
    const completes: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/v1/auth/google/complete") completes.push(r.url());
    });

    await page.goto("/auth/google");

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      looseText("Google sign-in didn't complete. Try again."),
    );
    expect(completes).toEqual([]);
  });
});

test.describe("TP-6.38x: an invitation that becomes unusable during the Google flow shows its own problem (F-159, F-161, F-176; HLD J-2; QA Q-1)", () => {
  const PREVIEW = "/api/v1/invitations/preview";
  const CANT_BE_USED = "This invitation can't be used";
  const ASK_ANYONE = "Ask someone who already has an account to invite you again.";
  const GENERIC = "Something went wrong on our side. Try again in a moment.";
  /** Short enough to outlast within a test, long enough to open join and press the button first. */
  const EXPIRES_IN_SECONDS = 6;

  /** Waits until the server reports the invitation expired (its preview answers 410). */
  async function waitUntilExpired(request: APIRequestContext, token: string): Promise<void> {
    await expect
      .poll(
        async () =>
          (await request.post(PREVIEW, { headers: WEB_CLIENT, data: { token } })).status(),
        { intervals: [1000], timeout: 30_000 },
      )
      .toBe(410);
  }

  /**
   * The problem state for the invitation's own reason (`reason`): the h1, no failed-load text and
   * no Try again, the reason, the ask line for an invitation without an inviter, Sign in, and the
   * stored token removed (A-56).
   */
  async function expectInvitationProblem(page: Page, reason: Locator): Promise<void> {
    const main = page.locator("main");
    await expect(page).toHaveURL((u) => u.pathname === "/invite");
    await expect(main.locator("h1")).toHaveText(catalogText(CANT_BE_USED));
    await expect(main.getByText(catalogText(GENERIC))).toHaveCount(0);
    await expect(main.getByRole("button", { name: catalogText("Try again") })).toHaveCount(0);
    await expect(reason).toBeVisible();
    await expect(main.getByText(catalogText(ASK_ANYONE))).toBeVisible();
    await expect(main.getByRole("link", { name: catalogText("Sign in") })).toHaveAttribute(
      "href",
      "/sign-in",
    );
    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem("budmon.invite")))
      .toBeNull();
  }

  /** "It expired on {date}." with `expiredAt`'s long date (exact in chromium: en-US, UTC). */
  async function expectExpiredOn(
    page: Page,
    expiredAt: string,
    projectName: string,
  ): Promise<void> {
    const expired = page.locator("main").getByText(/It expired on .+\.‏?$/);
    await expectInvitationProblem(page, expired);
    const text = (await expired.textContent())?.replace(/[⁦-⁩]/g, "");
    if (projectName === "chromium") {
      const long = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(
        new Date(expiredAt),
      );
      expect(text).toBe(`It expired on ${long}.`);
    } else {
      expect(text).toMatch(/\d/);
    }
  }

  test("TP-6.38x: the invitation expires after join loaded; Continue with Google → auth/google/start answers 410 INVITATION_EXPIRED → the problem 'It expired on {date}.' with the ask line and Sign in; no 'Something went wrong' and no Try again", async ({
    page,
    request,
  }, testInfo) => {
    const { token } = await createInvitation(request, {
      email: uniqueEmail(),
      expiresInSeconds: EXPIRES_IN_SECONDS,
    });
    await useGoogleAccount(page, googleAccount());
    await openInvitation(page, token);
    await waitUntilExpired(request, token);
    const started = page.waitForResponse(isPost("/api/v1/auth/google/start"));

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    const answer = await started;
    expect(answer.status(), await answer.text()).toBe(410);
    const body = (await answer.json()) as { code: string; data: { expiredAt: string } };
    expect(body.code).toBe("INVITATION_EXPIRED");
    await expectExpiredOn(page, body.data.expiredAt, testInfo.project.name);
  });

  test("TP-6.38x: auth/google/start answering 410 INVITATION_REVOKED after join loaded → the problem 'It was cancelled.' with the ask line and Sign in; no 'Something went wrong' and no Try again", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await openInvitation(page, token);
    // Revoked meanwhile: the start is answered here, as the server answers a revoked invitation.
    await page.route("**/api/v1/auth/google/start", (route) =>
      route.fulfill({
        status: 410,
        json: {
          defined: true,
          code: "INVITATION_REVOKED",
          status: 410,
          message: "Invitation revoked",
          data: { inviterName: null, origin: "direct" },
        },
      }),
    );

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    await expectInvitationProblem(
      page,
      page.locator("main").getByText(catalogText("It was cancelled.")),
    );
  });

  test("TP-6.38x: the invitation expires while Google's answer is held (start accepted, the callback after the expiry) → /auth/google's auth/google/complete answers 410 INVITATION_EXPIRED → /invite's problem 'It expired on {date}.' with the ask line and Sign in; no 'Something went wrong' and no Try again", async ({
    page,
    request,
  }, testInfo) => {
    const { token } = await createInvitation(request, {
      email: uniqueEmail(),
      expiresInSeconds: EXPIRES_IN_SECONDS,
    });
    await useGoogleAccount(page, googleAccount());
    await openInvitation(page, token);
    // "Google" (the fake authorize, which redirects to the callback and on to /auth/google#h=…)
    // is held until the invitation has expired.
    const held: Route[] = [];
    await page.route("**/api/v1/__test/google/authorize**", (route) => {
      held.push(route);
    });
    const started = page.waitForResponse(isPost("/api/v1/auth/google/start"));

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    // Only the status: the page is already leaving for "Google", so the body may never be readable.
    expect((await started).status()).toBe(200);
    await expect.poll(() => held.length).toBe(1);
    await waitUntilExpired(request, token);
    const completed = page.waitForResponse(isPost("/api/v1/auth/google/complete"));
    await held[0]?.continue();
    const answer = await completed;
    expect(answer.status(), await answer.text()).toBe(410);
    const body = (await answer.json()) as { code: string; data: { expiredAt: string } };
    expect(body.code).toBe("INVITATION_EXPIRED");
    await expectExpiredOn(page, body.data.expiredAt, testInfo.project.name);
  });
});

test.describe("TP-6.39: Add a password (F-164, HLD J-18; A-123)", () => {
  const addButton = (page: Page) =>
    passwordSection(page).getByRole("button", { name: catalogText("Add a password") });
  const addDialog = (page: Page) =>
    page.getByRole("dialog", { name: catalogText("Add a password") });

  /** Every POST to me/password/add the page sends. */
  function recordAdds(page: Page): string[] {
    const adds: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/v1/me/password/add" && r.method() === "POST")
        adds.push(r.postData() ?? "");
    });
    return adds;
  }

  test("TP-6.39 (a): fresh step-up: the dialog (password.add, password.new, no checkbox); 11 characters → password.tooShort, no request; a valid password → exactly { newPassword }, a success toast password.added, Change password and Disconnect, focus on the password section's h2; the password signs in", async ({
    page,
    request,
  }) => {
    const { email } = await signUpWithGoogle(page, request, "Adds Password");
    await openSecurity(page);
    const adds = recordAdds(page);

    await addButton(page).click();
    const dialog = addDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel(catalogText("New password"))).toBeVisible();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);

    await dialog.getByLabel(catalogText("New password")).fill("a".repeat(11));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();
    await expect(dialog.getByText(catalogText("Use at least 12 characters."))).toBeVisible();
    expect(adds).toEqual([]);

    await dialog.getByLabel(catalogText("New password")).fill(ADDED_PASSWORD);
    const add = page.waitForResponse(isPost("/api/v1/me/password/add"));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();

    const answer = await add;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(answer.request().postDataJSON()).toEqual({ newPassword: ADDED_PASSWORD });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expectToast(page, "success", looseText(PASSWORD_ADDED));
    await expect(
      passwordSection(page).getByRole("button", { name: catalogText("Change password") }),
    ).toBeVisible();
    await expect(
      googleSection(page).getByRole("button", { name: catalogText("Disconnect") }),
    ).toBeVisible();
    await expect(page.locator("#security-password-title")).toBeFocused();
    await signInByApi(request, email, ADDED_PASSWORD);
  });

  test("TP-6.39 (b): Cancel, and Escape → no request, focus back on Add a password", async ({
    page,
    request,
  }) => {
    await signUpWithGoogle(page, request, "Cancels Add");
    await openSecurity(page);
    const adds = recordAdds(page);

    await addButton(page).click();
    await expect(addDialog(page)).toBeVisible();
    await addDialog(page).getByLabel(catalogText("New password")).fill(ADDED_PASSWORD);
    await addDialog(page)
      .getByRole("button", { name: catalogText("Cancel") })
      .click();
    await expect(addDialog(page)).toHaveCount(0);
    await expect(addButton(page)).toBeFocused();

    await addButton(page).click();
    await expect(addDialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(addDialog(page)).toHaveCount(0);
    await expect(addButton(page)).toBeFocused();
    expect(adds).toEqual([]);
  });

  test("TP-6.39 (c): a common password → password.common on the field, the dialog stays open", async ({
    page,
    request,
  }) => {
    await signUpWithGoogle(page, request, "Common Add");
    await openSecurity(page);
    await addButton(page).click();
    const dialog = addDialog(page);
    await expect(dialog).toBeVisible();

    await dialog.getByLabel(catalogText("New password")).fill(COMMON_PASSWORD);
    const add = page.waitForResponse(isPost("/api/v1/me/password/add"));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();

    expect((await add).status()).toBe(400);
    await expect(
      dialog.getByText(catalogText("This password is too common. Try a longer phrase.")),
    ).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel(catalogText("New password"))).toHaveValue(COMMON_PASSWORD);
  });

  test("TP-6.39 (d): after __test/sessions/unconfirm, Add a password asks Confirm it's you with Continue with Google → back on /settings/security with confirm.done and the add dialog open by itself, its field empty (A-131); a valid password and Save password → password.added", async ({
    page,
    request,
  }) => {
    const { email } = await signUpWithGoogle(page, request, "Stale Add");
    await openSecurity(page);
    await unconfirmSessions(request, email);

    await addButton(page).click();
    const stepUp = confirmItsYou(page);
    await expect(stepUp).toBeVisible();
    await expect(stepUp.getByLabel(catalogText("Password"))).toHaveCount(0);
    const start = nextBody(page, "/api/v1/me/google/start");
    await stepUp.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    expect(await start).toEqual({ intent: "confirm", returnTo: "/settings/security" });
    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expect(toastWith(page, looseText(CONFIRMED))).toBeVisible();
    const dialog = addDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel(catalogText("New password"))).toHaveValue("");
    await expect(confirmItsYou(page)).toHaveCount(0);

    await dialog.getByLabel(catalogText("New password")).fill(ADDED_PASSWORD);
    const add = page.waitForResponse(isPost("/api/v1/me/password/add"));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();

    expect((await add).status()).toBe(200);
    await expectToast(page, "success", looseText(PASSWORD_ADDED));
  });
});

test.describe("TP-6.34: the e2e fake Google's routes", () => {
  interface Jwk {
    kty: string;
    n: string;
    e: string;
    kid?: string;
  }

  /** base64url(JSON) of §10.1's code payload. */
  const e2eCode = (payload: unknown) =>
    `e2e.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const CLAIMS = { sub: "1", email: "g@example.invalid", emailVerified: true, name: "G" };
  const tokenForm = (code: string) => ({
    grant_type: "authorization_code",
    code,
    redirect_uri: `${WEB_ORIGIN}/api/v1/auth/google/callback`,
    code_verifier: "v".repeat(43),
  });

  test("TP-6.34: GET /api/v1/__test/google/certs → a JWK set with one RSA key", async ({
    request,
  }) => {
    const res = await request.get("/api/v1/__test/google/certs");

    expect(res.status()).toBe(200);
    const body = (await res.json()) as { keys: Jwk[] };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]?.kty).toBe("RSA");
    expect(body.keys[0]).not.toHaveProperty("d");
  });

  test("TP-6.34: a form-encoded token request with an e2e. code → 200 { id_token }, a JWT that verifies against the set, with aud = azp = the e2e client, nonce 'n' and the claims", async ({
    request,
  }) => {
    const certs = (await (await request.get("/api/v1/__test/google/certs")).json()) as {
      keys: Jwk[];
    };
    const nowS = Math.floor(Date.now() / 1000);

    const res = await request.post("/api/v1/__test/google/token", {
      form: tokenForm(e2eCode({ nonce: "n", claims: CLAIMS })),
    });

    expect(res.status(), await res.text()).toBe(200);
    const body = (await res.json()) as { id_token: string };
    expect(Object.keys(body)).toEqual(["id_token"]);
    const [header, payload, signature] = body.id_token.split(".");
    if (header === undefined || payload === undefined || signature === undefined)
      throw new Error("not a JWT");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject({
      alg: "RS256",
    });
    const key = createPublicKey({ key: certs.keys[0] as unknown as JsonWebKey, format: "jwk" });
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        key,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<
      string,
      unknown
    >;
    expect(claims).toMatchObject({
      iss: "https://accounts.google.com",
      aud: E2E_CLIENT_ID,
      azp: E2E_CLIENT_ID,
      nonce: "n",
      sub: "1",
      email: "g@example.invalid",
      email_verified: true,
      name: "G",
    });
    expect(Math.abs((claims["iat"] as number) - nowS)).toBeLessThanOrEqual(60);
    expect(claims["exp"]).toBe((claims["iat"] as number) + 3600);
  });

  test("TP-6.34: the same form with code=x → 400 { error: 'invalid_grant' }", async ({
    request,
  }) => {
    const res = await request.post("/api/v1/__test/google/token", { form: tokenForm("x") });

    expect(res.status()).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_grant" });
  });

  test("TP-6.34: the same form body to POST /api/v1/auth/sign-in → 400 VALIDATION_FAILED with issue code unsupported_media_type (the form parser is scoped to the token route)", async ({
    request,
  }) => {
    const res = await request.post("/api/v1/auth/sign-in", {
      headers: { "X-Budmon-Client": "web/0" },
      form: tokenForm(e2eCode({ nonce: "n", claims: CLAIMS })),
    });

    expect(res.status()).toBe(400);
    const body = (await res.json()) as { code: string; data: { issues: { code: string }[] } };
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.data.issues.map((i) => i.code)).toEqual(["unsupported_media_type"]);
  });

  test("TP-6.34: GET /api/v1/__test/google/authorize without the e2e_google_account cookie → 400", async ({
    request,
  }) => {
    const query = new URLSearchParams({
      client_id: E2E_CLIENT_ID,
      redirect_uri: `${WEB_ORIGIN}/api/v1/auth/google/callback`,
      response_type: "code",
      scope: "openid email profile",
      state: `bmg_${"A".repeat(43)}`,
      nonce: "n",
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    });

    const res = await request.get(`/api/v1/__test/google/authorize?${query.toString()}`, {
      maxRedirects: 0,
    });

    expect(res.status()).toBe(400);
  });

  test('TP-6.34x: authorize with the cookie → 303 to redirect_uri with an e2e. code and the state; with "cancel": true → error=access_denied and the state', async ({
    playwright,
  }) => {
    const state = `bmg_${"B".repeat(43)}`;
    const redirectUri = `${WEB_ORIGIN}/api/v1/auth/google/callback`;
    const query = new URLSearchParams({
      client_id: E2E_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      nonce: "nonce-7",
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    }).toString();
    const account = { sub: "1", email: "g@example.invalid", emailVerified: true, name: "G" };
    const cookie = (v: unknown) =>
      `e2e_google_account=${Buffer.from(JSON.stringify(v)).toString("base64url")}`;
    const ctx = await playwright.request.newContext({ baseURL: WEB_ORIGIN });

    try {
      const ok = await ctx.get(`/api/v1/__test/google/authorize?${query}`, {
        headers: { Cookie: cookie(account) },
        maxRedirects: 0,
      });
      const cancelled = await ctx.get(`/api/v1/__test/google/authorize?${query}`, {
        headers: { Cookie: cookie({ ...account, cancel: true }) },
        maxRedirects: 0,
      });

      expect(ok.status()).toBe(303);
      const okUrl = new URL(ok.headers()["location"] ?? "");
      expect(`${okUrl.origin}${okUrl.pathname}`).toBe(redirectUri);
      expect(okUrl.searchParams.get("state")).toBe(state);
      const code = okUrl.searchParams.get("code") ?? "";
      expect(code).toMatch(/^e2e\./);
      expect(JSON.parse(Buffer.from(code.slice(4), "base64url").toString())).toEqual({
        nonce: "nonce-7",
        claims: account,
      });
      expect(cancelled.status()).toBe(303);
      const cancelledUrl = new URL(cancelled.headers()["location"] ?? "");
      expect(`${cancelledUrl.origin}${cancelledUrl.pathname}`).toBe(redirectUri);
      expect(cancelledUrl.searchParams.get("error")).toBe("access_denied");
      expect(cancelledUrl.searchParams.get("state")).toBe(state);
      expect(cancelledUrl.searchParams.get("code")).toBeNull();
    } finally {
      await ctx.dispose();
    }
  });
});

// ---- A-131 to A-134 (LLD v0.82) ----

/** F-177's key (A-131). */
const RESUME_KEY = "budmon.resumeAfterConfirm";

/** The tab's stored resume intent, or null. */
const resumeKey = (page: Page): Promise<string | null> =>
  page.evaluate((key) => sessionStorage.getItem(key), RESUME_KEY);

/** Stores `value` as the tab's resume intent (no reload). */
async function storeResume(page: Page, value: unknown): Promise<void> {
  await page.evaluate(
    ([key, v]) => {
      sessionStorage.setItem(key, typeof v === "string" ? v : JSON.stringify(v));
    },
    [RESUME_KEY, value] as const,
  );
}

/** A resume intent for `userId` stamped with the browser's clock, `ageMs` ago. */
async function storeResumeFor(page: Page, userId: string, ageMs = 0): Promise<void> {
  await page.evaluate(
    ([key, id, age]) => {
      sessionStorage.setItem(
        key,
        JSON.stringify({ action: "add_password", userId: id, at: Date.now() - age }),
      );
    },
    [RESUME_KEY, userId, ageMs] as const,
  );
}

/** The signed-in user's id, from GET /api/v1/me with the page's cookies. */
async function meId(page: Page): Promise<string> {
  const id = await page.evaluate(async (headers) => {
    const res = await fetch("/api/v1/me", { headers });
    return ((await res.json()) as { id?: unknown }).id;
  }, WEB_CLIENT);
  expect(typeof id).toBe("string");
  return String(id);
}

/** The network quiet and two frames drawn, so whatever the page does on mount has happened. */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        }),
      ),
  );
}

/** Every POST to me/password/add the page sends from now on. */
function recordPasswordAdds(page: Page): string[] {
  const adds: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/v1/me/password/add" && r.method() === "POST")
      adds.push(r.postData() ?? "");
  });
  return adds;
}

/** The password section's Add a password. */
const passwordAddButton = (page: Page): Locator =>
  passwordSection(page).getByRole("button", { name: catalogText("Add a password") });

/** The Google section's Add a password (under google.needPassword). */
const googleAddButton = (page: Page): Locator =>
  googleSection(page).getByRole("button", { name: catalogText("Add a password") });

/** The add dialog, titled password.add. */
const addPasswordDialog = (page: Page): Locator =>
  page.getByRole("dialog", { name: catalogText("Add a password") });

/** Any toast on screen (the toaster's items carry data-tone). */
const anyToast = (page: Page): Locator => page.locator("[data-tone]");

test.describe("TP-6.53: Add a password reopens after a Google step-up (F-164, F-161, F-152, F-177; A-131, HLD J-15)", () => {
  /** A Google-only user U on Sign-in & security, its step-up expired. */
  async function staleGoogleOnly(
    page: Page,
    request: APIRequestContext,
    name: string,
  ): Promise<{ email: string; google: GoogleAccount }> {
    const user = await signUpWithGoogle(page, request, name);
    await openSecurity(page);
    await unconfirmSessions(request, user.email);
    return user;
  }

  /** Presses `button`, then Continue with Google in F-166's dialog. */
  async function stepUpWithGoogle(page: Page, button: Locator): Promise<void> {
    await button.click();
    const stepUp = confirmItsYou(page);
    await expect(stepUp).toBeVisible();
    await stepUp.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
  }

  /** Back on /settings/security with confirm.done and the add dialog open by itself, empty and focused. */
  async function expectReopened(page: Page): Promise<Locator> {
    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expect(toastWith(page, looseText(CONFIRMED))).toBeVisible();
    const dialog = addPasswordDialog(page);
    await expect(dialog).toBeVisible();
    const field = dialog.getByLabel(catalogText("New password"));
    await expect(field).toHaveValue("");
    await expect(field).toBeFocused();
    return dialog;
  }

  /** The page has settled with no dialog and no stored intent. */
  async function expectNoResume(page: Page): Promise<void> {
    await settled(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await resumeKey(page)).toBeNull();
  }

  test("TP-6.53 (a): the password section's Add a password → Confirm it's you → Continue with Google → back with confirm.done and the add dialog open, empty and focused; no request until Save password; then 200 and password.added; the key gone; no URL holds resume or add_password", async ({
    page,
    request,
  }) => {
    await staleGoogleOnly(page, request, "Resume Password");
    const urls = recordUrls(page);
    const adds = recordPasswordAdds(page);

    await stepUpWithGoogle(page, passwordAddButton(page));

    const dialog = await expectReopened(page);
    await settled(page);
    expect(adds).toEqual([]);
    await dialog.getByLabel(catalogText("New password")).fill(ADDED_PASSWORD);
    const add = page.waitForResponse(isPost("/api/v1/me/password/add"));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();
    const answer = await add;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(answer.request().postDataJSON()).toEqual({ newPassword: ADDED_PASSWORD });
    await expectToast(page, "success", looseText(PASSWORD_ADDED));
    expect(adds).toHaveLength(1);
    expect(await resumeKey(page)).toBeNull();
    const leaks = [...urls, page.url()].filter(
      (u) => u.includes("resume") || u.includes("add_password"),
    );
    expect(urls.length).toBeGreaterThan(1);
    expect(leaks).toEqual([]);
  });

  test("TP-6.53 (b): the same from the Google section's Add a password → back with confirm.done and the add dialog open, empty and focused", async ({
    page,
    request,
  }) => {
    await staleGoogleOnly(page, request, "Resume Google");

    await stepUpWithGoogle(page, googleAddButton(page));

    const dialog = await expectReopened(page);
    await dialog.getByLabel(catalogText("New password")).fill(ADDED_PASSWORD);
    const add = page.waitForResponse(isPost("/api/v1/me/password/add"));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();
    expect((await add).status()).toBe(200);
    await expectToast(page, "success", looseText(PASSWORD_ADDED));
    expect(await resumeKey(page)).toBeNull();
  });

  test('TP-6.53 (c): Google cancelled ("cancel": true) → google.cancelled, no dialog, the key gone', async ({
    page,
    request,
  }) => {
    await staleGoogleOnly(page, request, "Resume Cancelled");
    await useGoogleAccount(page, googleAccount({ cancel: true }));

    await stepUpWithGoogle(page, passwordAddButton(page));

    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expectToast(page, "info", catalogText(CANCELLED));
    await expectNoResume(page);
  });

  test("TP-6.53 (d): after the reopen, Escape closes the dialog with focus on the password section's Add a password; after a reload, no dialog", async ({
    page,
    request,
  }) => {
    await staleGoogleOnly(page, request, "Resume Escape");
    await stepUpWithGoogle(page, passwordAddButton(page));
    await expectReopened(page);

    await page.keyboard.press("Escape");

    await expect(addPasswordDialog(page)).toHaveCount(0);
    await expect(passwordAddButton(page)).toBeFocused();

    await page.reload();

    await expect(page.locator("main h1")).toHaveText(looseText("Sign-in & security"));
    await expect(passwordAddButton(page)).toBeVisible();
    await expectNoResume(page);
  });

  test("TP-6.53 (e): Confirm it's you, then Cancel → no navigation, no dialog, the key gone", async ({
    page,
    request,
  }) => {
    await staleGoogleOnly(page, request, "Resume Step Cancel");
    const before = page.url();
    const urls = recordUrls(page);

    await passwordAddButton(page).click();
    const stepUp = confirmItsYou(page);
    await expect(stepUp).toBeVisible();
    await stepUp.getByRole("button", { name: catalogText("Cancel") }).click();

    await expect(stepUp).toHaveCount(0);
    await expectNoResume(page);
    expect(page.url()).toBe(before);
    expect(urls).toEqual([]);
  });

  test("TP-6.53 (f1): U freshly signed in, a stored intent for U stamped now → /settings/security opens the add dialog by itself", async ({
    page,
    request,
  }) => {
    await signUpWithGoogle(page, request, "Resume Fresh");
    await storeResumeFor(page, await meId(page));

    await openSecurity(page);

    const dialog = addPasswordDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel(catalogText("New password"))).toHaveValue("");
    expect(await resumeKey(page)).toBeNull();
  });

  test('TP-6.53 (f2) to (f4): a stored intent for another user, one 600 001 ms old, and "x" → no dialog, the key gone, each', async ({
    page,
    request,
  }) => {
    await signUpWithGoogle(page, request, "Resume Stale");
    const id = await meId(page);

    for (const [what, store] of [
      ["(f2) another user's id", () => storeResumeFor(page, randomUUID())],
      ["(f3) 600 001 ms old", () => storeResumeFor(page, id, 600_001)],
      ['(f4) "x"', () => storeResume(page, "x")],
    ] as const) {
      await store();
      expect(await resumeKey(page), what).not.toBeNull();

      await openSecurity(page);

      await expect(passwordAddButton(page), what).toBeVisible();
      await settled(page);
      await expect(page.getByRole("dialog"), what).toHaveCount(0);
      expect(await resumeKey(page), what).toBeNull();
    }
  });

  test("TP-6.53 (f5): a stored intent for U after __test/sessions/unconfirm → no dialog, no Confirm it's you, no toast, the key gone", async ({
    page,
    request,
  }) => {
    const { email } = await signUpWithGoogle(page, request, "Resume Unconfirmed");
    await storeResumeFor(page, await meId(page));
    await unconfirmSessions(request, email);

    await openSecurity(page);

    await expect(passwordAddButton(page)).toBeVisible();
    await expectNoResume(page);
    await expect(confirmItsYou(page)).toHaveCount(0);
    await expect(anyToast(page)).toHaveCount(0);
  });

  test("TP-6.53 (g): with an intent for U stored, Sign out from the account menu → /sign-in, the key gone", async ({
    page,
    request,
  }) => {
    await signUpWithGoogle(page, request, "Resume Sign Out");
    await storeResumeFor(page, await meId(page));

    await signOutFromMenu(page);

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    expect(await resumeKey(page)).toBeNull();
  });

  test("TP-6.53 (h): a user P who has a password, with an intent for P → no dialog, Change password shown", async ({
    page,
    request,
  }) => {
    const p = await createUser(request, { name: "Has Password" });
    await submitSignIn(page, p.email);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await storeResumeFor(page, await meId(page));

    await openSecurity(page);

    await expect(
      passwordSection(page).getByRole("button", { name: catalogText("Change password") }),
    ).toBeVisible();
    await expectNoResume(page);
  });

  test("TP-6.53 (i): at Google, another Google account (GOOGLE_ACCOUNT_MISMATCH) → the error.googleAccountMismatch toast, no dialog, the key gone", async ({
    page,
    request,
  }) => {
    const { google } = await staleGoogleOnly(page, request, "Resume Mismatch");
    await useGoogleAccount(page, googleAccount());

    await stepUpWithGoogle(page, passwordAddButton(page));

    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expectToast(
      page,
      "error",
      looseText(`Choose the Google account you connected (${google.email}).`),
    );
    await expectNoResume(page);
  });
});

test.describe("TP-6.54: the invitation page's two-sentence 'already used'; Settings keeps one (F-159, F-164; A-132)", () => {
  test("TP-6.54 (a): join → Continue with Google → set-up → Create account answering 409 GOOGLE_ACCOUNT_IN_USE → join with exactly invite.googleAccountInUse in its alert; Use a password then shows the password field", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await page.route(
      "**/api/v1/invitations/accept",
      (route) =>
        route.fulfill({
          status: 409,
          json: {
            defined: true,
            code: "GOOGLE_ACCOUNT_IN_USE",
            status: 409,
            message: "Google account already linked",
          },
        }),
      { times: 1 },
    );
    await useGoogleAccount(page, googleAccount());
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();
    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));

    await page.getByRole("button", { name: catalogText("Create account") }).click();

    await expect(page.locator("main h1")).toHaveText(catalogText("You've been invited"));
    await expect(page.locator("main").getByRole("alert")).toHaveText(looseText(INVITE_IN_USE));
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
    await expect(page.locator("main").getByLabel(catalogText("Password"))).toBeVisible();
  });

  test("TP-6.54 (b): Connect Google in Settings with another user's Google account → an error toast exactly error.googleAccountInUse (no second sentence)", async ({
    page,
    request,
  }) => {
    const google = googleAccount();
    await userLinkedTo(page, request, google);
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await signUpThroughUi(page, token, "Settings In Use");
    await useGoogleAccount(page, google);
    await openSecurity(page);

    await googleSection(page)
      .getByRole("button", { name: catalogText("Connect Google") })
      .click();

    await expect(page).toHaveURL((u) => u.pathname === "/settings/security");
    await expectToast(page, "error", looseText(IN_USE));
    await expect(toastWith(page, containingText("Use a different Google account"))).toHaveCount(0);
  });
});

test.describe("TP-6.56: the Google section's Add a password is described by google.needPassword (F-164; A-133)", () => {
  test("TP-6.56: two buttons named Add a password; the Google section's has the description google.needPassword through aria-describedby on its <p>; the password section's has none; activating the Google section's opens the add dialog", async ({
    page,
    request,
  }) => {
    await signUpWithGoogle(page, request, "Described Button");

    await openSecurity(page);

    await expect(
      page.locator("main").getByRole("button", { name: catalogText("Add a password") }),
    ).toHaveCount(2);
    const googleButton = googleAddButton(page);
    await expect(googleButton).toHaveAccessibleDescription(looseText(NEED_PASSWORD));
    const describedBy = await googleButton.getAttribute("aria-describedby");
    const note = googleSection(page)
      .locator("p")
      .filter({ hasText: looseText(NEED_PASSWORD) });
    await expect(note).toHaveCount(1);
    expect(describedBy).toBe("security-google-need-password");
    expect(await note.getAttribute("id")).toBe(describedBy);
    const passwordButton = passwordAddButton(page);
    expect(await passwordButton.getAttribute("aria-describedby")).toBeNull();
    await expect(passwordButton).toHaveAccessibleDescription("");

    await googleButton.click();

    await expect(addPasswordDialog(page)).toBeVisible();
  });
});

test.describe("TP-6.57: the web remembers the last email after every successful sign-in, and only then (F-152, F-155; A-134)", () => {
  const LAST_EMAIL = "budmon.lastEmail";
  const PREVIOUS = "prev@x.test";

  const lastEmail = (page: Page): Promise<string | null> =>
    page.evaluate((key) => localStorage.getItem(key), LAST_EMAIL);

  async function setLastEmail(page: Page, value: string): Promise<void> {
    await page.evaluate(
      ([key, v]) => {
        localStorage.setItem(key, v);
      },
      [LAST_EMAIL, value] as const,
    );
  }

  /** Opens /sign-in (signed out) and stores PREVIOUS as the last email. */
  async function seedSignedOut(page: Page): Promise<void> {
    await page.goto("/sign-in");
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await setLastEmail(page, PREVIOUS);
  }

  /** `email` with alternating letter case. */
  const mixedCase = (email: string): string =>
    Array.from(email, (c, i) => (i % 2 === 0 ? c.toUpperCase() : c.toLowerCase())).join("");

  /** Signs A in typing the email in mixed case with surrounding spaces; waits for home. */
  async function signInMixedCase(page: Page, email: string): Promise<void> {
    await submitSignIn(page, `  ${mixedCase(email)}  `);
    await expect(page).toHaveURL((u) => u.pathname === "/");
  }

  /** A reset link's token for `email`, from the e2e stack's memory sender. */
  async function resetToken(request: APIRequestContext, email: string): Promise<string> {
    const res = await request.post("/api/v1/auth/password-reset/request", {
      headers: WEB_CLIENT,
      data: { email },
    });
    expect(res.status()).toBe(200);
    let token: string | undefined;
    await expect
      .poll(
        async () => {
          const all = await request.get("/api/v1/__test/emails");
          expect(all.status()).toBe(200);
          token = ((await all.json()) as { to: string; subject: string; text: string }[])
            .filter((m) => m.to === email && /^Reset your wDit password$/.test(m.subject))
            .map((m) => /\/reset-password#t=(bmp_[A-Za-z0-9_-]{43})/.exec(m.text)?.[1])
            .find((t): t is string => t !== undefined);
          return token ?? null;
        },
        { timeout: 30_000, intervals: [250] },
      )
      .not.toBeNull();
    if (token === undefined) throw new Error("no reset token");
    return token;
  }

  test("TP-6.57 (a): signing in as A, the email typed in mixed case with surrounding spaces → the key = A's stored (lower-case) email", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Last Email A" });
    await seedSignedOut(page);

    await signInMixedCase(page, a.email);

    await expect.poll(() => lastEmail(page)).toBe(a.email);
  });

  test("TP-6.57 (b): A with a wrong password → the key still prev@x.test", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Last Email Wrong" });
    await seedSignedOut(page);
    const answered = page.waitForResponse(isPost("/api/v1/auth/sign-in"));

    await submitSignIn(page, a.email, "not the right password");

    expect((await answered).status()).toBe(401);
    await expect(page.locator("main").getByRole("alert")).toBeVisible();
    await settled(page);
    expect(await lastEmail(page)).toBe(PREVIOUS);
  });

  test("TP-6.57 (c): T (password and two-step): prev@x.test on the two-step page; T's email after the code", async ({
    page,
    request,
  }) => {
    const t = await createUser(request, { name: "Last Email Two Step" });
    await submitSignIn(page, t.email);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    const { auth } = await enableTwoStep(page, { acknowledge: true });
    await signOutFromMenu(page);
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await setLastEmail(page, PREVIOUS);

    await submitSignIn(page, t.email);

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in/two-step");
    await settled(page);
    expect(await lastEmail(page)).toBe(PREVIOUS);
    await page
      .locator("main")
      .getByLabel(catalogText("Code"))
      .fill(await auth.nextCode());
    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Verify") })
      .click();
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect.poll(() => lastEmail(page)).toBe(t.email);
  });

  test("TP-6.57 (d): G, whose Google email differs from its Budmon email, signs in with Continue with Google → the key = G's Budmon email", async ({
    page,
    request,
  }) => {
    const g = await createUser(request, { name: "Last Email Google" });
    await submitSignIn(page, g.email);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    const google = googleAccount();
    expect(google.email).not.toBe(g.email);
    await connectGoogle(page, google);
    await signOutFromMenu(page);
    await expect(page.locator("main h1")).toHaveText(catalogText("Sign in"));
    await setLastEmail(page, PREVIOUS);

    await page.getByRole("button", { name: catalogText(CONTINUE_WITH_GOOGLE) }).click();

    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Last Email Google."));
    await expect.poll(() => lastEmail(page)).toBe(g.email);
  });

  test("TP-6.57 (e): an invitation accepted with a password → the key = the invited email", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await seedSignedOut(page);

    await signUpThroughUi(page, token, "Last Email Invited");

    await expect.poll(() => lastEmail(page)).toBe(email);
  });

  test("TP-6.57 (f): an invitation accepted with Google → the key = the invited email (not the Google one)", async ({
    page,
    request,
  }) => {
    await seedSignedOut(page);

    const { email, google } = await signUpWithGoogle(page, request, "Last Email Invited Google");

    expect(google.email).not.toBe(email);
    await expect.poll(() => lastEmail(page)).toBe(email);
  });

  test("TP-6.57 (g): a reset link completed → the key = A's email", async ({ page, request }) => {
    const a = await createUser(request, { name: "Last Email Reset" });
    const token = await resetToken(request, a.email);
    await seedSignedOut(page);
    await page.goto(`/reset-password#t=${token}`);
    await expect(page.locator("main h1")).toHaveText(catalogText("Choose a new password"));

    await page
      .locator("main")
      .getByLabel(catalogText("New password"))
      .fill("copper lantern meadow");
    await page
      .locator("main")
      .getByRole("button", { name: catalogText("Save password") })
      .click();

    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect.poll(() => lastEmail(page)).toBe(a.email);
  });

  test("TP-6.57 (h): signed in, the key set to other@x.test, then a reload → still other@x.test (boot doesn't write it)", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Last Email Reload" });
    await submitSignIn(page, a.email);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect.poll(() => lastEmail(page)).toBe(a.email);
    await setLastEmail(page, "other@x.test");

    await page.reload();

    await expect(page.locator("main h1")).toHaveText(looseText("Welcome, Last Email Reload."));
    await settled(page);
    expect(await lastEmail(page)).toBe("other@x.test");
  });

  test("TP-6.57 (i): after (a), sign out → /sign-in with Email prefilled with A's email", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Last Email Prefill" });
    await seedSignedOut(page);
    await signInMixedCase(page, a.email);

    await signOutFromMenu(page);

    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
    await expect(page.getByLabel(catalogText("Email"))).toHaveValue(a.email);
  });
});
