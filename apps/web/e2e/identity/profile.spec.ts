// S-7 profile and preferences in the browser (identity LLD §8.1, F-152, F-159, F-163, A-24, A-51;
// HLD J-9). TP-7.30, TP-7.32, TP-7.34, plus extra cases ending in "x".
// - Each test signs its own user up through the UI (a cookie session), then opens
//   /settings/profile.
// - Profile field labels aren't in §8.1's catalog, so fields are found by role and a
//   case-insensitive label word (name, currency, time zone, language); see the slice report.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import type { APIRequestContext, Locator } from "@playwright/test";
import { toAccented } from "../../scripts/pseudoLocales.js";
import {
  catalogText,
  createInvitation,
  E2E_PASSWORD,
  expect,
  isPost,
  looseText,
  openInvitation,
  signInByApi,
  signOutFromMenu,
  signUpThroughUi,
  submitSignIn,
  test,
  toastWith,
  uniqueEmail,
  WEB_CLIENT,
  type Page,
} from "../identity.js";

const SAVED = "Saved.";
const INVALID_CHARACTERS = "Remove the hidden characters from your name.";
const ZONE_HINT_START = "Dates of existing transactions won't change. 'Today' will follow ";
const PROFILE_PATH = "/api/v1/me/profile";

/** `text` as a pattern for the start of a longer text, tolerating ar-XB's marks. */
function looseStart(text: string): RegExp {
  const full = looseText(text).source;
  return new RegExp(full.slice(0, full.lastIndexOf("$")));
}

/** `text` anywhere in a longer text, tolerating ar-XB's marks (for accessible descriptions). */
const looseAnywhere = (text: string): RegExp => new RegExp(looseText(text).source.slice(1, -1));

/** A user signed up through the UI in this browser (a cookie session), on the home page. */
async function signedInUser(page: Page, request: APIRequestContext, name: string) {
  const email = uniqueEmail();
  const { token } = await createInvitation(request, { email });
  await signUpThroughUi(page, token, name);
  return { email, name };
}

const main = (page: Page): Locator => page.locator("main");
const nameField = (page: Page): Locator => main(page).getByRole("textbox", { name: /name/i });
const currencyField = (page: Page): Locator =>
  main(page).getByRole("combobox", { name: /currency/i });
const zoneField = (page: Page): Locator => main(page).getByRole("combobox", { name: /time zone/i });
const languageField = (page: Page): Locator =>
  main(page).getByRole("combobox", { name: /language/i });
const saveButton = (page: Page): Locator =>
  main(page).getByRole("button", { name: catalogText("Save changes") });
const appearance = (page: Page): Locator =>
  main(page).getByRole("radiogroup", { name: catalogText("Appearance") });

/** Opens /settings/profile and waits for its form. */
async function openProfile(page: Page): Promise<void> {
  await page.goto("/settings/profile");
  await expect(nameField(page)).toBeVisible();
}

/** Every POST to me.updateProfile the page sends from now on. */
function recordProfilePosts(page: Page): { bodies: unknown[] } {
  const seen = { bodies: [] as unknown[] };
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === PROFILE_PATH && r.method() === "POST") {
      seen.bodies.push(r.postDataJSON());
    }
  });
  return seen;
}

/** Types `text` into a combobox and takes the first match. */
async function pick(field: Locator, text: string): Promise<void> {
  await field.click();
  await field.press("ControlOrMeta+a");
  await field.page().keyboard.type(text);
  await field.page().keyboard.press("ArrowDown");
  await field.page().keyboard.press("Enter");
}

/** A marker on `window` that a reload would drop. */
async function markPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __s7Marker?: boolean }).__s7Marker = true;
  });
}

async function expectNotReloaded(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => (window as unknown as { __s7Marker?: boolean }).__s7Marker),
  ).toBe(true);
}

/** The success toast with `text` (P-F-212's success tone). */
async function expectSuccessToast(page: Page, text: string): Promise<void> {
  const message = toastWith(page, looseText(text));
  await expect(message).toBeVisible();
  await expect(message.locator("xpath=ancestor::*[@data-tone][1]")).toHaveAttribute(
    "data-tone",
    "success",
  );
}

/** A `400 VALIDATION_FAILED` envelope whose one issue is displayName invalid_format. */
const nameInvalidFormat = {
  status: 400,
  contentType: "application/json",
  body: JSON.stringify({
    defined: true,
    code: "VALIDATION_FAILED",
    status: 400,
    message: "Validation failed",
    data: {
      issues: [{ path: ["displayName"], code: "invalid_format", message: "Invalid format" }],
    },
  }),
};

/** The name field shows A-51's message as its own error (inline, described by it). */
async function expectInvalidCharacters(page: Page, field: Locator): Promise<void> {
  await expect(main(page).getByText(looseText(INVALID_CHARACTERS))).toBeVisible();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAccessibleDescription(looseAnywhere(INVALID_CHARACTERS));
}

