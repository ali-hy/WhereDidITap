// S-7 profile and preferences in the browser (identity LLD §8.1, F-152, F-159, F-162, F-163, A-24,
// A-51, A-140 to A-143, A-146, A-147, A-149, A-151, A-153; HLD J-9). TP-7.30, TP-7.32, TP-7.34,
// TP-7.38, TP-7.42 to TP-7.44, plus extra cases ending in "x".
// - Each test signs its own user up through the UI (a cookie session), then opens
//   /settings/profile.
// - Fields are found by their exact labels (A-140: set-up's texts); the currency dialog by A-141's
//   title and buttons ("Change currency", confirmed by the owner).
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

/** §8.1 `profile.saved`. */
const SAVED = "Saved.";
const INVALID_CHARACTERS = "Remove the hidden characters from your name.";
/** §8.1 `profile.currency.required`, also for the server's `unknown_currency` (A-153). */
const CURRENCY_REQUIRED = "Choose a base currency.";
/** §8.1 `profile.timeZone.required`, also for the server's `invalid_time_zone` (A-153). */
const TIME_ZONE_REQUIRED = "Choose a time zone.";
/** §8.1 `profile.name.tooLong`. */
const NAME_TOO_LONG = "Use at most 80 characters.";
/** F-174's mutation text for `VALIDATION_FAILED` (`error.validation.form`). */
const DETAILS_NEED_FIXING = "Some details need fixing.";
/** F-203 `error.unavailable` (503 or no connection), with `{appName}` = wDit. */
const UNAVAILABLE = "wDit is temporarily unavailable. Try again in a few minutes.";
const OPTIONS_PATH = "/api/v1/auth/sign-up-options";
const PROFILE_PATH = "/api/v1/me/profile";
const PAGE_NAME = "Profile & preferences";

/** A-142: profile.timeZoneHint with `{zone}` as the zone ID. */
const zoneHint = (zone: string): string =>
  `Dates of existing transactions won't change. 'Today' will follow ${zone}.`;

