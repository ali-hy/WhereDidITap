// F-163 (S-7): Profile and preferences: name, base currency, time zone, language and appearance.
import { Temporal } from "@budmon/shared";
import * as AlertDialog from "@kobalte/core/alert-dialog";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, Match, Switch, type JSX } from "solid-js";
import { useApi } from "../../api/ApiProvider.js";
import { toAppError } from "../../api/errors.js";
import { messages } from "../../i18n/messages.js";
import { useI18n } from "../../i18n/useI18n.js";
import { Button } from "../../ui/Button.js";
import { ComboboxField, type ComboboxOption } from "../../ui/ComboboxField.js";
import { RadioGroupField } from "../../ui/RadioGroupField.js";
import { Skeleton } from "../../ui/Skeleton.js";
import { TextField } from "../../ui/TextField.js";
import { showToast } from "../../ui/Toaster.js";
import { setDocumentTitle } from "../../ui/a11y.js";
import type { ThemeSetting } from "../../ui/theme.js";
import { FormErrorSummary } from "../../ui/forms.js";
import { timeZoneOptions } from "../defaults.js";
import { identityErrorMessage } from "../errorMessages.js";
import { identityMessages as m } from "../messages.js";
import { useSession } from "../session/SessionProvider.js";
import type { Me } from "../session/sessionStore.js";

const MAX_NAME = 80;
const OVERLAY = "fixed inset-0 bg-fg/40";
const CONTENT =
  "w-full max-w-[26.25rem] rounded-card border border-line bg-surface-raised p-6 shadow-overlay";
const IDS = {
  name: "profile-name",
  currency: "profile-currency",
  timeZone: "profile-timezone",
  language: "profile-language",
  theme: "profile-theme",
} as const;

type Field = "name" | "currency" | "timeZone";
type Patch = Partial<{
  displayName: string;
  locale: string;
  timeZone: string;
  baseCurrency: string;
  theme: ThemeSetting;
}>;

const length = (s: string): number => Array.from(s).length;
// Control characters, as the server's \p{Cc}.
const HIDDEN = /\p{Cc}/u;

export function ProfilePage(): JSX.Element {
  const { t, locale } = useI18n();
  const api = useApi();
  const session = useSession();
  let heading: HTMLElement | undefined;
  createEffect(() => {
    setDocumentTitle(t(m.settingsProfile), t);
  });

  const options = createQuery(() => ({
    queryKey: ["auth", "signUpOptions"],
    queryFn: () => api.auth.signUpOptions(),
    retry: false,
    staleTime: 0,
  }));

  return (
    <>
      <h1
        tabindex="-1"
        class="text-2xl font-semibold text-fg"
        ref={(el) => {
          heading = el;
        }}
      >
        {t(m.settingsProfile)}
      </h1>
      <Switch>
        <Match when={options.data !== undefined && session.me() !== null}>
          <ProfileForm
            me={session.me() as Me}
            currencies={options.data?.currencies.map((c) => c.code) ?? []}
            locales={options.data?.locales ?? []}
            locale={locale}
            focusHeading={() => heading?.focus()}
          />
        </Match>
        <Match when={options.isError}>
          <div class="mt-4 flex flex-col items-start gap-3">
            <FormErrorSummary
              messages={[
                {
                  text: (() => {
                    const { descriptor, values } = identityErrorMessage(
                      toAppError(options.error),
                      "read",
                    );
                    return t(descriptor, values);
                  })(),
                },
              ]}
            />
            <Button
              variant="primary"
              busy={options.isFetching}
              onClick={() => void options.refetch()}
            >
              {t(messages.errorFallbackRetry)}
            </Button>
          </div>
        </Match>
        <Match when={true}>
          <div class="mt-4">
            <Skeleton rows={4} shape="row" />
          </div>
        </Match>
      </Switch>
    </>
  );
}

