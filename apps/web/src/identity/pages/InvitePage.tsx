// F-159 (S-1): the invitation page, password path. States: checking, join, setup, problem.
import { Temporal } from "@budmon/shared";
import { Link, useNavigate } from "@tanstack/solid-router";
import {
  createEffect,
  createSignal,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError, type AppError } from "../../api/errors.js";
import { messages } from "../../i18n/messages.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button, buttonClasses } from "../../ui/Button.js";
import { Icon } from "../../ui/icons/Icon.js";
import { ComboboxField, type ComboboxOption } from "../../ui/ComboboxField.js";
import { PasswordField } from "../../ui/PasswordField.js";
import { Skeleton } from "../../ui/Skeleton.js";
import { SignedOutColumn } from "../../ui/SignedOutColumn.js";
import { TextField } from "../../ui/TextField.js";
import { setDocumentTitle } from "../../ui/a11y.js";
import { FormErrorSummary } from "../../ui/forms.js";
import { showToast } from "../../ui/Toaster.js";
import {
  defaultCurrencyFor,
  defaultTimeZone,
  deviceTimeZone,
  timeZoneOptions,
} from "../defaults.js";
import { GoogleButton, useGoogleMethod } from "../components/GoogleButton.js";
import { identityErrorMessage } from "../errorMessages.js";
import { noticeView } from "../googleNoticeView.js";
import { takeGoogleNotice, type GoogleNotice } from "../googleReturn.js";
import { googleSignUp, setGoogleSignUp, type GoogleSignUp } from "../googleSignUp.js";
import { identityMessages as m } from "../messages.js";
import { SLOT, splitAtSlot } from "../slotText.js";
import { readFragmentToken } from "../session/fragment.js";
import { useSession } from "../session/SessionProvider.js";

const STORE_KEY = "budmon.invite";
const KEEP_MS = 30 * 60 * 1000;
const TOKEN_PATTERN = /^bmi_[A-Za-z0-9_-]{43}$/;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 128;
const MAX_NAME = 80;

interface Preview {
  email: string;
  inviterName: string | null;
  expiresAt: string;
  origin: "direct" | "account_share" | "bootstrap";
}

interface Options {
  currencies: readonly string[];
  locales: readonly string[];
}

/** The inviter and origin the server sent with the error (A-58); absent when it sent none. */
interface Whose {
  inviter?: string | null;
  origin?: string;
}

type Problem =
  | ({ kind: "expired"; at: string } & Whose)
  | ({ kind: "revoked" } & Whose)
  | ({ kind: "used"; recent: boolean } & Whose)
  | { kind: "invalid" }
  | { kind: "incomplete" }
  | { kind: "failed"; error: AppError };

type View =
  | { name: "checking" }
  | { name: "signedInAsOther" }
  | { name: "join" }
  | { name: "setup" }
  | { name: "problem"; problem: Problem };

/** The token kept for reloads, for 30 minutes. */
function loadStoredToken(): string | null {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (raw === null) return null;
    const { t, at } = JSON.parse(raw) as { t?: unknown; at?: unknown };
    if (typeof t === "string" && typeof at === "number" && Date.now() - at < KEEP_MS) return t;
    sessionStorage.removeItem(STORE_KEY);
  } catch {
    // Unreadable storage: the link in the address bar is all there is.
  }
  return null;
}

function storeToken(token: string): void {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ t: token, at: Date.now() }));
  } catch {
    // Blocked storage: a reload loses the token.
  }
}