/** `text` as a whole-string pattern, ignoring RLMs and U+2066 to U+2069 anywhere (A-142). */
function withoutMarks(text: string): RegExp {
  const marks = "[\\u200f\\u2066-\\u2069]*";
  const chars = Array.from(text).map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${marks}${chars.join(marks)}${marks}$`);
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
// A-140: set-up's labels.
const nameField = (page: Page): Locator =>
  main(page).getByRole("textbox", { name: catalogText("Your name") });
const currencyField = (page: Page): Locator =>
  main(page).getByRole("combobox", { name: catalogText("Base currency") });
const zoneField = (page: Page): Locator =>
  main(page).getByRole("combobox", { name: catalogText("Time zone") });
const languageField = (page: Page): Locator =>
  main(page).getByRole("combobox", { name: catalogText("Language") });
/** A-141: the currency dialog, titled "Base currency". */
const currencyDialog = (page: Page): Locator =>
  page.getByRole("alertdialog", { name: catalogText("Base currency") });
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

/** A `400 VALIDATION_FAILED` envelope with one issue on `field` (§6's codes and messages). */
const validationFailed = (field: string, code: string, message: string) => ({
  status: 400,
  contentType: "application/json",
  body: JSON.stringify({
    defined: true,
    code: "VALIDATION_FAILED",
    status: 400,
    message: "Validation failed",
    data: { issues: [{ path: [field], code, message }] },
  }),
});

const nameInvalidFormat = validationFailed("displayName", "invalid_format", "Invalid format");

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

    const dialog = currencyDialog(page);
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
    await dialog.getByRole("button", { name: catalogText("Change currency") }).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(posts.bodies).toEqual([{ baseCurrency: code }]);
    expect(((await answer.json()) as { baseCurrency: string }).baseCurrency).toBe(code);
    await expect(dialog).toBeHidden();
    await expectSuccessToast(page, SAVED);
  });

  test("TP-7.30x: the currency dialog's Cancel sends nothing, keeps the new code and returns focus to Save changes", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Cancel Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);
    const code = (await currencyField(page).inputValue()).startsWith("EUR") ? "GBP" : "EUR";
    await pick(currencyField(page), code);
    await saveButton(page).click();
    const dialog = currencyDialog(page);
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: catalogText("Cancel") }).click();

    await expect(dialog).toBeHidden();
    expect(posts.bodies).toEqual([]);
    await expect(currencyField(page)).toHaveValue(new RegExp(`^${code}\\b`));
    await expect(saveButton(page)).toBeFocused();
  });

  test("TP-7.30x: name and currency changed → Save changes, then Change currency → exactly one me.updateProfile with both fields, then 'Saved.' (A-141)", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Both Fields Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);
    const code = (await currencyField(page).inputValue()).startsWith("EUR") ? "GBP" : "EUR";

    await nameField(page).fill("Both Fields Renamed");
    await pick(currencyField(page), code);
    await expect(currencyField(page)).toHaveValue(new RegExp(`^${code}\\b`));
    await saveButton(page).click();
    const dialog = currencyDialog(page);
    await expect(dialog).toBeVisible();
    expect(posts.bodies).toEqual([]);

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await dialog.getByRole("button", { name: catalogText("Change currency") }).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    await expectSuccessToast(page, SAVED);
    expect(posts.bodies).toEqual([{ displayName: "Both Fields Renamed", baseCurrency: code }]);
    const me = (await answer.json()) as { displayName: string; baseCurrency: string };
    expect(me).toMatchObject({ displayName: "Both Fields Renamed", baseCurrency: code });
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
    expect(await page.title()).not.toMatch(/[\u2066-\u2069]/);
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

    const hint = main(page).getByText(withoutMarks(zoneHint("Africa/Cairo")));
    await expect(hint).toBeVisible();
    expect(posts.bodies).toEqual([]);

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(posts.bodies).toEqual([{ timeZone: "Africa/Cairo" }]);
    await expect(hint).toBeHidden();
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

  test("TP-7.32x: a theme-only save sends exactly { theme: 'dark' } (changed fields only)", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Theme Body Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);

    await appearance(page).getByText(catalogText("Dark")).click();
    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    const answer = await saved;

    expect(answer.status(), await answer.text()).toBe(200);
    expect(posts.bodies).toEqual([{ theme: "dark" }]);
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

/** The form's own error summary (P-F-213's `FormErrorSummary`, `role="alert"`). */
const formSummary = (page: Page): Locator => main(page).locator("form").getByRole("alert");

/** `field` carries `text` as its error: shown, `aria-invalid`, in its description, and focused. */
async function expectFieldError(page: Page, field: Locator, text: string): Promise<void> {
  await expect(main(page).getByText(looseText(text))).toBeVisible();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAccessibleDescription(looseAnywhere(text));
  await expect(field).toBeFocused();
}

/** A zone other than the user's own (the e2e user's zone depends on the browser's). */
async function otherZone(page: Page): Promise<string> {
  return (await zoneIdShown(page)) === "Africa/Cairo" ? "Asia/Tokyo" : "Africa/Cairo";
}

test.describe("TP-7.30x: the profile page's server errors, load failure and refresh (F-163, P-F-213, P-A-399, F-203)", () => {
  test("TP-7.30x: me.updateProfile answering 400 VALIDATION_FAILED baseCurrency unknown_currency → 'Choose a base currency.' under Base currency (A-153), aria-invalid, focus on it, no summary, the code kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Unknown Currency");
    await openProfile(page);
    const code = (await currencyField(page).inputValue()).startsWith("EUR") ? "GBP" : "EUR";
    await page.route(`**${PROFILE_PATH}`, (route) =>
      route.fulfill(validationFailed("baseCurrency", "unknown_currency", "Unknown currency")),
    );
    await pick(currencyField(page), code);
    await saveButton(page).click();
    const dialog = currencyDialog(page);
    await expect(dialog).toBeVisible();

    const answered = page.waitForResponse(isPost(PROFILE_PATH));
    await dialog.getByRole("button", { name: catalogText("Change currency") }).click();
    expect((await answered).status()).toBe(400);

    await expect(dialog).toBeHidden();
    await expectFieldError(page, currencyField(page), CURRENCY_REQUIRED);
    await expect(formSummary(page)).toHaveCount(0);
    await expect(currencyField(page)).toHaveValue(new RegExp(`^${code}\\b`));
    await expect(toastWith(page, looseText(SAVED))).toHaveCount(0);
  });

  test("TP-7.30x: me.updateProfile answering 400 VALIDATION_FAILED timeZone invalid_time_zone → 'Choose a time zone.' under Time zone (A-153), aria-invalid, focus on it, no summary, the zone kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Invalid Zone");
    await openProfile(page);
    const target = await otherZone(page);
    await page.route(`**${PROFILE_PATH}`, (route) =>
      route.fulfill(validationFailed("timeZone", "invalid_time_zone", "Invalid time zone")),
    );
    await pick(zoneField(page), target);
    await expect(zoneField(page)).toHaveValue(new RegExp(`^${target}\\b`));

    const answered = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    expect((await answered).status()).toBe(400);

    await expectFieldError(page, zoneField(page), TIME_ZONE_REQUIRED);
    await expect(formSummary(page)).toHaveCount(0);
    await expect(zoneField(page)).toHaveValue(new RegExp(`^${target}\\b`));
    await expect(toastWith(page, looseText(SAVED))).toHaveCount(0);
  });

  for (const failure of ["503", "a network abort"] as const) {
    test(`TP-7.30x: me.updateProfile failing with ${failure} → the form's role="alert" summary with the mutation text, focused; the fields keep their values and Save changes stays enabled`, async ({
      page,
      request,
    }) => {
      await signedInUser(page, request, "Failing Save");
      await openProfile(page);
      const target = await otherZone(page);
      await page.route(`**${PROFILE_PATH}`, (route) =>
        failure === "503"
          ? route.fulfill({ status: 503, contentType: "text/plain", body: "Service Unavailable" })
          : route.abort("connectionrefused"),
      );
      await nameField(page).fill("Failing Save Renamed");
      await pick(zoneField(page), target);

      await saveButton(page).click();

      const summary = formSummary(page);
      await expect(summary).toHaveCount(1);
      await expect(summary).toHaveText(looseText(UNAVAILABLE));
      await expect(summary).toBeFocused();
      await expect(nameField(page)).toHaveValue("Failing Save Renamed");
      await expect(zoneField(page)).toHaveValue(new RegExp(`^${target}\\b`));
      await expect(saveButton(page)).toBeEnabled();
      await expect(toastWith(page, looseText(SAVED))).toHaveCount(0);
    });
  }

  test("TP-7.30x: auth.signUpOptions failing (503) → the unavailable text in a role='alert' with Try again and no form; Try again succeeding shows the form (HLD S-9: load failure → P-S-2)", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Options Fail");
    let reads = 0;
    await page.route(`**${OPTIONS_PATH}`, async (route) => {
      reads += 1;
      if (reads === 1) {
        await route.fulfill({
          status: 503,
          contentType: "text/plain",
          body: "Service Unavailable",
        });
      } else {
        await route.continue();
      }
    });

    await page.goto("/settings/profile");

    const alert = main(page).getByRole("alert");
    await expect(alert).toHaveText(looseText(UNAVAILABLE));
    const retry = main(page).getByRole("button", { name: catalogText("Try again") });
    await expect(retry).toBeVisible();
    await expect(nameField(page)).toHaveCount(0);

    await retry.click();

    await expect(nameField(page)).toBeVisible();
    await expect(alert).toHaveCount(0);
    expect(reads).toBe(2);
  });

  test("TP-7.30x: a saved time-zone change invalidates every query: the page's auth.signUpOptions is read again", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Refresh Person");
    await openProfile(page);
    const target = await otherZone(page);
    let optionReads = 0;
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === OPTIONS_PATH) optionReads += 1;
    });
    await pick(zoneField(page), target);

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    expect((await saved).status()).toBe(200);

    await expect.poll(() => optionReads).toBeGreaterThan(0);
  });
});