function ProfileForm(props: {
  me: Me;
  currencies: readonly string[];
  locales: readonly string[];
  locale: () => string;
  focusHeading: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const api = useApi();
  const queryClient = useQueryClient();
  const session = useSession();

  // What the form compares with: the last saved account.
  const [base, setBase] = createSignal<Me>(props.me);
  const [name, setName] = createSignal(props.me.displayName);
  const [currency, setCurrency] = createSignal<string | null>(props.me.baseCurrency);
  const [zone, setZone] = createSignal<string | null>(props.me.timeZone);
  const [language, setLanguage] = createSignal<string | null>(props.me.locale);
  const [theme, setTheme] = createSignal<ThemeSetting>(props.me.theme);
  const [errors, setErrors] = createSignal<Partial<Record<Field, string | undefined>>>({});
  const [summary, setSummary] = createSignal<{ fieldId?: string; text: string }[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [confirming, setConfirming] = createSignal(false);
  let saveButton: HTMLElement | undefined;

  const fillFrom = (me: Me): void => {
    setBase(me);
    setName(me.displayName);
    setCurrency(me.baseCurrency);
    setZone(me.timeZone);
    setLanguage(me.locale);
    setTheme(me.theme);
  };

  const zones = timeZoneOptions(Temporal.Now.instant());
  const zoneOptions = (): ComboboxOption[] => {
    const list = zones.map((z) => ({ value: z.id, label: z.label }));
    const own = base().timeZone;
    return list.some((o) => o.value === own) ? list : [...list, { value: own, label: own }];
  };
  const currencyNames = createMemo(
    () => new Intl.DisplayNames([props.locale()], { type: "currency" }),
  );
  const currencyOptions = (): ComboboxOption[] => {
    const codes = props.currencies.includes(base().baseCurrency)
      ? props.currencies
      : [...props.currencies, base().baseCurrency];
    return codes.map((code) => ({
      value: code,
      label: `${code} – ${currencyNames().of(code) ?? code}`,
    }));
  };
  const languageOptions = (): ComboboxOption[] => {
    const names = new Intl.DisplayNames([props.locale()], { type: "language" });
    const codes = props.locales.includes(base().locale)
      ? props.locales
      : [...props.locales, base().locale];
    return codes.map((code) => ({ value: code, label: names.of(code) ?? code }));
  };
  const themeOptions = (): { value: string; label: string }[] => [
    { value: "system", label: t(m.profileThemeSystem) },
    { value: "light", label: t(m.profileThemeLight) },
    { value: "dark", label: t(m.profileThemeDark) },
  ];

  /** The changed fields only (the name trimmed). */
  const patch = (): Patch => {
    const out: Patch = {};
    const current = base();
    const trimmed = name().trim();
    if (trimmed !== current.displayName) out.displayName = trimmed;
    const lang = language();
    if (lang !== null && lang !== current.locale) out.locale = lang;
    const z = zone();
    if (z !== null && z !== current.timeZone) out.timeZone = z;
    const c = currency();
    if (c !== null && c !== current.baseCurrency) out.baseCurrency = c;
    if (theme() !== current.theme) out.theme = theme();
    return out;
  };
  const hasChanges = (): boolean => Object.keys(patch()).length > 0;
  const zoneHint = (): string | undefined => {
    const z = zone();
    return z !== null && z !== base().timeZone ? t(m.profileTimeZoneHint, { zone: z }) : undefined;
  };

  const setError = (field: Field, message: string | undefined): void => {
    setErrors((e) => ({ ...e, [field]: message }));
  };

  const nameProblem = (): string | undefined => {
    const trimmed = name().trim();
    if (trimmed === "") return t(m.profileNameRequired);
    if (HIDDEN.test(trimmed)) return t(m.profileNameInvalidCharacters);
    return length(trimmed) > MAX_NAME ? t(m.profileNameTooLong) : undefined;
  };

  const send = async (body: Patch): Promise<void> => {
    setBusy(true);
    let me: Me;
    try {
      me = await api.me.updateProfile(body);
    } catch (err) {
      fail(err);
      setBusy(false);
      return;
    }
    // Focus on Save changes, <body> or nowhere is lost once Save goes disabled.
    const active = document.activeElement;
    const focusLost = active === null || active === document.body || active === saveButton;
    const refreshAll = body.baseCurrency !== undefined || body.timeZone !== undefined;
    fillFrom(me);
    setErrors({});
    setSummary([]);
    session.replaceMe(me);
    showToast({ tone: "success", message: t(m.profileSaved) });
    setBusy(false);
    if (focusLost) props.focusHeading();
    if (refreshAll) void queryClient.invalidateQueries();
    else void queryClient.invalidateQueries({ queryKey: ["me"] });
  };

  const fail = (err: unknown): void => {
    const error = toAppError(err);
    if (error.kind === "defined" && error.key === "VALIDATION_FAILED") {
      const issues =
        (error.data as { issues?: { code?: string; path: (string | number)[] }[] } | undefined)
          ?.issues ?? [];
      const nameMessage = (code: string | undefined): string => {
        if (code === "too_big") return t(m.profileNameTooLong);
        if (code === "too_small") return t(m.profileNameRequired);
        if (code === "invalid_format") return t(m.profileNameInvalidCharacters);
        return t(messages.validationInvalid);
      };
      const fieldFor: Record<string, [Field, (code: string | undefined) => string]> = {
        displayName: ["name", nameMessage],
        baseCurrency: ["currency", () => t(m.profileCurrencyRequired)],
        timeZone: ["timeZone", () => t(m.profileTimeZoneRequired)],
      };
      let first: Field | undefined;
      for (const issue of issues) {
        const mapped = fieldFor[String(issue.path[0])];
        if (mapped === undefined) continue;
        setError(mapped[0], mapped[1](issue.code));
        first ??= mapped[0];
      }
      const unmapped = issues.some((issue) => fieldFor[String(issue.path[0])] === undefined);
      if (first !== undefined && !unmapped) {
        document.getElementById(IDS[first])?.focus();
        return;
      }
      if (first !== undefined) {
        const { descriptor, values } = identityErrorMessage(error, "mutation");
        setSummary([{ text: t(descriptor, values) }]);
        return;
      }
    }
    const { descriptor, values } = identityErrorMessage(error, "mutation");
    setSummary([{ text: t(descriptor, values) }]);
  };

  const save = (e: SubmitEvent): void => {
    e.preventDefault();
    if (busy()) return;
    setSummary([]);
    const found: Partial<Record<Field, string | undefined>> = {
      name: nameProblem(),
      currency: currency() === null ? t(m.profileCurrencyRequired) : undefined,
      timeZone: zone() === null ? t(m.profileTimeZoneRequired) : undefined,
    };
    setErrors(found);
    const first = (["name", "currency", "timeZone"] as const).find((k) => found[k] !== undefined);
    if (first !== undefined) {
      document.getElementById(IDS[first])?.focus();
      return;
    }
    const body = patch();
    if (Object.keys(body).length === 0) return;
    if (body.baseCurrency !== undefined) {
      setConfirming(true);
      return;
    }
    void send(body);
  };

  const confirm = (): void => {
    setConfirming(false);
    void send(patch());
  };

  return (
    <form class="mt-4 flex flex-col gap-4" noValidate onSubmit={save}>
      <FormErrorSummary messages={summary()} />
      <TextField
        id={IDS.name}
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
      <div>
        <p class="text-sm font-medium text-fg">{t(m.signinEmail)}</p>
        <p class="text-fg [overflow-wrap:anywhere]">
          <bdi dir="ltr">{props.me.email}</bdi>
        </p>
        <p class="mt-1 text-sm text-fg-muted">{t(m.profileEmailNote)}</p>
      </div>
      <ComboboxField
        id={IDS.currency}
        label={t(m.setupCurrency)}
        options={currencyOptions()}
        value={currency()}
        onChange={(v) => {
          setCurrency(v);
          setError("currency", undefined);
        }}
        error={errors().currency}
      />
      <ComboboxField
        id={IDS.timeZone}
        label={t(m.setupTimeZone)}
        hint={zoneHint()}
        options={zoneOptions()}
        value={zone()}
        onChange={(v) => {
          setZone(v);
          setError("timeZone", undefined);
        }}
        error={errors().timeZone}
      />
      <ComboboxField
        id={IDS.language}
        label={t(m.setupLanguage)}
        options={languageOptions()}
        value={language()}
        onChange={(v) => {
          if (v !== null) setLanguage(v);
        }}
      />
      <RadioGroupField
        id={IDS.theme}
        label={t(m.profileThemeLabel)}
        hint={t(m.profileThemeHint)}
        options={themeOptions()}
        value={theme()}
        onChange={(v) => setTheme(v as ThemeSetting)}
      />
      <div data-button-row>
        <Button
          variant="primary"
          type="submit"
          fullWidth
          busy={busy()}
          disabled={!hasChanges()}
          ref={(el) => {
            saveButton = el;
          }}
        >
          {t(m.profileSave)}
        </Button>
      </div>

      <AlertDialog.Root open={confirming()} onOpenChange={setConfirming} modal>
        <AlertDialog.Portal>
          <AlertDialog.Overlay class={OVERLAY} />
          <div class="fixed inset-0 z-10 flex items-center justify-center p-4">
            <AlertDialog.Content
              class={CONTENT}
              onCloseAutoFocus={(e: Event) => {
                e.preventDefault();
                saveButton?.focus();
              }}
            >
              <div class="flex flex-col gap-4">
                <AlertDialog.Title class="text-2xl font-semibold text-fg">
                  {t(m.setupCurrency)}
                </AlertDialog.Title>
                <AlertDialog.Description class="text-fg">
                  {t(m.profileCurrencyConfirm, { code: currency() ?? "" })}
                </AlertDialog.Description>
                <div class="flex gap-2" data-button-row>
                  <Button variant="primary" onClick={confirm}>
                    {t(m.profileCurrencyChange)}
                  </Button>
                  <Button variant="secondary" onClick={() => setConfirming(false)}>
                    {t(m.confirmCancel)}
                  </Button>
                </div>
              </div>
            </AlertDialog.Content>
          </div>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </form>
  );
}
