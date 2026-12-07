// F-158's later reset link in the same tab (identity LLD A-122 N-1, as F-159's A-52, A-64, A-65):
// - TP-5.33: a hashchange with `t` strips, stores and previews the new link, clears the form and
//   focuses the h1; a fragment without `t` changes nothing; a malformed one shows the expired panel.
// - TP-5.34: work in flight: a stale preview answer is ignored; during a save the fragment is only
//   stripped; while signed in the notice stays; a sign-out in flight previews the newer link.
// Reset emails come from the e2e stack's memory sender (GET /api/v1/__test/emails), so tests poll.
import type { APIRequestContext, Request } from "@playwright/test";
import {
  catalogText,
  createUser,
  expect,
  isPost,
  looseText,
  submitSignIn,
  test,
  WEB_CLIENT,
  type Page,
} from "../identity.js";

test.describe.configure({ timeout: 120_000 });

const PREVIEW = "/api/v1/auth/password-reset/preview";
const CONFIRM = "/api/v1/auth/password-reset/confirm";
const STORE_KEY = "budmon.reset";
const NEW_PASSWORD = "copper lantern meadow";
const RESET_SUBJECT = /^Reset your wDit password$/;
const RESET_TOKEN = /\/reset-password#t=(bmp_[A-Za-z0-9_-]{43})/;
const FORM_TITLE = "Choose a new password";
const INVALID_TITLE = "Reset your password";

// ---- Helpers ----

interface SentEmail {
  to: string;
  subject: string;
  text: string;
}

/** Requests a reset link for `email` and returns its token (one not in `known`). */
async function requestLink(
  request: APIRequestContext,
  email: string,
  known: string[] = [],
): Promise<string> {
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
        token = ((await all.json()) as SentEmail[])
          .filter((m) => m.to === email && RESET_SUBJECT.test(m.subject))
          .map((m) => RESET_TOKEN.exec(m.text)?.[1])
          .find((t): t is string => t !== undefined && !known.includes(t));
        return token ?? null;
      },
      { timeout: 30_000, intervals: [250] },
    )
    .not.toBeNull();
  if (token === undefined) throw new Error("no reset token");
  return token;
}

/** Two valid reset links L1 and L2 for `email`. */
async function twoLinks(request: APIRequestContext, email: string): Promise<[string, string]> {
  const l1 = await requestLink(request, email);
  const l2 = await requestLink(request, email, [l1]);
  return [l1, l2];
}

const tokenOf = (r: Request): unknown => (r.postDataJSON() as { token?: unknown } | null)?.token;

/** The token of every preview request from now on. */
function recordPreviews(page: Page): unknown[] {
  const tokens: unknown[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === PREVIEW) tokens.push(tokenOf(r));
  });
  return tokens;
}

/** The stored entry's `t`, or null when there's no entry. */
const storedToken = (page: Page): Promise<unknown> =>
  page.evaluate((key) => {
    const raw = sessionStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as { t?: unknown }).t;
  }, STORE_KEY);

const currentHash = (page: Page): Promise<string> => page.evaluate(() => location.hash);

/** Puts `#t=<token>` in the address bar of the open page (a same-document navigation). */
async function pasteLink(page: Page, token: string): Promise<void> {
  await page.evaluate((t) => {
    location.hash = `#t=${t}`;
  }, token);
}

/** Two animation frames, so the page has handled whatever just arrived. */
const settle = (page: Page): Promise<unknown> =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );

/** Resolves once `request` has ended: its body received, or failed. */
function ended(page: Page, request: Request): Promise<unknown> {
  return Promise.race([
    page.waitForEvent("requestfinished", { predicate: (r) => r === request, timeout: 10_000 }),
    page.waitForEvent("requestfailed", { predicate: (r) => r === request, timeout: 10_000 }),
  ]);
}

/** Records the text of every h1 that receives focus, from the next document load on. */
async function recordH1Focus(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { h1Focus: string[] };
    w.h1Focus = [];
    document.addEventListener("focusin", (e) => {
      if (e.target instanceof HTMLHeadingElement && e.target.tagName === "H1") {
        w.h1Focus.push(e.target.textContent);
      }
    });
  });
}