/** The settings navigation (F-162). */
const settingsNav = (page: Page): Locator =>
  page.getByRole("navigation", { name: catalogText("Settings") });

/** The zone ID at the start of the time-zone field's label (A-142: the label starts with it). */
async function zoneIdShown(page: Page): Promise<string> {
  const value = (await zoneField(page).inputValue()).replace(/[\u200f\u2066-\u2069]/g, "");
  return value.split(" ")[0] ?? value;
}

/** Opens the combobox's list from its trigger button (named as the field), showing every option. */
async function openList(page: Page, label: string): Promise<Locator> {
  await main(page)
    .getByRole("button", { name: catalogText(label) })
    .click();
  const listbox = page.getByRole("listbox");
  await expect(listbox).toBeVisible();
  return listbox.getByRole("option");
}

/** `codes` labelled as A-143 says: Intl.DisplayNames in the page's locale, the code as fallback. */
async function languageLabels(page: Page, codes: readonly string[]): Promise<string[]> {
  return page.evaluate(
    (list) =>
      list.map(
        (code) =>
          new Intl.DisplayNames([document.documentElement.lang], { type: "language" }).of(code) ??
          code,
      ),
    [...codes],
  );
}

/** F-59's locales, as the API answers them. */
async function signUpLocales(request: APIRequestContext): Promise<string[]> {
  const answer = await request.get("/api/v1/auth/sign-up-options", { headers: WEB_CLIENT });
  expect(answer.status(), await answer.text()).toBe(200);
  return ((await answer.json()) as { locales: string[] }).locales;
}

