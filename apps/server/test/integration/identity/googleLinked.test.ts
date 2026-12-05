// `googleLinked` on the signed_in result (identity LLD A-123 (9); F-51, F-52, F-86): present and
// true only when that sign-in committed a pending automatic link (D-7 rule 2), absent otherwise.
// Over HTTP against §10.1's fake Google. TP-6.37 (server half; the contract half is in
// packages/contract/test/identityContract.test.ts).
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import {
  FACTORY_PASSWORD,
  googleIdentityFactory,
  passwordFactory,
  resetFactory,
  userFactory,
} from "../../factories/identity.js";
import { cookieHeader, cookieJar, T0 } from "../../support/identity.js";
import {
  buildGoogleApi,
  CHALLENGE_COOKIE,
  googleIdentityOf,
  runAndroidFlow,
  runWebFlow,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { call } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";
import { codeAt } from "../../support/totp.js";
import { SECRET_BYTES, twoStepUser } from "../../support/twoStep.js";

let g: GoogleApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);

beforeAll(async () => {
  g = await buildGoogleApi();
  await g.container.boss.start();
  h = g.testDb.database.handle;
}, 60_000);

afterAll(async () => {
  await g.close();
});

beforeEach(async () => {
  await resetBetweenTests(g.testDb);
  g.fake.reset();
  g.clock.set(T0);
});

/** A password user with no Google identity and no two-step. */
async function unlinkedUser() {
  const user = await userFactory(h);
  await passwordFactory(h, user.id);
  return user;
}

const body = (res: { json: () => unknown }) => res.json() as Record<string, unknown>;

const verifyCookie = (challenge: string, code: string) =>
  call(
    g.app,
    "POST",
    "/auth/two-step/verify",
    { code, tokenDelivery: "cookie" },
    { client: "web/1", headers: { cookie: cookieHeader({ [CHALLENGE_COOKIE]: challenge }) } },
  );

describe("TP-6.37: googleLinked on the signed_in result (A-123)", () => {
  it("TP-6.37: U's first Google sign-in with verified e on auth.googleComplete → signed_in with googleLinked: true; the identity committed", async () => {
    const user = await unlinkedUser();

    const { complete } = await runWebFlow(g, {
      intent: "sign_in",
      claims: { sub: "s-web-auto", email: user.email },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(complete.json()).toEqual({
      status: "signed_in",
      tokens: null,
      recoveryCodesLeft: null,
      returnTo: "/",
      googleLinked: true,
    });
    expect(await googleIdentityOf(h, user.id)).toMatchObject({ google_sub: "s-web-auto" });
  });

  it("TP-6.37: another such user's first Google sign-in on auth.googleAndroid → signed_in with googleLinked: true", async () => {
    const user = await unlinkedUser();

    const { res } = await runAndroidFlow(g, {
      intent: "sign_in",
      claims: { sub: "s-droid-auto", email: user.email },
    });

    expect(res.status, res.body).toBe(200);
    expect(body(res)).toMatchObject({ status: "signed_in", googleLinked: true, returnTo: "/" });
    expect(await googleIdentityOf(h, user.id)).toMatchObject({ google_sub: "s-droid-auto" });
  });

  it("TP-6.37: U2 (two-step on): the Google sign-in → two_step_required without googleLinked; verifyTwoStep with the right code → signed_in with googleLinked: true", async () => {
    const { user } = await twoStepUser(g, { now: NOW });

    const { complete } = await runWebFlow(g, {
      intent: "sign_in",
      claims: { sub: "s-2fa-auto", email: user.email },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(body(complete)["status"]).toBe("two_step_required");
    expect("googleLinked" in body(complete)).toBe(false);
    const challenge = cookieJar(complete)[CHALLENGE_COOKIE] ?? "";

    const verified = await verifyCookie(challenge, codeAt(SECRET_BYTES, NOW));

    expect(verified.status, verified.body).toBe(200);
    expect(body(verified)).toMatchObject({ status: "signed_in", googleLinked: true });
    expect(await googleIdentityOf(h, user.id)).toMatchObject({ google_sub: "s-2fa-auto" });
  });

  it("TP-6.37: L (already linked)'s Google sign-in → signed_in with no googleLinked key", async () => {
    const user = await userFactory(h);
    const { sub } = await googleIdentityFactory(h, {
      userId: user.id,
      email: user.email,
      now: NOW,
    });

    const { complete } = await runWebFlow(g, {
      intent: "sign_in",
      claims: { sub, email: user.email },
    });

    expect(complete.status, complete.body).toBe(200);
    expect(body(complete)["status"]).toBe("signed_in");
    expect("googleLinked" in body(complete)).toBe(false);
  });

  it("TP-6.37: a password sign-in → signed_in with no googleLinked key", async () => {
    const user = await unlinkedUser();

    const res = await call(g.app, "POST", "/auth/sign-in", {
      email: user.email,
      password: FACTORY_PASSWORD,
      tokenDelivery: "body",
    });

    expect(res.status, res.body).toBe(200);
    expect(body(res)["status"]).toBe("signed_in");
    expect("googleLinked" in body(res)).toBe(false);
  });

  it("TP-6.37: verifyTwoStep after a password sign-in → signed_in with no googleLinked key", async () => {
    const { user } = await twoStepUser(g, { now: NOW });
    const first = await call(g.app, "POST", "/auth/sign-in", {
      email: user.email,
      password: FACTORY_PASSWORD,
      tokenDelivery: "body",
    });
    expect(first.status, first.body).toBe(200);
    const { challengeToken } = first.json() as { challengeToken: string };

    const res = await call(g.app, "POST", "/auth/two-step/verify", {
      challengeToken,
      code: codeAt(SECRET_BYTES, NOW),
      tokenDelivery: "body",
    });

    expect(res.status, res.body).toBe(200);
    expect(body(res)["status"]).toBe("signed_in");
    expect("googleLinked" in body(res)).toBe(false);
  });

  it("TP-6.37: resetPassword → signed_in with no googleLinked key", async () => {
    const user = await unlinkedUser();
    const { token } = await resetFactory(h, { userId: user.id, now: NOW, withToken: true });

    const res = await call(g.app, "POST", "/auth/password-reset/confirm", {
      token,
      newPassword: "a brand new passphrase 7",
      tokenDelivery: "body",
    });

    expect(res.status, res.body).toBe(200);
    expect(body(res)["status"]).toBe("signed_in");
    expect("googleLinked" in body(res)).toBe(false);
  });
});
