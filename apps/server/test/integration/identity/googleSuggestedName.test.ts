// Google sign-up's suggested name (identity LLD §4.7 F-86 sign_up step 4 with F-89, A-130) through
// the web flow (F-83) and the Android flow (F-85) over HTTP, against §10.1's fake Google. TP-6.51.
import { Temporal } from "@budmon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DbHandle } from "../../../src/platform/db/types.js";
import { invitationFactory } from "../../factories/identity.js";
import { T0 } from "../../support/identity.js";
import {
  buildGoogleApi,
  challengeRows,
  runAndroidFlow,
  runWebFlow,
  sha256Bytes,
  type GoogleApi,
} from "../../support/identityGoogle.js";
import { call, nextIp } from "../../support/identityHttp.js";
import { resetBetweenTests } from "../../support/testDatabase.js";

let g: GoogleApi;
let h: DbHandle;
const NOW = Temporal.Instant.from(T0);
const LONG_NAME = "Z".repeat(100);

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

/** A fresh pending invitation with a known token. */
async function invitation(): Promise<{ token: string; email: string }> {
  const email = `named-${nextIp().replaceAll(".", "-")}@example.com`;
  const { token } = await invitationFactory(h, { email, now: NOW, withToken: true });
  if (token === null) throw new Error("no token");
  return { token, email };
}

interface SignUpAnswer {
  status: string;
  signUpTicket: string;
  suggestedName: string | null;
}

/** The web sign-up flow for a fresh invitation with the ID token's `name` set; the 200 answer. */
async function webSignUp(
  name: string | null,
): Promise<{ inv: { token: string; email: string }; body: SignUpAnswer }> {
  const inv = await invitation();
  const { complete } = await runWebFlow(g, {
    intent: "sign_up",
    invitationToken: inv.token,
    returnTo: "/invite",
    claims: { sub: `s-${nextIp()}`, email: inv.email, name },
  });
  expect(complete.status, complete.body).toBe(200);
  return { inv, body: complete.json() as SignUpAnswer };
}

describe("TP-6.51: F-86 sign_up returns F-89's suggestion (A-130)", () => {
  it('TP-6.51 (a): web flow, name "Z" × 100 → suggestedName "Z" × 80; the ticket keeps the raw name; accepting with that name → 200 and display_name = "Z" × 80', async () => {
    const { inv, body } = await webSignUp(LONG_NAME);

    expect(body.status).toBe("sign_up");
    expect(body.suggestedName).toBe("Z".repeat(80));
    const ticketRow = (await challengeRows(h, "google_signup")).find((r) =>
      (r["token_hash"] as Buffer).equals(sha256Bytes(body.signUpTicket)),
    );
    expect(ticketRow?.["data"]).toMatchObject({ claims: { name: LONG_NAME } });

    const res = await call(g.app, "POST", "/invitations/accept", {
      token: inv.token,
      displayName: body.suggestedName,
      locale: "en",
      timeZone: "Africa/Cairo",
      baseCurrency: "USD",
      method: { kind: "google", ticket: body.signUpTicket },
      tokenDelivery: "body",
    });

    expect(res.status, res.body).toBe(200);
    const user = (
      await h.executeSql("SELECT display_name FROM users WHERE email = $1", [inv.email])
    ).rows[0];
    expect(user?.["display_name"]).toBe("Z".repeat(80));
  });

  it('TP-6.51 (b): web flow, name "   " → suggestedName null', async () => {
    const { body } = await webSignUp("   ");

    expect(body).toMatchObject({ status: "sign_up", suggestedName: null });
  });

  it("TP-6.51 (c): web flow, no name claim → suggestedName null", async () => {
    const { body } = await webSignUp(null);

    expect(body).toMatchObject({ status: "sign_up", suggestedName: null });
  });

  it('TP-6.51 (d): web flow, name "  Mona  " → suggestedName "Mona"', async () => {
    const { body } = await webSignUp("  Mona  ");

    expect(body).toMatchObject({ status: "sign_up", suggestedName: "Mona" });
  });

  it('TP-6.51 (e): Android flow (sign_up nonce), name "Z" × 100 → suggestedName "Z" × 80', async () => {
    const inv = await invitation();

    const { res } = await runAndroidFlow(g, {
      intent: "sign_up",
      invitationToken: inv.token,
      claims: { sub: "s-droid-long", email: inv.email, name: LONG_NAME },
    });

    expect(res.status, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "sign_up", suggestedName: "Z".repeat(80) });
  });
});