test.describe("TP-7.38: the profile page's texts, way in, zone hint, dialog and language list (A-140 to A-143)", () => {
  test("TP-7.38 (a): the settings nav lists 'Profile & preferences' then 'Sign-in & security'; the first opens /settings/profile with the h1 and the title 'Profile & preferences – wDit'", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Nav Person");
    await page.goto("/settings");
    await expect(main(page).locator("h1")).toHaveText(looseText("Settings"));
    const links = settingsNav(page).getByRole("link");

    await expect(links.nth(0)).toHaveAccessibleName(catalogText(PAGE_NAME));
    await expect(links.nth(1)).toHaveAccessibleName(catalogText("Sign-in & security"));
    await links.nth(0).click();

    await expect(page).toHaveURL((u) => u.pathname === "/settings/profile");
    await expect(main(page).locator("h1")).toHaveText(looseText(PAGE_NAME));
    await expect(main(page).locator("h1")).toHaveCount(1);
    await expect
      .poll(async () => (await page.title()).replaceAll("\u200f", ""))
      .toBe(`${PAGE_NAME} – wDit`);
    expect(await page.title()).not.toMatch(/[\u2066-\u2069]/);
    await expect(nameField(page)).toBeVisible();
  });

  test("TP-7.38 (b): the form - a textbox 'Your name', comboboxes 'Base currency', 'Time zone', 'Language'; 'Email', the email in <bdi dir=ltr> and the note; no email textbox", async ({
    page,
    request,
  }) => {
    const { email, name } = await signedInUser(page, request, "Form Person");
    await openProfile(page);

    await expect(nameField(page)).toHaveValue(name);
    await expect(currencyField(page)).toBeVisible();
    await expect(zoneField(page)).toBeVisible();
    await expect(languageField(page)).toBeVisible();
    await expect(main(page).getByText(catalogText("Email"), { exact: true })).toBeVisible();
    const address = main(page).locator('bdi[dir="ltr"]').filter({ hasText: email });
    await expect(address).toHaveCount(1);
    await expect(address).toHaveText(email);
    await expect(
      main(page).getByText(looseText("Contact the administrator to change your email.")),
    ).toBeVisible();
    await expect(main(page).getByRole("textbox", { name: /email/i })).toHaveCount(0);
    const inputsWithEmail = await main(page)
      .locator("input, textarea")
      .evaluateAll(
        (els, value) => els.filter((el) => (el as HTMLInputElement).value === value).length,
        email,
      );
    expect(inputsWithEmail).toBe(0);
  });

  test("TP-7.38 (c): picking Africa/Cairo gives the Time zone combobox exactly the hint naming Africa/Cairo (no offset); picking the user's zone again removes it", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Hint Person");
    await openProfile(page);
    const ownLabel = await zoneField(page).inputValue();
    const own = await zoneIdShown(page);
    const target = own === "Africa/Cairo" ? "Asia/Tokyo" : "Africa/Cairo";
    await expect(zoneField(page)).toHaveAccessibleDescription("");

    await pick(zoneField(page), target);

    await expect(zoneField(page)).toHaveValue(new RegExp(`^${target}\\b`));
    await expect(zoneField(page)).toHaveAccessibleDescription(withoutMarks(zoneHint(target)));

    const options = await openList(page, "Time zone");
    await options.filter({ hasText: ownLabel }).first().click();

    await expect(zoneField(page)).toHaveValue(ownLabel);
    await expect(zoneField(page)).toHaveAccessibleDescription("");
    await expect(main(page).getByText(/'Today' will follow/)).toHaveCount(0);
  });

  test("TP-7.38 (d): another currency → Save changes opens an alertdialog named 'Base currency' with the confirmation text, 'Change currency' then 'Cancel'; Escape closes it, nothing is sent, the new code stays and focus is on Save changes", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Escape Person");
    await openProfile(page);
    const posts = recordProfilePosts(page);
    const code = (await currencyField(page).inputValue()).startsWith("EUR") ? "GBP" : "EUR";
    await pick(currencyField(page), code);

    await saveButton(page).click();

    const dialog = currencyDialog(page);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        looseText(
          `Change base currency to ${code}? Totals and budgets will be shown in ${code}. Your accounts keep their own currencies.`,
        ),
      ),
    ).toBeVisible();
    const confirm = dialog.getByRole("button", { name: catalogText("Change currency") });
    const cancel = dialog.getByRole("button", { name: catalogText("Cancel") });
    await expect(confirm).toBeVisible();
    await expect(cancel).toBeVisible();
    const order = await dialog
      .getByRole("button")
      .evaluateAll((els) =>
        els.map((el) => el.textContent.replace(/[\u200f\u2066-\u2069]/g, "").trim()),
      );
    expect(order.indexOf("Change currency")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("Change currency")).toBeLessThan(order.indexOf("Cancel"));

    await page.keyboard.press("Escape");

    await expect(dialog).toBeHidden();
    expect(posts.bodies).toEqual([]);
    await expect(currencyField(page)).toHaveValue(new RegExp(`^${code}\\b`));
    await expect(saveButton(page)).toBeFocused();
    await expect(saveButton(page)).toBeEnabled();
  });

  test("TP-7.38 (e): the Language list has one option per F-59 locale, in F-59's order, labelled with Intl.DisplayNames in the page's locale", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Languages Person");
    const locales = await signUpLocales(request);
    await openProfile(page);
    const labels = await languageLabels(page, locales);

    const options = await openList(page, "Language");

    await expect(options).toHaveCount(locales.length);
    expect((await options.allTextContents()).map((t) => t.trim())).toEqual(labels);
  });

  test("TP-7.38 (f): with sign-up options listing only en-XA, the field still shows the user's language and the list is en-XA's label then the user's", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Appended Person");
    await page.route("**/api/v1/auth/sign-up-options", async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as Record<string, unknown>;
      await route.fulfill({ response: answer, json: { ...body, locales: ["en-XA"] } });
    });
    await openProfile(page);
    const own = await page.evaluate(() => document.documentElement.lang);
    const [xa = "", mine = ""] = await languageLabels(page, ["en-XA", own]);
    if (own === "en") expect(mine).toBe("English");

    await expect(languageField(page)).toHaveValue(mine);
    const options = await openList(page, "Language");

    expect((await options.allTextContents()).map((t) => t.trim())).toEqual([xa, mine]);
  });

  test("TP-7.38 (g): a stored zone the browser's Intl doesn't list (Etc/GMT-4) and a base currency missing from sign-up options are each shown as the field's value and listed once, last (A-151)", async ({
    page,
    request,
  }) => {
    const { email } = await signedInUser(page, request, "Own Values Person");
    const tokens = await signInByApi(request, email, E2E_PASSWORD);
    const set = await request.post(PROFILE_PATH, {
      headers: { ...WEB_CLIENT, Authorization: `Bearer ${tokens.accessToken}` },
      data: { timeZone: "Etc/GMT-4" },
    });
    expect(set.status(), await set.text()).toBe(200);
    const stored = (await set.json()) as { timeZone: string; baseCurrency: string };
    const zone = stored.timeZone;
    const own = stored.baseCurrency;
    // Precondition: the test browser's Intl doesn't list the stored zone.
    expect(await page.evaluate((z) => Intl.supportedValuesOf("timeZone").includes(z), zone)).toBe(
      false,
    );
    let removed = 0;
    await page.route(`**${OPTIONS_PATH}`, async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as { currencies: { code: string }[] };
      const currencies = body.currencies.filter((c) => c.code !== own);
      removed = body.currencies.length - currencies.length;
      await route.fulfill({ response: answer, json: { ...body, currencies } });
    });

    await openProfile(page);
    // Precondition: the stubbed options left out exactly the user's currency.
    expect(removed).toBe(1);

    const currencyLabel = await page.evaluate(
      (code) =>
        `${code} – ${new Intl.DisplayNames([document.documentElement.lang], { type: "currency" }).of(code) ?? code}`,
      own,
    );
    await expect(zoneField(page)).toHaveValue(zone);
    const zones = (await (await openList(page, "Time zone")).allTextContents()).map((t) =>
      t.trim(),
    );
    expect(zones.at(-1)).toBe(zone);
    expect(zones.filter((t) => t === zone)).toHaveLength(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);

    await expect(currencyField(page)).toHaveValue(currencyLabel);
    const currencies = (await (await openList(page, "Base currency")).allTextContents()).map((t) =>
      t.trim(),
    );
    expect(currencies.at(-1)).toBe(currencyLabel);
    expect(currencies.filter((t) => t === currencyLabel)).toHaveLength(1);
  });
});