test.describe("TP-7.30: profile and preferences (F-163; HLD J-9)", () => {
  test("TP-7.30: change the base currency → Save changes asks first (no request yet) → confirm → one me.updateProfile with the new currency, and the toast 'Saved.'", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Currency Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);
    const current = await currencyField(page).inputValue();
    const code = current.startsWith("EUR") ? "GBP" : "EUR";

    await pick(currencyField(page), code);
    await expect(currencyField(page)).toHaveValue(new RegExp(`^${code}\\b`));
    await saveButton(page).click();

    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        looseText(
          `Change base currency to ${code}? Totals and budgets will be shown in ${code}. Your accounts keep their own currencies.`,
        ),
      ),
    ).toBeVisible();
    expect(posts.bodies).toEqual([]);

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await dialog
      .getByRole("button")
      .filter({ hasNotText: /Cancel/ })
      .click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(posts.bodies).toHaveLength(1);
    expect(posts.bodies[0]).toMatchObject({ baseCurrency: code });
    expect(((await answer.json()) as { baseCurrency: string }).baseCurrency).toBe(code);
    await expect(dialog).toBeHidden();
    await expectSuccessToast(page, SAVED);
  });

  test("TP-7.30x: the currency dialog's Cancel sends nothing", async ({ page, request }) => {
    await signedInUser(page, request, "Cancel Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);
    const code = (await currencyField(page).inputValue()).startsWith("EUR") ? "GBP" : "EUR";
    await pick(currencyField(page), code);
    await saveButton(page).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: /Cancel/ }).click();

    await expect(dialog).toBeHidden();
    expect(posts.bodies).toEqual([]);
  });

  test("TP-7.30: change the language to en-XA → Save changes → <html lang='en-XA'> and the title t(app.documentTitle, { page: <h1> }) in en-XA, without a reload", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Language Person");
    await openProfile(page);
    const h1 = main(page).locator("h1");
    const before = (await h1.textContent()) ?? "";
    const label = await page.evaluate(
      () =>
        new Intl.DisplayNames([document.documentElement.lang], { type: "language" }).of("en-XA") ??
        "en-XA",
    );
    await markPage(page);

    await pick(languageField(page), label);
    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(((await answer.json()) as { locale: string }).locale).toBe("en-XA");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
    await expect(h1).not.toHaveText(before);
    await expect(h1).toHaveText(/^\[.*\]$/);
    const page1 = ((await h1.textContent()) ?? "").trim();
    const expected = toAccented("{page} – {appName}")
      .replace("{page}", page1)
      .replace("{appName}", "wDit");
    await expect.poll(() => page.title()).toBe(expected);
    expect(await page.title()).not.toMatch(/[⁦-⁩]/);
    await expectNotReloaded(page);
  });

  test("TP-7.30: change the time zone → the inline hint names the new zone before saving (no request), then Save changes stores it with 'Saved.'", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Zone Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);

    await pick(zoneField(page), "Africa/Cairo");
    await expect(zoneField(page)).toHaveValue(/^Africa\/Cairo\b/);

    const hint = main(page).getByText(new RegExp(`${looseStart(ZONE_HINT_START).source}.*Cairo`));
    await expect(hint).toBeVisible();
    expect(posts.bodies).toEqual([]);

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(posts.bodies[0]).toMatchObject({ timeZone: "Africa/Cairo" });
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expectSuccessToast(page, SAVED);
  });

  test("TP-7.30x: Save changes is disabled while no field differs from me, enabled after a change, disabled again when it's undone", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Disabled Person");
    await openProfile(page);

    await expect(saveButton(page)).toBeDisabled();

    await nameField(page).fill("Disabled Person Two");
    await expect(saveButton(page)).toBeEnabled();

    await nameField(page).fill("Disabled Person");
    await expect(saveButton(page)).toBeDisabled();
  });

  test("TP-7.30x: the email is shown read-only with 'Contact the administrator to change your email.'", async ({
    page,
    request,
  }) => {
    const { email } = await signedInUser(page, request, "Email Person");
    await openProfile(page);

    await expect(main(page).getByText(email)).toBeVisible();
    await expect(
      main(page).getByText(looseText("Contact the administrator to change your email.")),
    ).toBeVisible();
    await expect(main(page).getByRole("textbox", { name: /email/i })).toHaveCount(0);
  });
});