const h1Focus = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { h1Focus: string[] }).h1Focus);

const clearH1Focus = (page: Page): Promise<void> =>
  page.evaluate(() => {
    (window as unknown as { h1Focus: string[] }).h1Focus = [];
  });

const heading = (page: Page) => page.locator("main h1");
const newPasswordField = (page: Page) =>
  page.locator("main").getByLabel(catalogText("New password"));
const saveButton = (page: Page) =>
  page.locator("main").getByRole("button", { name: catalogText("Save password") });
const signOutButton = (page: Page) =>
  page.locator("main").getByRole("button", { name: catalogText("Sign out and continue") });
const signedInNotice = (page: Page, email: string) =>
  page
    .locator("main")
    .getByText(looseText(`You're signed in as ${email}. Sign out to use this reset link.`));

/** Waits for the preview of `token` to answer. */
const previewOf = (page: Page, token: string) =>
  page.waitForResponse((r) => isPost(PREVIEW)(r) && tokenOf(r.request()) === token);

/** Opens `/reset-password#t=<token>` signed out and waits for the form. */
async function openForm(page: Page, token: string): Promise<void> {
  await page.goto(`/reset-password#t=${token}`);
  await expect(heading(page)).toHaveText(catalogText(FORM_TITLE));
  await expect(newPasswordField(page)).toBeVisible();
}

/** Signs `email` in through the sign-in page and waits for the home. */
async function signInThroughUi(page: Page, email: string): Promise<void> {
  await submitSignIn(page, email);
  await expect(page).toHaveURL((u) => u.pathname === "/");
}

// ---- TP-5.33 ----

test.describe("TP-5.33: a later reset link pasted into the tab (F-158 hashchange, A-122 N-1)", () => {
  test("TP-5.33 (a): on L1's form with a typed password, location.hash = #t=<L2> → stripped at once; one preview with L2's token; L2 stored; the form afresh with New password empty and focus on its h1; Back leaves no #t=", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Reset Hash Person" });
    const [l1, l2] = await twoLinks(request, user.email);
    await openForm(page, l1);
    await newPasswordField(page).fill(NEW_PASSWORD);
    const previews = recordPreviews(page);
    const l2Previewed = previewOf(page, l2);

    await pasteLink(page, l2);

    await expect.poll(() => currentHash(page), { timeout: 1_000 }).toBe("");
    expect((await l2Previewed).status()).toBe(200);
    expect(previews).toEqual([l2]);
    expect(await storedToken(page)).toBe(l2);
    await expect(heading(page)).toHaveText(catalogText(FORM_TITLE));
    await expect(newPasswordField(page)).toHaveValue("");
    await expect(heading(page)).toBeFocused();

    await page.goBack();

    expect(page.url()).not.toContain("#t=");
    expect(page.url()).not.toContain(l1);
    expect(page.url()).not.toContain(l2);
  });

  test("TP-5.33 (b): on L2's form with a typed password, location.hash = #main → the value kept, no request, focus not moved to the h1, #main kept", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Reset Hash Main" });
    const [l1, l2] = await twoLinks(request, user.email);
    await openForm(page, l1);
    const l2Previewed = previewOf(page, l2);
    await pasteLink(page, l2);
    expect((await l2Previewed).status()).toBe(200);
    await expect(heading(page)).toBeFocused();
    await newPasswordField(page).fill(NEW_PASSWORD);
    const previews = recordPreviews(page);

    // Waits for the page's hashchange and two frames, so any handler has run.
    await page.evaluate(async () => {
      const fired = new Promise((resolve) => {
        addEventListener("hashchange", resolve, { once: true });
      });
      location.hash = "#main";
      await fired;
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
    });

    await expect(heading(page)).toHaveText(catalogText(FORM_TITLE));
    await expect(newPasswordField(page)).toHaveValue(NEW_PASSWORD);
    await expect(heading(page)).not.toBeFocused();
    expect(await currentHash(page)).toBe("#main");
    expect(await storedToken(page)).toBe(l2);
    expect(previews).toEqual([]);
  });

  test("TP-5.33 (c): on a form, location.hash = #t=bmp_short → the 'Reset your password' panel (reset.invalid), no request, the entry absent, the fragment stripped, focus on its h1", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Reset Hash Short" });
    const l1 = await requestLink(request, user.email);
    await openForm(page, l1);
    await newPasswordField(page).fill(NEW_PASSWORD);
    expect(await storedToken(page)).toBe(l1);
    const previews = recordPreviews(page);

    await page.evaluate(() => {
      location.hash = "#t=bmp_short";
    });

    await expect(heading(page)).toHaveText(catalogText(INVALID_TITLE));
    await expect(
      page.locator("main").getByText(looseText("This link has expired. Request a new one.")),
    ).toBeVisible();
    await expect(heading(page)).toBeFocused();
    expect(await storedToken(page)).toBeNull();
    expect(await currentHash(page)).toBe("");
    expect(page.url()).not.toContain("bmp_short");
    expect(previews).toEqual([]);
  });

  test("TP-5.33 (d): L1 opened afresh, then location.hash = #t=<L2>, then a new password saved → the confirm body has L2's token; the home, signed in", async ({
    page,
    request,
  }) => {
    const user = await createUser(request, { name: "Reset Hash Save" });
    const [l1, l2] = await twoLinks(request, user.email);
    await openForm(page, l1);
    const l2Previewed = previewOf(page, l2);
    await pasteLink(page, l2);
    expect((await l2Previewed).status()).toBe(200);
    await newPasswordField(page).fill(NEW_PASSWORD);
    const confirmed = page.waitForResponse(isPost(CONFIRM));

    await saveButton(page).click();

    const response = await confirmed;
    expect(response.status()).toBe(200);
    expect(tokenOf(response.request())).toBe(l2);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(heading(page)).toHaveText(looseText(`Welcome, ${user.name}.`));
  });
});