// ---- A-146, A-147, A-149: applying a save, focus after it, and mixed server issues ----

/** `text` in English (with ar-XB's marks) or in en-XA's accented form, for after a switch to en-XA. */
function enOrXa(text: string): RegExp {
  return new RegExp(`${catalogText(text).source}|${looseText(toAccented(text)).source}`);
}

/** F-203's `error.unavailable` in English (ar-XB marks allowed) or en-XA (`{appName}` kept as is). */
const UNAVAILABLE_ANY = new RegExp(
  `${looseText(UNAVAILABLE).source}|${
    looseText(
      toAccented("{appName} is temporarily unavailable. Try again in a few minutes.").replace(
        "{appName}",
        "wDit",
      ),
    ).source
  }`,
);

/** The tag name of the focused element (`BODY` when focus was dropped). */
const activeTag = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.tagName ?? null);

/** Focus is somewhere other than `<body>`. */
async function expectFocusKept(page: Page): Promise<void> {
  expect(await activeTag(page)).not.toBe("BODY");
}

/** A `400 VALIDATION_FAILED` envelope with one issue per [field, code] (P-§5.1). */
const validationFailedWith = (issues: readonly (readonly [string, string])[]) => ({
  status: 400,
  contentType: "application/json",
  body: JSON.stringify({
    defined: true,
    code: "VALIDATION_FAILED",
    status: 400,
    message: "Validation failed",
    data: { issues: issues.map(([field, code]) => ({ path: [field], code, message: code })) },
  }),
});

