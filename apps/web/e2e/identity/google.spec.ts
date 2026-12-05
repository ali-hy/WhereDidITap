// S-6 Google sign-in in the browser (identity LLD §8.1, F-159 to F-161, F-164's Google and password
// sections, F-166's google factor; HLD J-18 to J-20; §10.1's e2e fake Google): TP-6.30 to TP-6.32,
// TP-6.34, plus extra cases ending in "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
//
// - Pages that use Google open http://localhost:<E2E_WEB_PORT> (§10.1 "Origins"); 127.0.0.1 isn't
//   an app origin, so auth.methods answers `unavailable` there.
// - "Google" is §10.1's fake: its authorize route reads the `e2e_google_account` cookie (base64url
//   JSON { sub, email, emailVerified, name }, or with "cancel": true) set on the web origin.
import { createPublicKey, randomUUID, verify, type JsonWebKey } from "node:crypto";
import type { APIRequestContext, Locator } from "@playwright/test";
import {
  catalogText,
  createInvitation,
  createUser,
  expect,
  isPost,
  looseText,
  openInvitation,
  signInByApi,
  signOutFromMenu,
  signUpThroughUi,
  test,
  toastWith,
  twoStepSection,
  unconfirmSessions,
  uniqueEmail,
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

test.describe("TP-6.31: disconnecting Google", () => {
  test("TP-6.31: a linked user with a password: Disconnect → the confirmation dialog → Disconnect → 'Not connected'", async ({
    page,
    request,
  }) => {
    const email = uniqueEmail();
    const { token } = await createInvitation(request, { email });
    await signUpThroughUi(page, token, "Disconnect Person");
    await connectGoogle(page, googleAccount());

    await googleSection(page)
      .getByRole("button", { name: catalogText("Disconnect") })
      .click();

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
  });

  test("TP-6.31x: a Google-only user: the Google section shows 'Add a password first, so you can still sign in.' and no Disconnect (HLD J-20)", async ({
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
      googleSection(page).getByRole("button", { name: catalogText("Disconnect") }),
    ).toHaveCount(0);
  });

  test("TP-6.31x: Add a password (J-18) for a Google-only user: the dialog → Save password → 'Password added. …', the section offers Change password, Disconnect appears and the password signs in", async ({
    page,
    request,
  }) => {
    const { email } = await signUpWithGoogle(page, request, "Adds Password");
    await openSecurity(page);

    await passwordSection(page)
      .getByRole("button", { name: catalogText("Add a password") })
      .click();
    const dialog = page.getByRole("dialog", { name: catalogText("Add a password") });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await dialog.getByLabel(catalogText("New password")).fill(ADDED_PASSWORD);
    const add = page.waitForResponse(isPost("/api/v1/me/password/add"));
    await dialog.getByRole("button", { name: catalogText("Save password") }).click();

    const answer = await add;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(answer.request().postDataJSON()).toEqual({ newPassword: ADDED_PASSWORD });
    await expect(toastWith(page, looseText(PASSWORD_ADDED))).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(
      passwordSection(page).getByRole("button", { name: catalogText("Change password") }),
    ).toBeVisible();
    await expect(
      googleSection(page).getByRole("button", { name: catalogText("Disconnect") }),
    ).toBeVisible();
    await signInByApi(request, email, ADDED_PASSWORD);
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