// ---- TP-5.34 ----

test.describe("TP-5.34: a later reset link while work is in flight (F-158, A-122 N-1, as A-64)", () => {
  test("TP-5.34 (a): L1's preview delayed 2 s and answered RESET_LINK_INVALID, #t=<L2> at once → L2's form stays after L1's answer lands; L2 still stored; exactly one focus move to the h1", async ({
    page,
    request,
  }) => {
    const b = await createUser(request, { name: "Reset Stale Preview" });
    const [l1, l2] = await twoLinks(request, b.email);
    await page.route(`**${PREVIEW}`, async (route) => {
      if (tokenOf(route.request()) !== l1) {
        await route.continue();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      // The page may have aborted it meanwhile; ignoring that is fine too.
      await route
        .fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({
            defined: true,
            code: "RESET_LINK_INVALID",
            status: 400,
            message: "Reset link invalid",
          }),
        })
        .catch(() => undefined);
    });
    await recordH1Focus(page);
    const l1Sent = page.waitForRequest(
      (r) => new URL(r.url()).pathname === PREVIEW && tokenOf(r) === l1,
    );
    const l2Previewed = previewOf(page, l2);

    await page.goto(`/reset-password#t=${l1}`);
    const l1Request = await l1Sent;
    const l1Ended = ended(page, l1Request);
    await pasteLink(page, l2);
    expect((await l2Previewed).status()).toBe(200);
    // L1's request fully ended, then a moment for the page to handle it.
    await l1Ended;
    await settle(page);

    await expect(heading(page)).toHaveText(catalogText(FORM_TITLE));
    await expect(newPasswordField(page)).toBeVisible();
    expect(await storedToken(page)).toBe(l2);
    const focused = await h1Focus(page);
    expect(focused).toHaveLength(1);
    expect(focused[0]).toMatch(catalogText(FORM_TITLE));
  });

  test("TP-5.34 (b): #t=<L2> during L1's save (confirm delayed 2 s) → stripped at once, no preview, L1 still stored until the save answers; then the home, signed in, the entry gone; the confirm body had L1's token", async ({
    page,
    request,
  }) => {
    const b = await createUser(request, { name: "Reset Save In Flight" });
    const [l1, l2] = await twoLinks(request, b.email);
    await page.route(`**${CONFIRM}`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await route.continue();
    });
    await openForm(page, l1);
    await newPasswordField(page).fill(NEW_PASSWORD);
    const confirmSent = page.waitForRequest(
      (r) => r.method() === "POST" && new URL(r.url()).pathname === CONFIRM,
    );
    await saveButton(page).click();
    const confirm = await confirmSent;
    const previews = recordPreviews(page);

    await pasteLink(page, l2);

    // Within the save's 2 s: stripped, L1 still the stored link.
    await expect.poll(() => currentHash(page), { timeout: 1_000 }).toBe("");
    expect(await storedToken(page)).toBe(l1);
    expect(confirm.failure()).toBeNull();

    expect((await confirm.response())?.status()).toBe(200);
    expect(tokenOf(confirm)).toBe(l1);
    await expect(page).toHaveURL((u) => u.pathname === "/");
    await expect(heading(page)).toHaveText(looseText(`Welcome, ${b.name}.`));
    expect(await storedToken(page)).toBeNull();
    expect(previews).toEqual([]);
  });

  test("TP-5.34 (c): signed in as A on B's L1, #t=<L2> → the signed-in notice stays, no preview, L2 stored, focus on the h1; Sign out and continue → one preview, with L2's token, and the form", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Reset Hash Signed In" });
    const b = await createUser(request, { name: "Reset Hash Other" });
    await signInThroughUi(page, a.email);
    const [l1, l2] = await twoLinks(request, b.email);
    await recordH1Focus(page);
    const previews = recordPreviews(page);
    await page.goto(`/reset-password#t=${l1}`);
    await expect(signedInNotice(page, a.email)).toBeVisible();
    await clearH1Focus(page);

    await pasteLink(page, l2);

    await expect.poll(() => currentHash(page), { timeout: 1_000 }).toBe("");
    await expect.poll(() => storedToken(page)).toBe(l2);
    await expect.poll(() => h1Focus(page)).toHaveLength(1);
    await expect(heading(page)).toBeFocused();
    await expect(signedInNotice(page, a.email)).toBeVisible();
    await expect(signOutButton(page)).toBeVisible();
    await expect(newPasswordField(page)).toHaveCount(0);
    expect(previews).toEqual([]);

    const previewed = page.waitForResponse(isPost(PREVIEW));
    await signOutButton(page).click();

    expect((await previewed).status()).toBe(200);
    await expect(heading(page)).toHaveText(catalogText(FORM_TITLE));
    await expect(newPasswordField(page)).toBeVisible();
    expect(previews).toEqual([l2]);
  });

  test("TP-5.34 (d): signed in as A, Sign out and continue with auth.signOut delayed 2 s, #t=<L2> at once → every preview carries L2's token; the page ends on L2's form, signed out", async ({
    page,
    request,
  }) => {
    const a = await createUser(request, { name: "Reset Sign Out Delay" });
    const b = await createUser(request, { name: "Reset Sign Out Target" });
    await signInThroughUi(page, a.email);
    const [l1, l2] = await twoLinks(request, b.email);
    await page.route("**/api/v1/auth/sign-out", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await route.continue();
    });
    const previews = recordPreviews(page);
    await page.goto(`/reset-password#t=${l1}`);
    await expect(signedInNotice(page, a.email)).toBeVisible();
    const signOutSent = page.waitForRequest(isSignOut);
    await signOutButton(page).click();
    const signOut = await signOutSent;

    await pasteLink(page, l2);

    expect((await signOut.response())?.status()).toBe(200);
    await expect(heading(page)).toHaveText(catalogText(FORM_TITLE));
    await expect(newPasswordField(page)).toBeVisible();
    await settle(page);
    expect(previews.length).toBeGreaterThan(0);
    expect(previews.every((t) => t === l2)).toBe(true);
    expect(await storedToken(page)).toBe(l2);

    // Signed out: the guarded home sends the visitor to sign-in.
    await page.goto("/");
    await expect(page).toHaveURL((u) => u.pathname === "/sign-in");
  });
});

function isSignOut(r: Request): boolean {
  return r.method() === "POST" && new URL(r.url()).pathname === "/api/v1/auth/sign-out";
}