/** Another base currency than the one the field shows. */
async function otherCurrency(page: Page): Promise<string> {
  return (await currencyField(page).inputValue()).startsWith("EUR") ? "GBP" : "EUR";
}

const heading = (page: Page): Locator => main(page).locator("h1");

test.describe("TP-7.42: a save applies me.updateProfile's answer without re-reading me (F-163, F-152 replaceMe, A-146)", () => {
  test.use({ colorScheme: "light" });

  test("TP-7.42: with every GET /api/v1/me answering 503 - (a) Dark and en-XA saved → one POST, no GET, 'Saved.', dark and lang en-XA without a reload, no unavailable screen, the last email untouched; (b) a zone saved while sign-up options are held → Save changes not busy and disabled within 1 s, still no GET", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Answer Person");
    await openProfile(page);
    await page.evaluate(() => {
      localStorage.setItem("budmon.lastEmail", "sentinel@example.invalid");
    });
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-mode", "light");
    let meGets = 0;
    await page.route(
      (url) => url.pathname === "/api/v1/me",
      async (route) => {
        if (route.request().method() === "GET") {
          meGets += 1;
          await route.fulfill({
            status: 503,
            contentType: "text/plain",
            body: "Service Unavailable",
          });
        } else {
          await route.continue();
        }
      },
    );
    const posts = recordProfilePosts(page);
    const xaLabel = await page.evaluate(
      () =>
        new Intl.DisplayNames([document.documentElement.lang], { type: "language" }).of("en-XA") ??
        "en-XA",
    );
    await markPage(page);

    // (a) Appearance and language.
    await appearance(page).getByText(catalogText("Dark")).click();
    await pick(languageField(page), xaLabel);
    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    expect((await saved).status()).toBe(200);

    await expect(toastWith(page, enOrXa(SAVED)).first()).toBeVisible();
    await expect(html).toHaveAttribute("data-mode", "dark");
    await expect(html).toHaveAttribute("lang", "en-XA");
    await expectNotReloaded(page);
    await expect(main(page).getByRole("textbox", { name: enOrXa("Your name") })).toBeVisible();
    await expect(page.getByText(UNAVAILABLE_ANY)).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("budmon.lastEmail"))).toBe(
      "sentinel@example.invalid",
    );
    expect(posts.bodies).toHaveLength(1);
    expect(meGets).toBe(0);

    // (b) A zone change while the refreshed sign-up options are held for 3 s.
    let optionsAnswered = false;
    await page.route(`**${OPTIONS_PATH}`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      optionsAnswered = true;
      await route.continue();
    });
    const zone = main(page).getByRole("combobox", { name: enOrXa("Time zone") });
    const shown = (await zone.inputValue()).replace(/[\u200f\u2066-\u2069]/g, "").split(" ")[0];
    const target = shown === "Africa/Cairo" ? "Asia/Tokyo" : "Africa/Cairo";
    await pick(zone, target);
    const save = main(page).getByRole("button", { name: enOrXa("Save changes") });
    const zoneSaved = page.waitForResponse(isPost(PROFILE_PATH));
    await save.click();
    expect((await zoneSaved).status()).toBe(200);

    await expect(save).not.toHaveAttribute("aria-busy", { timeout: 1000 });
    await expect(save).toBeDisabled({ timeout: 1000 });
    expect(optionsAnswered).toBe(false);
    expect(posts.bodies).toHaveLength(2);
    expect(meGets).toBe(0);
  });
});