function clearStoredToken(): void {
  try {
    sessionStorage.removeItem(STORE_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Code points, so an emoji counts once (the server counts the same way). */
const length = (s: string): number => Array.from(s).length;

function problemOf(e: unknown): Problem {
  return problemOfError(toAppError(e));
}

/** The problem screen for an already-classified error. */
function problemOfError(error: AppError): Problem {
  if (error.kind !== "defined") return { kind: "failed", error };
  const data = (error.data ?? {}) as {
    expiredAt?: unknown;
    recent?: unknown;
    inviterName?: unknown;
    origin?: unknown;
  };
  const whose: Whose = {
    ...("inviterName" in data
      ? { inviter: typeof data.inviterName === "string" ? data.inviterName : null }
      : {}),
    ...(typeof data.origin === "string" ? { origin: data.origin } : {}),
  };
  switch (error.key) {
    case "INVITATION_EXPIRED":
      return {
        kind: "expired",
        at: typeof data.expiredAt === "string" ? data.expiredAt : "",
        ...whose,
      };
    case "INVITATION_REVOKED":
      return { kind: "revoked", ...whose };
    case "INVITATION_USED":
      return { kind: "used", recent: data.recent === true, ...whose };
    case "INVITATION_INVALID":
      return { kind: "invalid" };
    default:
      return { kind: "failed", error };
  }
}

/** A translated sentence with the email in an LTR `<bdi>` between its two parts. */
function EmailSentence(props: { parts: [string, string]; email: string }): JSX.Element {
  return (
    <>
      {props.parts[0]}
      <bdi dir="ltr">{props.email}</bdi>
      {props.parts[1]}
    </>
  );
}

export function InvitePage(): JSX.Element {
  const { t, locale } = useI18n();
  const api = useApi();
  const session = useSession();
  const navigate = useNavigate();
  // Loads the methods up front, so going back to join from set-up sends no request.
  useGoogleMethod();

  const [view, setView] = createSignal<View>({ name: "checking" });
  const [preview, setPreview] = createSignal<Preview | null>(null);
  const [options, setOptions] = createSignal<Options>({ currencies: [], locales: [] });
  let token = null as string | null;
  // Join's error area (F-159, S-6): a summary entry and the cancelled status line.
  const [joinSummary, setJoinSummary] = createSignal<{ text: string }[]>([]);
  const [joinCancelled, setJoinCancelled] = createSignal(false);
  // Set-up's values live here so they survive leaving and reopening set-up (A-126).
  const [name, setName] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [currency, setCurrency] = createSignal<string | null>(null);
  const [zone, setZone] = createSignal<string | null>(null);
  const [language, setLanguage] = createSignal<string | null>(null);
  const zones = timeZoneOptions(Temporal.Now.instant());
  const form: SetupValues = {
    name,
    setName,
    password,
    setPassword,
    currency,
    setCurrency,
    zone,
    setZone,
    language,
    setLanguage,
    zones,
  };
  // A Google outcome from F-161, applied once when the preview settles.
  let pendingNotice: GoogleNotice | null = takeGoogleNotice();

  const title = (): string => {
    const v = view();
    if (v.name === "checking") return t(m.inviteChecking);
    if (v.name === "setup") return t(m.setupTitle);
    if (v.name === "problem") return t(m.inviteProblemTitle);
    return t(m.inviteTitle);
  };
  createEffect(() => {
    setDocumentTitle(title(), t);
  });

  /** A problem screen; a spent or bad token is forgotten, a failed load keeps it for Try again. */
  const showProblem = (problem: Problem): void => {
    if (problem.kind !== "failed") clearStoredToken();
    setGoogleSignUp(null);
    setView({ name: "problem", problem });
  };

  /** Shows text or the cancelled line in join's error area. */
  const showInJoin = (notice: GoogleNotice): void => {
    if (
      notice.kind === "error" &&
      notice.error.kind === "defined" &&
      notice.error.key === "GOOGLE_ACCOUNT_IN_USE"
    ) {
      setJoinCancelled(false);
      setJoinSummary([{ text: t(m.inviteGoogleAccountInUse) }]);
      return;
    }
    const view = noticeView(notice, "text");
    setJoinCancelled(view.kind === "status");
    setJoinSummary(view.kind === "summary" ? [{ text: t(view.descriptor, view.values) }] : []);
  };

  /** Applies the held notice: an invitation error becomes the problem, anything else shows in join. */
  const applyNotice = (settled: "join" | "other"): boolean => {
    const notice = pendingNotice;
    pendingNotice = null;
    if (notice === null) return false;
    if (
      notice.kind === "error" &&
      notice.error.kind === "defined" &&
      notice.error.key.startsWith("INVITATION_")
    ) {
      showProblem(problemOfError(notice.error));
      return true;
    }
    if (settled === "join") showInJoin(notice);
    return false;
  };

  // Each run of the mount steps takes a number; answers for an older run are ignored.
  let sequence = 0;
  let accepting = false;

  /** A signed-in visitor has nothing to do here unless the link previews. */
  const goHome = async (): Promise<void> => {
    clearStoredToken();
    await navigate({ to: "/", replace: true });
  };

  const check = async (): Promise<void> => {
    const mine = sequence;
    const signedIn = session.status() === "signed_in";
    setView({ name: "checking" });
    if (token === null) {
      showProblem({ kind: "incomplete" });
      return;
    }
    try {
      const result = await api.invitations.preview({ token });
      if (mine !== sequence) return;
      setPreview(result);
      if (signedIn) {
        pendingNotice = null;
        setView({ name: "signedInAsOther" });
        return;
      }
      if (applyNotice("join")) return;
      // Back from Google with a ticket: set-up without a password.
      if (googleSignUp() !== null) {
        await openSetup();
        return;
      }
      setView({ name: "join" });
    } catch (e) {
      if (mine !== sequence) return;
      const problem = problemOf(e);
      if (signedIn && problem.kind !== "failed") {
        await goHome();
        return;
      }
      if (applyNotice("other")) return;
      showProblem(problem);
    }
  };

  /** Reads the link, then previews it. A signed-in visitor sees a preview only for a usable link. */
  const begin = async (): Promise<void> => {
    sequence += 1;
    const mine = sequence;
    setName("");
    setPassword("");
    setCurrency(null);
    setZone(null);
    setLanguage(null);
    const fromFragment = readFragmentToken("t");
    const state = await session.ready();
    if (mine !== sequence) return;
    token = null;
    if (fromFragment === null) {
      token = loadStoredToken();
    } else if (TOKEN_PATTERN.test(fromFragment)) {
      storeToken(fromFragment);
      token = fromFragment;
    }
    if (state === "signed_in" && (token === null || !TOKEN_PATTERN.test(token))) {
      await goHome();
      return;
    }
    // A malformed or empty fragment token is "incomplete": nothing is sent or stored.
    await check();
  };

  /** Ends the visitor's session without leaving the page, then previews the link again. */
  const signOutAndContinue = async (): Promise<void> => {
    try {
      await session.signOut({ navigate: false });
    } catch (e) {
      const { descriptor, values } = identityErrorMessage(toAppError(e), "read");
      showToast({ tone: "error", message: t(descriptor, values) });
      return;
    }
    setGoogleSignUp(null);
    sequence += 1;
    await check();
  };

  onMount(() => {
    void begin();
    // A link pasted into this tab changes only the fragment.
    const onHashChange = (): void => {
      // Only a fragment with a `t` counts; any other leaves the page alone.
      if (!new URLSearchParams(location.hash.slice(1)).has("t")) return;
      // During an accept the link is only stripped.
      if (accepting) {
        readFragmentToken("t");
        return;
      }
      setGoogleSignUp(null);
      void begin();
    };
    window.addEventListener("hashchange", onHashChange);
    onCleanup(() => {
      window.removeEventListener("hashchange", onHashChange);
    });
  });

  // Each step moves focus to its heading, so a screen reader hears where it is.
  createEffect(
    on(
      () => view().name,
      () => {
        setTimeout(() => document.querySelector<HTMLElement>("main h1")?.focus(), 0);
      },
    ),
  );

  const openSetup = async (): Promise<void> => {
    const mine = sequence;
    if (options().currencies.length === 0) {
      try {
        const result = await api.auth.signUpOptions();
        if (mine !== sequence) return;
        setOptions({
          currencies: result.currencies.map((c) => c.code),
          locales: result.locales,
        });
      } catch (e) {
        if (mine !== sequence) return;
        showProblem({ kind: "failed", error: toAppError(e) });
        return;
      }
    }
    // Defaults fill only what's still unset; the Google name only a blank name.
    if (currency() === null) {
      setCurrency(defaultCurrencyFor(navigator.language, options().currencies));
    }
    if (zone() === null) setZone(defaultTimeZone(deviceTimeZone(), zones));
    if (language() === null) setLanguage(options().locales.includes(locale()) ? locale() : "en");
    if (name().trim() === "") setName(googleSignUp()?.suggestedName ?? "");
    setView({ name: "setup" });
  };

  // Blank counts as absent.
  const inviterName = (): string => preview()?.inviterName?.trim() ?? "";
  const date = (iso: string): string => {
    try {
      return new Intl.DateTimeFormat(locale(), { dateStyle: "long" }).format(
        new Date(Temporal.Instant.from(iso).epochMilliseconds),
      );
    } catch {
      return iso;
    }
  };

  return (
    <SignedOutColumn>
      <Switch>
        <Match when={view().name === "checking"}>
          <div aria-busy="true">
            <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
              {t(m.inviteChecking)}
            </h1>
            <div class="mt-4">
              <Skeleton rows={3} />
            </div>
          </div>
        </Match>
        <Match when={view().name === "signedInAsOther"}>
          <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
            {t(m.inviteTitle)}
          </h1>
          <p class="mt-3 text-fg [overflow-wrap:anywhere]">
            <EmailSentence
              parts={splitAtSlot(t(m.inviteSignedInAsOther, { email: SLOT }))}
              email={session.me()?.email ?? ""}
            />
          </p>
          <div class="mt-6" data-button-row>
            <Button variant="primary" fullWidth onClick={() => void signOutAndContinue()}>
              {t(m.inviteSignOutContinue)}
            </Button>
          </div>
        </Match>
        <Match when={view().name === "join"}>
          <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
            {t(m.inviteTitle)}
          </h1>
          <Show when={preview()}>
            {(p) => (
              <>
                <p class="mt-3 text-fg [overflow-wrap:anywhere]">
                  <EmailSentence
                    parts={splitAtSlot(
                      p().origin === "bootstrap"
                        ? t(m.inviteFromOwner, { email: SLOT })
                        : inviterName() === ""
                          ? t(m.inviteForEmail, { email: SLOT })
                          : t(m.inviteFrom, { inviter: inviterName(), email: SLOT }),
                    )}
                    email={p().email}
                  />
                </p>
                <p class="mt-2 text-fg-muted">
                  {t(m.inviteExpires, { date: date(p().expiresAt) })}
                </p>
              </>
            )}
          </Show>
          <div class="mt-6 flex flex-col gap-4">
            <FormErrorSummary messages={joinSummary()} />
            <Show when={joinCancelled()}>
              <p role="status" class="text-fg">
                {t(m.googleCancelled)}
              </p>
            </Show>
            <GoogleButton
              intent="sign_up"
              invitationToken={token ?? ""}
              returnTo="/invite"
              onError={(error) => {
                if (error.kind === "defined" && error.key.startsWith("INVITATION_")) {
                  showProblem(problemOfError(error));
                  return;
                }
                showInJoin({ kind: "error", error });
              }}
            />
            <Button variant="secondary" fullWidth onClick={() => void openSetup()}>
              {t(m.inviteUsePassword)}
            </Button>
          </div>
          <p class="mt-4 text-center">
            <Link to="/sign-in">{t(m.inviteHaveAccount)}</Link>
          </p>
        </Match>
        <Match when={view().name === "setup"}>
          <SetupForm
            ticket={googleSignUp()}
            form={form}
            onBackToJoin={(text) => {
              setGoogleSignUp(null);
              setJoinCancelled(false);
              setJoinSummary(text === undefined ? [] : [{ text }]);
              setView({ name: "join" });
            }}
            preview={preview()}
            options={options()}
            token={token ?? ""}
            onProblem={showProblem}
            onAccepting={(value) => {
              accepting = value;
            }}
            onDone={async () => {
              clearStoredToken();
              await session.markSignedIn();
              await navigate({ to: "/" });
              setGoogleSignUp(null);
            }}
            inviterName={inviterName()}
          />
        </Match>
        <Match when={view().name === "problem"}>
          <ProblemView
            view={view() as Extract<View, { name: "problem" }>}
            inviter={inviterName()}
            date={date}
            onRetry={() => void check()}
          />
        </Match>
      </Switch>
    </SignedOutColumn>
  );
}

function ProblemView(props: {
  view: Extract<View, { name: "problem" }>;
  inviter: string;
  date: (iso: string) => string;
  onRetry: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const problem = () => props.view.problem;
  const text = (): string => {
    const p = problem();
    switch (p.kind) {
      case "expired":
        return t(m.inviteProblemExpired, { date: props.date(p.at) });
      case "revoked":
        return t(m.inviteProblemRevoked);
      case "used":
        return p.recent ? t(m.inviteProblemReady) : t(m.inviteProblemUsed);
      case "invalid":
        return t(m.inviteProblemInvalid);
      case "incomplete":
        return t(m.inviteProblemIncomplete);
      case "failed": {
        const { descriptor, values } = identityErrorMessage(p.error, "read");
        return t(descriptor, values);
      }
    }
  };
  // The inviter from the error; the preview's name when the error had none.
  const inviter = (): string => {
    const p = problem();
    const fromError = "inviter" in p ? p.inviter : undefined;
    return (fromError === undefined ? props.inviter : (fromError ?? "")).trim();
  };
  const canAsk = () => {
    const p = problem();
    if ("origin" in p && p.origin === "bootstrap") return false;
    return p.kind === "expired" || p.kind === "revoked" || (p.kind === "used" && !p.recent);
  };
  return (
    <>
      <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
        {t(m.inviteProblemTitle)}
      </h1>
      <p class="mt-3 text-fg">{text()}</p>
      <Show when={canAsk()}>
        <p class="mt-2 text-fg-muted">
          {inviter() === ""
            ? t(m.inviteProblemAskAnyone)
            : t(m.inviteProblemAskInviter, { inviter: inviter() })}
        </p>
      </Show>
      <div class="mt-6">
        <Show
          when={problem().kind === "failed"}
          fallback={
            <Link to="/sign-in" class={buttonClasses({ variant: "primary" })}>
              {t(m.signinSubmit)}
            </Link>
          }
        >
          <Button variant="primary" onClick={props.onRetry}>
            {t(messages.errorFallbackRetry)}
          </Button>
        </Show>
      </div>
    </>
  );
}

interface SetupValues {
  name: () => string;
  setName: (v: string) => void;
  password: () => string;
  setPassword: (v: string) => void;
  currency: () => string | null;
  setCurrency: (v: string | null) => void;
  zone: () => string | null;
  setZone: (v: string | null) => void;
  language: () => string | null;
  setLanguage: (v: string | null) => void;
  zones: readonly { id: string; label: string }[];
}

function SetupForm(props: {
  ticket: GoogleSignUp | null;
  form: SetupValues;
  /** Back to join with `text` (or nothing) in its error area; the Google ticket is gone. */
  onBackToJoin: (text?: string) => void;
  preview: Preview | null;
  options: Options;
  token: string;
  inviterName: string;
  onProblem: (p: Problem) => void;
  onAccepting: (accepting: boolean) => void;
  onDone: () => Promise<void>;
}): JSX.Element {
  const { t, locale } = useI18n();
  const api = useApi();

  const { name, setName, password, setPassword, currency, setCurrency, zone, setZone } = props.form;
  const { language, setLanguage, zones } = props.form;
  const names = new Intl.DisplayNames([locale()], { type: "currency" });
  const currencyOptions = (): ComboboxOption[] =>
    props.options.currencies.map((code) => ({
      value: code,
      label: `${code} – ${names.of(code) ?? code}`,
    }));
  const zoneOptions: ComboboxOption[] = zones.map((z) => ({ value: z.id, label: z.label }));
  const languageNames = new Intl.DisplayNames([locale()], { type: "language" });
  const languageOptions = (): ComboboxOption[] =>
    props.options.locales.map((l) => ({ value: l, label: languageNames.of(l) ?? l }));

  const device = deviceTimeZone();
  const [errors, setErrors] = createSignal<Record<string, string | undefined>>({});
  const [summary, setSummary] = createSignal<{ fieldId?: string; text: string }[]>([]);
  const [busy, setBusy] = createSignal(false);

  const setError = (field: string, message: string | undefined): void => {
    setErrors((e) => ({ ...e, [field]: message }));
  };

  const nameProblem = (): string | undefined => {
    const trimmed = name().trim();
    const n = length(trimmed);
    if (n === 0) return t(m.profileNameRequired);
    if (/\p{Cc}/u.test(trimmed)) return t(m.profileNameInvalidCharacters);
    return n > MAX_NAME ? t(m.profileNameTooLong) : undefined;
  };
  const passwordProblem = (): string | undefined => {
    const n = length(password());
    if (n < MIN_PASSWORD) return t(m.passwordTooShort);
    return n > MAX_PASSWORD ? t(m.passwordTooLong) : undefined;
  };
  const currencyProblem = (): string | undefined =>
    currency() === null ? t(m.profileCurrencyRequired) : undefined;
  const zoneProblem = (): string | undefined =>
    zone() === null ? t(m.profileTimeZoneRequired) : undefined;

  const FIELD_IDS = {
    name: "setup-name",
    password: "setup-password",
    currency: "setup-currency",
    timeZone: "setup-timezone",
  } as const;

  const validate = (): boolean => {
    const found = {
      name: nameProblem(),
      password: props.ticket === null ? passwordProblem() : undefined,
      currency: currencyProblem(),
      timeZone: zoneProblem(),
    };
    setErrors(found);
    const first = (Object.keys(found) as (keyof typeof found)[]).find(
      (k) => found[k] !== undefined,
    );
    if (first !== undefined) document.getElementById(FIELD_IDS[first])?.focus();
    return first === undefined;
  };

  const passwordMessage = (reason: string): string | undefined => {
    switch (reason) {
      case "too_short":
        return t(m.passwordTooShort);
      case "too_long":
        return t(m.passwordTooLong);
      case "common":
        return t(m.passwordCommon);
      case "contains_email":
        return t(m.passwordContainsEmail);
      default:
        return undefined;
    }
  };

  /** The Google email, when it differs from the invited one. */
  const googleLine = (): string | undefined => {
    const google = props.ticket?.googleEmail;
    if (google === undefined) return undefined;
    const invited = props.preview?.email ?? "";
    return google.trim().toLowerCase() === invited.trim().toLowerCase() ? undefined : google;
  };

  const submit = async (e: SubmitEvent): Promise<void> => {
    e.preventDefault();
    setSummary([]);
    if (busy() || !validate()) return;
    setBusy(true);
    props.onAccepting(true);
    try {
      await api.invitations.accept({
        token: props.token,
        displayName: name().trim(),
        locale: language() ?? "en",
        timeZone: zone() ?? device,
        baseCurrency: currency() ?? "USD",
        method:
          props.ticket === null
            ? { kind: "password", password: password() }
            : { kind: "google", ticket: props.ticket.ticket },
        tokenDelivery: "cookie",
      });
      await props.onDone();
    } catch (err) {
      handleFailure(err);
    } finally {
      props.onAccepting(false);
      setBusy(false);
    }
  };

  const handleFailure = (err: unknown): void => {
    const error = toAppError(err);
    if (error.kind === "defined") {
      if (error.key === "PASSWORD_TOO_WEAK") {
        const reason = (error.data as { reason?: unknown } | undefined)?.reason;
        const message = typeof reason === "string" ? passwordMessage(reason) : undefined;
        if (message !== undefined) {
          setError("password", message);
          document.getElementById(FIELD_IDS.password)?.focus();
          return;
        }
      }
      if (error.key === "VALIDATION_FAILED") {
        const issues = (
          error.data as { issues?: { code?: string; path: (string | number)[] }[] } | undefined
        )?.issues;
        const nameMessage = (code: string | undefined): string => {
          if (code === "too_big") return t(m.profileNameTooLong);
          if (code === "too_small") return t(m.profileNameRequired);
          if (code === "invalid_format") return t(m.profileNameInvalidCharacters);
          return t(messages.validationInvalid);
        };
        const fieldFor: Record<string, [string, (code: string | undefined) => string | undefined]> =
          {
            displayName: ["name", nameMessage],
            baseCurrency: ["currency", () => t(m.profileCurrencyRequired)],
            timeZone: ["timeZone", () => t(m.profileTimeZoneRequired)],
          };
        let focused = false;
        for (const issue of issues ?? []) {
          const mapped = fieldFor[String(issue.path[0])];
          if (mapped === undefined) continue;
          setError(mapped[0], mapped[1](issue.code));
          if (!focused) {
            document.getElementById(FIELD_IDS[mapped[0] as keyof typeof FIELD_IDS])?.focus();
            focused = true;
          }
        }
        if (focused) return;
      }
      if (error.key === "SIGNUP_TICKET_INVALID") {
        props.onBackToJoin(t(m.setupTicketExpired));
        return;
      }
      if (error.key === "GOOGLE_ACCOUNT_IN_USE") {
        props.onBackToJoin(t(m.inviteGoogleAccountInUse));
        return;
      }
      if (error.key === "GOOGLE_ACCOUNT_NOT_ALLOWED") {
        const { descriptor, values } = identityErrorMessage(error, "create");
        props.onBackToJoin(t(descriptor, values));
        return;
      }
      if (error.key === "USER_CAP_REACHED") {
        setSummary([
          {
            text:
              props.inviterName === ""
                ? t(m.inviteFullNoInviter)
                : t(m.inviteFull, { inviter: props.inviterName }),
          },
        ]);
        return;
      }
      if (
        error.key === "INVITATION_INVALID" ||
        error.key === "INVITATION_EXPIRED" ||
        error.key === "INVITATION_REVOKED" ||
        error.key === "INVITATION_USED"
      ) {
        props.onProblem(problemOf(err));
        return;
      }
    }
    const { descriptor, values } = identityErrorMessage(error, "create");
    setSummary([{ text: t(descriptor, values) }]);
  };

  return (
    <form class="flex flex-col gap-4" noValidate onSubmit={(e) => void submit(e)}>
      <h1 tabindex="-1" class="text-2xl font-semibold text-fg">
        {t(m.setupTitle)}
      </h1>
      <Show when={props.preview}>
        {(p) => (
          <p class="text-fg-muted [overflow-wrap:anywhere]">
            <bdi dir="ltr">{p().email}</bdi>
          </p>
        )}
      </Show>
      <Show when={googleLine()}>
        {(email) => (
          <p class="text-fg-muted [overflow-wrap:anywhere]">
            <EmailSentence
              parts={splitAtSlot(t(m.setupGoogleAs, { email: SLOT }))}
              email={email()}
            />
          </p>
        )}
      </Show>
      <FormErrorSummary messages={summary()} />
      <TextField
        id={FIELD_IDS.name}
        label={t(m.setupName)}
        value={name()}
        autocomplete="name"
        onInput={(v) => {
          setName(v);
          if (errors().name !== undefined) setError("name", nameProblem());
        }}
        onBlur={() => {
          if (name() !== "") setError("name", nameProblem());
        }}
        error={errors().name}
      />
      <Show when={props.ticket === null}>
        <PasswordField
          id={FIELD_IDS.password}
          label={t(m.setupPassword)}
          hint={t(m.setupPasswordHint)}
          autocomplete="new-password"
          value={password()}
          onInput={(v) => {
            setPassword(v);
            if (errors().password !== undefined) setError("password", passwordProblem());
          }}
          onBlur={() => {
            if (password() !== "") setError("password", passwordProblem());
          }}
          error={errors().password}
        />
      </Show>
      <ComboboxField
        id={FIELD_IDS.currency}
        label={t(m.setupCurrency)}
        hint={t(m.setupCurrencyHint)}
        options={currencyOptions()}
        value={currency()}
        onChange={(v) => {
          setCurrency(v);
          setError("currency", undefined);
        }}
        error={errors().currency}
      />
      <ComboboxField
        id={FIELD_IDS.timeZone}
        label={t(m.setupTimeZone)}
        options={zoneOptions}
        value={zone()}
        onChange={(v) => {
          setZone(v);
          setError("timeZone", undefined);
        }}
        error={errors().timeZone}
      />
      <ComboboxField
        id="setup-language"
        label={t(m.setupLanguage)}
        options={languageOptions()}
        value={language()}
        onChange={setLanguage}
      />
      <p class="text-sm text-fg-muted">
        <a href="/privacy" target="_blank" rel="noopener">
          {t(m.setupPrivacy)}
          <Icon name="external" class="ms-1 inline size-4 align-text-bottom" />
          <span class="sr-only"> {t(m.setupPrivacyNewTab)}</span>
        </a>
      </p>
      <div data-button-row>
        <Button variant="primary" type="submit" fullWidth busy={busy()}>
          {t(m.setupSubmit)}
        </Button>
      </div>
      <div>
        <Button
          variant="tertiary"
          type="button"
          onClick={() => {
            if (busy()) return;
            props.onBackToJoin();
          }}
        >
          {t(m.setupBack)}
        </Button>
      </div>
    </form>
  );
}