test.describe("TP-7.32: Appearance (A-24, F-152, F-163)", () => {
  test.use({ colorScheme: "light" });

  test("TP-7.32: Dark → Save changes applies at once without a reload; it stays dark after a reload and when signed out; after System is set from another session, the next me load applies light", async ({
    page,
    request,
  }) => {
    const { email } = await signedInUser(page, request, "Theme Person");
    await openProfile(page);
    const html = page.locator("html");
    await expect(
      appearance(page).getByRole("radio", { name: catalogText("System") }),
    ).toBeChecked();
    await expect(html).toHaveAttribute("data-mode", "light");
    await markPage(page);

    await appearance(page).getByText(catalogText("Dark")).click();
    await expect(appearance(page).getByRole("radio", { name: catalogText("Dark") })).toBeChecked();
    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(((await answer.json()) as { theme: string }).theme).toBe("dark");
    await expect(html).toHaveAttribute("data-mode", "dark");
    await expectNotReloaded(page);

    await page.reload();
    await expect(nameField(page)).toBeVisible();
    await expect(html).toHaveAttribute("data-mode", "dark");

    await signOutFromMenu(page);
    await expect(page).toHaveURL(/\/sign-in/);
    await page.goto("/sign-in");
    await expect(html).toHaveAttribute("data-mode", "dark");
    expect(await page.evaluate(() => localStorage.getItem("budmon.theme"))).toBe("dark");

    const tokens = await signInByApi(request, email, E2E_PASSWORD);
    const changed = await request.post(PROFILE_PATH, {
      headers: { ...WEB_CLIENT, Authorization: `Bearer ${tokens.accessToken}` },
      data: { theme: "system" },
    });
    expect(changed.status(), await changed.text()).toBe(200);
    await page.reload();
    await expect(html).toHaveAttribute("data-mode", "dark");

    await submitSignIn(page, email);
    await expect(page).toHaveURL(/\/$/);
    await expect(html).toHaveAttribute("data-mode", "light");
    expect(await page.evaluate(() => localStorage.getItem("budmon.theme"))).toBe("system");
  });

  test("TP-7.32x: choosing Dark without saving changes nothing; the mode follows only after the server confirms", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Unsaved Theme");
    await openProfile(page);
    const html = page.locator("html");

    await appearance(page).getByText(catalogText("Dark")).click();

    await expect(appearance(page).getByRole("radio", { name: catalogText("Dark") })).toBeChecked();
    await expect(html).toHaveAttribute("data-mode", "light");
    expect(await page.evaluate(() => localStorage.getItem("budmon.theme"))).not.toBe("dark");
  });

  test("TP-7.32x: the group shows System, Light, Dark and the hint 'System follows your device's setting.'", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Theme Labels");
    await openProfile(page);

    const radios = appearance(page).getByRole("radio");
    await expect(radios).toHaveCount(3);
    for (const label of ["System", "Light", "Dark"]) {
      await expect(appearance(page).getByRole("radio", { name: catalogText(label) })).toHaveCount(
        1,
      );
    }
    await expect(
      main(page).getByText(looseText("System follows your device's setting.")),
    ).toBeVisible();
  });
});

test.describe("TP-7.34: a name with a control character (A-51, F-159, F-163)", () => {
  test("TP-7.34: set-up: name 'Mona\\u0007' → Create account shows 'Remove the hidden characters from your name.' under the name, and no accept is sent", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    let accepts = 0;
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/v1/invitations/accept") accepts += 1;
    });
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
    const name = page.getByLabel(catalogText("Your name"));
    await name.fill("Mona\u0007");
    await page.getByLabel(catalogText("Password")).fill(E2E_PASSWORD);

    await page.getByRole("button", { name: catalogText("Create account") }).click();

    await expectInvalidCharacters(page, name);
    expect(accepts).toBe(0);
  });

  test("TP-7.34x: set-up: the server's displayName invalid_format shows the same text under the name", async ({
    page,
    request,
  }) => {
    const { token } = await createInvitation(request, { email: uniqueEmail() });
    await page.route("**/api/v1/invitations/accept", (route) => route.fulfill(nameInvalidFormat));
    await openInvitation(page, token);
    await page.getByRole("button", { name: catalogText("Use a password") }).click();
    const name = page.getByLabel(catalogText("Your name"));
    await name.fill("Mona Hassan");
    await page.getByLabel(catalogText("Password")).fill(E2E_PASSWORD);

    await page.getByRole("button", { name: catalogText("Create account") }).click();

    await expect(page.locator("main h1")).toHaveText(catalogText("Set up your account"));
    await expectInvalidCharacters(page, name);
  });

  test("TP-7.34: profile: the same name → Save changes shows the message under the name, and no request is sent", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Control Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);

    await nameField(page).fill("Mona\u0007");
    await saveButton(page).click();

    await expectInvalidCharacters(page, nameField(page));
    expect(posts.bodies).toEqual([]);
  });

  test("TP-7.34: profile with the client rule bypassed: the server's 400 VALIDATION_FAILED displayName invalid_format shows the same text", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Server Rule Person");
    await openProfile(page);
    await page.route(`**${PROFILE_PATH}`, (route) => route.fulfill(nameInvalidFormat));

    await nameField(page).fill("Mona Two");
    const answered = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    expect((await answered).status()).toBe(400);

    await expectInvalidCharacters(page, nameField(page));
  });
});