test.describe("TP-7.43: focus after a save and after the currency dialog (F-163, A-147)", () => {
  test("TP-7.43 (a): change the name, click Save changes → once 'Saved.' shows, focus on the page's h1", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Focus Click");
    await openProfile(page);
    await nameField(page).fill("Focus Click Renamed");

    await saveButton(page).click();

    await expectSuccessToast(page, SAVED);
    await expect(heading(page)).toBeFocused();
    await expectFocusKept(page);
  });

  test("TP-7.43 (b): Dark chosen with the keyboard, Tab to Save changes, Enter → once 'Saved.' shows, focus on the h1", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Focus Keys");
    await openProfile(page);
    const checked = appearance(page).getByRole("radio", { checked: true });
    await checked.focus();
    const dark = appearance(page).getByRole("radio", { name: catalogText("Dark") });
    // System, Light, Dark: at most two steps from the checked radio.
    for (let step = 0; step < 2 && !(await dark.isChecked()); step += 1) {
      await page.keyboard.press("ArrowDown");
    }
    await expect(dark).toBeChecked();
    await page.keyboard.press("Tab");
    await expect(saveButton(page)).toBeFocused();

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await page.keyboard.press("Enter");
    expect((await saved).status()).toBe(200);

    await expectSuccessToast(page, SAVED);
    await expect(heading(page)).toBeFocused();
    await expectFocusKept(page);
  });

  test("TP-7.43 (c): another currency, Save changes, Enter on Change currency → focus on Save changes (aria-busy) while the request runs, then on the h1", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Focus Currency");
    await openProfile(page);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**${PROFILE_PATH}`, async (route) => {
      await held;
      await route.continue();
    });
    await pick(currencyField(page), await otherCurrency(page));
    await saveButton(page).click();
    const dialog = currencyDialog(page);
    await expect(dialog).toBeVisible();
    const confirm = dialog.getByRole("button", { name: catalogText("Change currency") });

    const requested = page.waitForRequest(
      (r) => new URL(r.url()).pathname === PROFILE_PATH && r.method() === "POST",
    );
    await confirm.focus();
    await page.keyboard.press("Enter");
    await requested;

    await expect(dialog).toBeHidden();
    await expect(saveButton(page)).toBeFocused();
    await expect(saveButton(page)).toHaveAttribute("aria-busy", "true");
    await expectFocusKept(page);

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    release();
    expect((await saved).status()).toBe(200);

    await expectSuccessToast(page, SAVED);
    await expect(heading(page)).toBeFocused();
    await expectFocusKept(page);
  });

  test("TP-7.43 (d): change the name and press Enter in it → after 'Saved.', focus stays in Your name", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Focus Enter");
    await openProfile(page);
    await nameField(page).fill("Focus Enter Renamed");

    const saved = page.waitForResponse(isPost(PROFILE_PATH));
    await nameField(page).press("Enter");
    expect((await saved).status()).toBe(200);

    await expectSuccessToast(page, SAVED);
    await expect(nameField(page)).toBeFocused();
    await expect(nameField(page)).toBeEnabled();
  });

  test("TP-7.43 (e): me.updateProfile aborted, the name changed → Save changes → focus on the summary, Save changes enabled, the name kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Focus Abort");
    await openProfile(page);
    await page.route(`**${PROFILE_PATH}`, (route) => route.abort());
    await nameField(page).fill("Focus Abort Renamed");

    await saveButton(page).click();

    await expect(formSummary(page)).toBeFocused();
    await expect(saveButton(page)).toBeEnabled();
    await expect(nameField(page)).toHaveValue("Focus Abort Renamed");
    await expectFocusKept(page);
  });

  test("TP-7.43 (f): me.updateProfile aborted, through the currency dialog → focus on the summary, Save changes enabled, the values kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Focus Abort Dialog");
    await openProfile(page);
    await page.route(`**${PROFILE_PATH}`, (route) => route.abort());
    const code = await otherCurrency(page);
    await nameField(page).fill("Focus Abort Dialog Renamed");
    await pick(currencyField(page), code);
    await saveButton(page).click();
    const dialog = currencyDialog(page);
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: catalogText("Change currency") }).click();

    await expect(dialog).toBeHidden();
    await expect(formSummary(page)).toBeFocused();
    await expect(saveButton(page)).toBeEnabled();
    await expect(nameField(page)).toHaveValue("Focus Abort Dialog Renamed");
    await expect(currencyField(page)).toHaveValue(new RegExp(`^${code}\\b`));
    await expectFocusKept(page);
  });
});

test.describe("TP-7.44: server issues on fields and off them (F-163, A-149, A-153)", () => {
  /** Changes the name and the zone (and in `withCurrency` the currency, confirmed), then saves. */
  async function saveAgainst(
    page: Page,
    issues: readonly (readonly [string, string])[],
    withCurrency = false,
  ): Promise<{ name: string; zone: string; code: string | null }> {
    await openProfile(page);
    const zone = await otherZone(page);
    const code = withCurrency ? await otherCurrency(page) : null;
    await page.route(`**${PROFILE_PATH}`, (route) => route.fulfill(validationFailedWith(issues)));
    const name = "Issues Renamed";
    await nameField(page).fill(name);
    await pick(zoneField(page), zone);
    if (code !== null) await pick(currencyField(page), code);
    const answered = page.waitForResponse(isPost(PROFILE_PATH));
    await saveButton(page).click();
    if (code !== null) {
      await currencyDialog(page)
        .getByRole("button", { name: catalogText("Change currency") })
        .click();
    }
    expect((await answered).status()).toBe(400);
    return { name, zone, code };
  }

  async function expectValuesKept(
    page: Page,
    kept: { name: string; zone: string; code: string | null },
  ): Promise<void> {
    await expect(nameField(page)).toHaveValue(kept.name);
    await expect(zoneField(page)).toHaveValue(new RegExp(`^${kept.zone}\\b`));
    if (kept.code !== null) {
      await expect(currencyField(page)).toHaveValue(new RegExp(`^${kept.code}\\b`));
    }
  }

  /** The summary holds exactly one entry, `error.validation.form`, and has focus. */
  async function expectOneEntrySummary(page: Page): Promise<void> {
    const summary = formSummary(page);
    await expect(summary).toHaveCount(1);
    await expect(summary.getByRole("listitem")).toHaveCount(1);
    await expect(summary.getByRole("listitem")).toHaveText(looseText(DETAILS_NEED_FIXING));
    await expect(summary).toBeFocused();
  }

  test("TP-7.44 (a): displayName too_big and locale unsupported_locale → 'Use at most 80 characters.' on Your name (aria-invalid) and a summary with exactly 'Some details need fixing.', focused; the values kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Mixed Issues");

    const kept = await saveAgainst(page, [
      ["displayName", "too_big"],
      ["locale", "unsupported_locale"],
    ]);

    await expect(main(page).getByText(looseText(NAME_TOO_LONG))).toBeVisible();
    await expect(nameField(page)).toHaveAttribute("aria-invalid", "true");
    await expect(nameField(page)).toHaveAccessibleDescription(looseAnywhere(NAME_TOO_LONG));
    await expectOneEntrySummary(page);
    await expectValuesKept(page, kept);
  });

  test("TP-7.44 (b): locale unsupported_locale only → no field error; the same one-entry summary, focused; the values kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Unmapped Issue");

    const kept = await saveAgainst(page, [["locale", "unsupported_locale"]]);

    await expectOneEntrySummary(page);
    for (const field of [nameField(page), zoneField(page), currencyField(page)]) {
      await expect(field).not.toHaveAttribute("aria-invalid", "true");
    }
    await expectValuesKept(page, kept);
  });

  test("TP-7.44 (c): baseCurrency unknown_currency and timeZone invalid_time_zone → 'Choose a base currency.' and 'Choose a time zone.' on their fields, no summary, focus on Base currency; the values kept", async ({
    page,
    request,
  }) => {
    await signedInUser(page, request, "Mapped Issues");

    const kept = await saveAgainst(
      page,
      [
        ["baseCurrency", "unknown_currency"],
        ["timeZone", "invalid_time_zone"],
      ],
      true,
    );

    await expectFieldError(page, currencyField(page), CURRENCY_REQUIRED);
    await expect(main(page).getByText(looseText(TIME_ZONE_REQUIRED))).toBeVisible();
    await expect(zoneField(page)).toHaveAttribute("aria-invalid", "true");
    await expect(zoneField(page)).toHaveAccessibleDescription(looseAnywhere(TIME_ZONE_REQUIRED));
    await expect(nameField(page)).not.toHaveAttribute("aria-invalid", "true");
    await expect(formSummary(page)).toHaveCount(0);
    await expectValuesKept(page, kept);
  });
});
