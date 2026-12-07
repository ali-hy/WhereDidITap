// F-36: the `me.*` procedures. S-1 has `me.get`; S-3 adds step-up and session management.
import { toInstantWire } from "@budmon/shared";
import { ForbiddenError } from "../platform/errors/platformErrors.js";
import { authedProcedure } from "../platform/http/procedures.js";
import { clearCookie } from "./cookies.js";
import { deliverGoogleOutcome } from "./deliver.js";
import {
  completeGoogleAndroid,
  completeGoogleWebFlow,
  disconnectGoogle,
  issueGoogleNonce,
  startGoogleWebFlow,
} from "./googleService.js";
import { addPassword, changePassword } from "./passwordService.js";
import { getMe, updateProfile } from "./profileService.js";
import { reqInfoFrom } from "./requestInfo.js";
import { listSessions, revokeOtherSessions, revokeOwnSession } from "./sessionService.js";
import { confirmIdentity } from "./stepUpService.js";
import {
  acknowledgeRecoveryCodes,
  regenerateRecoveryCodes,
  twoStepDisable,
  twoStepEnable,
  twoStepReplaceConfirm,
  twoStepReplaceStart,
  twoStepSetup,
} from "./twoStepService.js";

export const meRouter = {
  get: authedProcedure.me.get.handler(async ({ context }) => {
    const me = await getMe(context.container.identity.deps, context.principal);
    return {
      ...me,
      deletionScheduledFor:
        me.deletionScheduledFor === null ? null : toInstantWire(me.deletionScheduledFor),
      passwordUpdatedAt: me.passwordUpdatedAt === null ? null : toInstantWire(me.passwordUpdatedAt),
      confirmedUntil: me.confirmedUntil === null ? null : toInstantWire(me.confirmedUntil),
    };
  }),
  updateProfile: authedProcedure.me.updateProfile.handler(async ({ input, context }) => {
    const me = await updateProfile(context.container.identity.deps, context.principal, input);
    return {
      ...me,
      deletionScheduledFor:
        me.deletionScheduledFor === null ? null : toInstantWire(me.deletionScheduledFor),
      passwordUpdatedAt: me.passwordUpdatedAt === null ? null : toInstantWire(me.passwordUpdatedAt),
      confirmedUntil: me.confirmedUntil === null ? null : toInstantWire(me.confirmedUntil),
    };
  }),
  confirm: authedProcedure.me.confirm.handler(async ({ input, context }) => {
    const result = await confirmIdentity(
      context.container.identity.deps,
      context.principal,
      {
        password: input.password ?? null,
        code: input.code ?? null,
        recoveryCode: input.recoveryCode ?? null,
      },
      reqInfoFrom(context),
    );
    return { confirmedUntil: toInstantWire(result.confirmedUntil) };
  }),
  googleStart: authedProcedure.me.googleStart.handler(async ({ input, context }) => {
    const { authorizationUrl, bindingCookie } = await startGoogleWebFlow(
      context.container.identity.deps,
      { intent: input.intent, invitationToken: null, returnTo: input.returnTo },
      reqInfoFrom(context),
      context.principal,
    );
    context.resHeaders.append("set-cookie", bindingCookie);
    return { authorizationUrl };
  }),
  googleComplete: authedProcedure.me.googleComplete.handler(async ({ input, context }) => {
    const req = reqInfoFrom(context, input);
    try {
      if (context.clientKind !== "web") throw new ForbiddenError();
      const outcome = await completeGoogleWebFlow(
        context.container.identity.deps,
        {
          handoff: input.handoff,
          delivery: "cookie",
          presentedDeviceToken: req.presentedDeviceToken,
        },
        req,
        context.principal,
      );
      return deliverGoogleOutcome(context, outcome);
    } finally {
      context.resHeaders.append("set-cookie", clearCookie("binding", context.headers["host"]));
    }
  }),
  googleNonce: authedProcedure.me.googleNonce.handler(async ({ input, context }) => {
    const { nonce, expiresAt } = await issueGoogleNonce(
      context.container.identity.deps,
      { intent: input.intent },
      reqInfoFrom(context),
      context.principal,
    );
    return { nonce, expiresAt: toInstantWire(expiresAt) };
  }),
  googleAndroid: authedProcedure.me.googleAndroid.handler(async ({ input, context }) => {
    const req = reqInfoFrom(context);
    const outcome = await completeGoogleAndroid(
      context.container.identity.deps,
      {
        idToken: input.idToken,
        invitationToken: null,
        delivery: "bearer",
        presentedDeviceToken: req.presentedDeviceToken,
      },
      req,
      context.principal,
    );
    return deliverGoogleOutcome(context, outcome);
  }),
  disconnectGoogle: authedProcedure.me.disconnectGoogle.handler(async ({ context }) => {
    await disconnectGoogle(context.container.identity.deps, context.principal);
    return { ok: true as const };
  }),
  twoStepSetup: authedProcedure.me.twoStepSetup.handler(async ({ context }) => {
    const r = await twoStepSetup(context.container.identity.deps, context.principal);
    return { ...r, expiresAt: toInstantWire(r.expiresAt) };
  }),
  twoStepEnable: authedProcedure.me.twoStepEnable.handler(({ input, context }) =>
    twoStepEnable(
      context.container.identity.deps,
      context.principal,
      { code: input.code },
      reqInfoFrom(context),
    ),
  ),
  acknowledgeRecoveryCodes: authedProcedure.me.acknowledgeRecoveryCodes.handler(
    async ({ context }) => {
      await acknowledgeRecoveryCodes(context.container.identity.deps, context.principal);
      return { ok: true as const };
    },
  ),
  twoStepDisable: authedProcedure.me.twoStepDisable.handler(async ({ input, context }) => {
    await twoStepDisable(
      context.container.identity.deps,
      context.principal,
      { code: input.code ?? null, recoveryCode: input.recoveryCode ?? null },
      reqInfoFrom(context),
    );
    return { ok: true as const };
  }),
  regenerateRecoveryCodes: authedProcedure.me.regenerateRecoveryCodes.handler(({ context }) =>
    regenerateRecoveryCodes(
      context.container.identity.deps,
      context.principal,
      reqInfoFrom(context),
    ),
  ),
  twoStepReplaceStart: authedProcedure.me.twoStepReplaceStart.handler(async ({ context }) => {
    const r = await twoStepReplaceStart(context.container.identity.deps, context.principal);
    return { ...r, expiresAt: toInstantWire(r.expiresAt) };
  }),
  twoStepReplaceConfirm: authedProcedure.me.twoStepReplaceConfirm.handler(
    async ({ input, context }) => {
      await twoStepReplaceConfirm(
        context.container.identity.deps,
        context.principal,
        { code: input.code },
        reqInfoFrom(context),
      );
      return { ok: true as const };
    },
  ),
  listSessions: authedProcedure.me.listSessions.handler(async ({ context }) => {
    const items = await listSessions(context.container.identity.deps, context.principal);
    return {
      items: items.map((i) => ({
        ...i,
        createdAt: toInstantWire(i.createdAt),
        lastUsedAt: toInstantWire(i.lastUsedAt),
      })),
    };
  }),
  revokeSession: authedProcedure.me.revokeSession.handler(async ({ input, context }) => {
    await revokeOwnSession(context.container.identity.deps, context.principal, input.sessionId);
    return { ok: true as const };
  }),
  revokeOtherSessions: authedProcedure.me.revokeOtherSessions.handler(async ({ context }) =>
    revokeOtherSessions(context.container.identity.deps, context.principal),
  ),
  changePassword: authedProcedure.me.changePassword.handler(({ input, context }) =>
    changePassword(
      context.container.identity.deps,
      context.principal,
      { newPassword: input.newPassword, signOutOthers: input.signOutOthers },
      reqInfoFrom(context),
    ),
  ),
  addPassword: authedProcedure.me.addPassword.handler(async ({ input, context }) => {
    await addPassword(
      context.container.identity.deps,
      context.principal,
      { newPassword: input.newPassword },
      reqInfoFrom(context),
    );
    return { ok: true as const };
  }),
};
