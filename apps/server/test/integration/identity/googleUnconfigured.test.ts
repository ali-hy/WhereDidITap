// Google sign-in when it isn't configured (identity LLD §4.7 F-81, F-84, F-88): without
// GOOGLE_SIGNIN_* at all, and with Google but no Android client IDs. TP-6.2's "Google null",
// TP-6.3's "Google not configured" and TP-6.10's "no Android IDs configured" cases, TP-6.49 (b)
// and (d), plus extra cases ending in "x".
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { passwordFactory, sessionFactory, userFactory } from "../../factories/identity.js";
import { buildIdentityApi, T0, type IdentityApi } from "../../support/identity.js";
import {
  buildGoogleApi,
  googleCallback,
  googleComplete,
  googleNonce,
  googleStart,
  GOOGLE_UNAVAILABLE,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { errorOf } from "../../support/identityHttp.js";

const NOW = Temporal.Instant.from(T0);

describe("Google not configured (no GOOGLE_SIGNIN_* variables)", () => {
  let api: IdentityApi;

  beforeAll(async () => {
    api = await buildIdentityApi();
  }, 60_000);

  afterAll(async () => {
    await api.close();
  });

  it("TP-6.2: auth.googleStart → 503 GOOGLE_UNAVAILABLE", async () => {
    const res = await googleStart(api, { intent: "sign_in", returnTo: "/" });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });

  it("TP-6.3: the callback → 303 to /sign-in?error=unavailable (relative), Cache-Control no-store, no cookies, empty body; no report, no request_failed line (A-127)", async () => {
    const reportsBefore = api.obs.reporter.events.length;
    const linesBefore = api.obs.capture.records().length;

    const res = await googleCallback(api, { code: "c", state: `bmg_${"A".repeat(43)}` });

    expect(api.obs.reporter.events.slice(reportsBefore)).toEqual([]);
    expect(
      api.obs.capture
        .records()
        .slice(linesBefore)
        .filter((r) => r["event"] === "request_failed"),
    ).toEqual([]);

    expect(res.status).toBe(303);
    expect(res.headers["location"]).toBe("/sign-in?error=unavailable");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.body).toBe("");
  });

  it("TP-6.49 (b): me.googleComplete with a well-formed hand-off → 503 GOOGLE_UNAVAILABLE", async () => {
    const h = api.testDb.database.handle;
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      delivery: "cookie",
      clientKind: "web",
    });

    const res = await googleComplete(api, `bmh_${"A".repeat(43)}`, {
      binding: "B".repeat(43),
      session,
      path: "me",
    });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });

  it("TP-6.10x: auth.googleNonce → 503 GOOGLE_UNAVAILABLE", async () => {
    const res = await googleNonce(api, "sign_in");

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });

  it("TP-6.2x: me.googleStart(link) for a confirmed user → 503 GOOGLE_UNAVAILABLE", async () => {
    const h = api.testDb.database.handle;
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, {
      userId: user.id,
      now: NOW,
      delivery: "cookie",
      clientKind: "web",
    });

    const res = await googleStart(api, { intent: "link", returnTo: "/" }, { session });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });
});

describe("Google configured without Android client IDs", () => {
  let g: GoogleApi;

  beforeAll(async () => {
    g = await buildGoogleApi({ android: false });
  }, 60_000);

  afterAll(async () => {
    await g.close();
  });

  it("TP-6.10: auth.googleNonce → 503 GOOGLE_UNAVAILABLE", async () => {
    const res = await googleNonce(g, "sign_in");

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });

  it("TP-6.10x: me.googleNonce(confirm) → 503 GOOGLE_UNAVAILABLE", async () => {
    const h = g.testDb.database.handle;
    const user = await userFactory(h);
    const session = await sessionFactory(h, { userId: user.id, now: NOW });

    const res = await googleNonce(g, "confirm", { session });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });

  it("TP-6.49 (d): me.googleNonce(link) → 503 GOOGLE_UNAVAILABLE", async () => {
    const h = g.testDb.database.handle;
    const user = await userFactory(h);
    await passwordFactory(h, user.id);
    const session = await sessionFactory(h, { userId: user.id, now: NOW });

    const res = await googleNonce(g, "link", { session });

    expect(res.status).toBe(503);
    expect(errorOf(res)).toEqual(GOOGLE_UNAVAILABLE);
  });

  it("TP-6.10x: the web flow still starts (auth.googleStart → 200)", async () => {
    const res = await googleStart(g, { intent: "sign_in", returnTo: "/" });

    expect(res.status, res.body).toBe(200);
  });
});
