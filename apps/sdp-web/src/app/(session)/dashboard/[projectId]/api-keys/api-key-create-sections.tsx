"use client";

import { type Action, grantsCoverAction } from "@sdp/types/actions";
import type { ApiKeyWalletScope } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { cn } from "@sdp/ui/cn";
import { DateTimePicker } from "@sdp/ui/date-picker";
import { HeightReveal } from "@sdp/ui/height-reveal";
import { InfoHint } from "@sdp/ui/info-hint";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Select, SelectItem } from "@sdp/ui/select";
import { ChevronDownIcon } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useId, useState } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import {
  API_KEY_ACCESS_PRESETS,
  API_KEY_NAME_MAX_LENGTH,
  type ApiKeyAccessPreset,
  type ApiKeyAccessRole,
  type ApiKeyExpiryChoice,
  type ApiKeyExpiryResolution,
  accessPresetGrants,
  accessRoleOf,
  apiKeyNameIssue,
} from "./api-key-authoring";
import { ApiKeyAllowedIpsField, ApiKeyWalletPicker } from "./api-key-fields";
import { ApiKeyGrantGrid } from "./api-key-grant-picker";

type Translate = ReturnType<typeof useTranslations>;

const SECTION_LABEL_CLASS = "flex items-center gap-1.5 text-body font-medium text-primary";

function SectionLegend({ label, hint }: { label: string; hint: string }) {
  return (
    <legend className="mb-3">
      <span className={SECTION_LABEL_CLASS}>
        {label}
        <InfoHint text={hint} className="-my-px" />
      </span>
    </legend>
  );
}

export function ApiKeyNameSection({
  value,
  onChange,
}: {
  value: string;
  onChange: (name: string) => void;
}) {
  const t = useTranslations();
  const subtitleId = useId();
  const tooLong = apiKeyNameIssue(value) === "tooLong";
  return (
    <div>
      <Label htmlFor="api-key-name" className={SECTION_LABEL_CLASS}>
        {t("DashboardCustody.nameLabel")}
      </Label>
      <Input
        id="api-key-name"
        size="xl"
        className="mt-3"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={t("DashboardCustody.apiKeyNamePlaceholder")}
        aria-invalid={tooLong}
        aria-describedby={subtitleId}
        autoComplete="off"
        autoFocus
      />
      <p id={subtitleId} role="alert" className="mt-2 min-h-5 text-sm text-error">
        {tooLong ? t("DashboardCustody.apiKeyNameTooLong", { max: API_KEY_NAME_MAX_LENGTH }) : null}
      </p>
    </div>
  );
}

function accessPresetCopy(preset: ApiKeyAccessPreset, t: Translate) {
  switch (preset) {
    case "read_only":
      return {
        title: t("DashboardCustody.apiKeyRoleReadOnly"),
        note: t("DashboardCustody.apiKeyRoleReadOnlyNote"),
      };
    case "developer":
      return {
        title: t("DashboardCustody.apiKeyRoleDeveloper"),
        note: t("DashboardCustody.apiKeyRoleDeveloperNote"),
      };
    case "admin":
      return {
        title: t("DashboardCustody.apiKeyRoleAdmin"),
        note: t("DashboardCustody.apiKeyRoleAdminNote"),
      };
    default: {
      const unknownPreset: never = preset;
      throw new Error(`Unknown API key access preset: ${String(unknownPreset)}`);
    }
  }
}

function permissionCountLabel(count: number, t: Translate): string {
  return count === 1
    ? t("DashboardCustody.apiKeyRoleCustomCountOne")
    : t("DashboardCustody.apiKeyRoleCustomCount", { count });
}

function parseAccessRole(value: string | null): ApiKeyAccessRole {
  if (value === "custom") return "custom";
  const preset = API_KEY_ACCESS_PRESETS.find((candidate) => candidate === value);
  if (preset === undefined) throw new Error(`Unknown API key access role: ${String(value)}`);
  return preset;
}

export function ApiKeyAccessSection({
  offered,
  grants,
  onChange,
}: {
  offered: readonly Action[];
  grants: readonly Action[];
  onChange: (grants: Action[]) => void;
}) {
  const t = useTranslations();
  const [gridOpen, setGridOpen] = useState(false);
  const gridId = useId();
  const noteId = useId();
  const role = accessRoleOf(grants, offered);
  const permissionCount = offered.filter((action) => grantsCoverAction(grants, action)).length;
  return (
    <fieldset>
      <SectionLegend
        label={t("DashboardCustody.apiKeyAccessLabel")}
        hint={t("DashboardCustody.apiKeyAccessHint")}
      />
      <Select
        id="api-key-access-role"
        ariaLabel={t("DashboardCustody.apiKeyAccessLabel")}
        ariaDescribedBy={noteId}
        size="xl"
        value={role}
        onValueChange={(value) => {
          const next = parseAccessRole(value);
          if (next !== "custom") onChange(accessPresetGrants(next, offered));
        }}
      >
        {API_KEY_ACCESS_PRESETS.map((preset) => (
          <SelectItem key={preset} value={preset}>
            {accessPresetCopy(preset, t).title}
          </SelectItem>
        ))}
        {role === "custom" ? (
          <SelectItem value="custom" disabled>
            {t("DashboardCustody.apiKeyRoleCustom")}
          </SelectItem>
        ) : null}
      </Select>
      <div className="mt-2 flex min-h-5 items-center justify-between gap-4">
        <p id={noteId} className="min-w-0 text-sm text-secondary">
          {role === "custom"
            ? permissionCountLabel(permissionCount, t)
            : accessPresetCopy(role, t).note}
        </p>
        <button
          type="button"
          className="flex shrink-0 items-center gap-1 text-sm font-medium text-primary transition-colors hover:text-secondary"
          aria-expanded={gridOpen}
          aria-controls={gridId}
          onClick={() => setGridOpen((open) => !open)}
        >
          {t("DashboardCustody.apiKeyAccessViewPermissions")}
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              "size-4 transition-transform motion-reduce:transition-none",
              gridOpen && "rotate-180"
            )}
          />
        </button>
      </div>
      <div id={gridId}>
        <AnimatePresence initial={false}>
          {gridOpen ? (
            <HeightReveal key="grant-grid">
              <ApiKeyGrantGrid
                className="pt-4"
                offered={offered}
                grants={grants}
                touched
                onChange={onChange}
              />
            </HeightReveal>
          ) : null}
        </AnimatePresence>
      </div>
    </fieldset>
  );
}

function parseWalletScope(value: string | null): ApiKeyWalletScope {
  switch (value) {
    case "all":
    case "selected":
      return value;
    default:
      throw new Error(`Unknown API key wallet scope: ${String(value)}`);
  }
}

function walletScopeNote(
  scope: ApiKeyWalletScope,
  selected: number,
  total: number,
  t: Translate
): string {
  switch (scope) {
    case "all":
      return total === 1
        ? t("DashboardCustody.apiKeyWalletsAllNoteOne")
        : t("DashboardCustody.apiKeyWalletsAllNote", { total });
    case "selected":
      return selected === 1
        ? t("DashboardCustody.apiKeyWalletsSelectedCountOne", { total })
        : t("DashboardCustody.apiKeyWalletsSelectedCount", { count: selected, total });
    default: {
      const unknownScope: never = scope;
      throw new Error(`Unknown API key wallet scope: ${String(unknownScope)}`);
    }
  }
}

export function ApiKeyWalletsSection({
  walletScope,
  selectedWalletIds,
  wallets,
  onScopeChange,
  onSelectedWalletsChange,
}: {
  walletScope: ApiKeyWalletScope;
  selectedWalletIds: readonly string[];
  wallets: readonly PaymentsDashboardWallet[];
  onScopeChange: (scope: ApiKeyWalletScope) => void;
  onSelectedWalletsChange: (selectedWalletIds: string[]) => void;
}) {
  const t = useTranslations();
  const noteId = useId();
  return (
    <fieldset>
      <SectionLegend
        label={t("DashboardCustody.apiKeyWalletsLabel")}
        hint={t("DashboardCustody.apiKeyWalletsHint")}
      />
      <Select
        id="api-key-wallet-scope"
        ariaLabel={t("DashboardCustody.apiKeyWalletsLabel")}
        ariaDescribedBy={noteId}
        size="xl"
        value={walletScope}
        onValueChange={(value) => onScopeChange(parseWalletScope(value))}
      >
        <SelectItem value="all">{t("DashboardCustody.apiKeyWalletsAll")}</SelectItem>
        <SelectItem value="selected">{t("DashboardCustody.apiKeyWalletsRestrict")}</SelectItem>
      </Select>
      <p id={noteId} className="mt-2 min-h-5 text-sm text-secondary">
        {walletScopeNote(walletScope, selectedWalletIds.length, wallets.length, t)}
      </p>
      <AnimatePresence initial={false}>
        {walletScope === "selected" ? (
          <HeightReveal key="selected-wallets">
            <div className="pt-2">
              <ApiKeyWalletPicker
                selectedWalletIds={selectedWalletIds}
                wallets={wallets}
                onChange={onSelectedWalletsChange}
              />
            </div>
          </HeightReveal>
        ) : null}
      </AnimatePresence>
    </fieldset>
  );
}

const EXPIRY_OPTIONS = ["30d", "90d", "365d", "custom", "never"] as const;

type ExpiryOption = (typeof EXPIRY_OPTIONS)[number];

function parseExpiryOption(value: string | null): ExpiryOption {
  const option = EXPIRY_OPTIONS.find((candidate) => candidate === value);
  if (option === undefined) throw new Error(`Unknown API key expiry option: ${String(value)}`);
  return option;
}

function expiryOptionOf(choice: ApiKeyExpiryChoice): ExpiryOption {
  switch (choice.kind) {
    case "preset":
      switch (choice.days) {
        case 30:
          return "30d";
        case 90:
          return "90d";
        case 365:
          return "365d";
        default: {
          const unknownDays: never = choice.days;
          throw new Error(`Unknown API key expiry preset: ${String(unknownDays)}`);
        }
      }
    case "custom":
      return "custom";
    case "never":
      return "never";
    default: {
      const unknownChoice: never = choice;
      throw new Error(`Unknown API key expiry choice: ${JSON.stringify(unknownChoice)}`);
    }
  }
}

function expiryChoiceFor(option: ExpiryOption, current: ApiKeyExpiryChoice): ApiKeyExpiryChoice {
  switch (option) {
    case "30d":
      return { kind: "preset", days: 30 };
    case "90d":
      return { kind: "preset", days: 90 };
    case "365d":
      return { kind: "preset", days: 365 };
    case "custom":
      return current.kind === "custom" ? current : { kind: "custom", wallTime: null };
    case "never":
      return { kind: "never" };
    default: {
      const unknownOption: never = option;
      throw new Error(`Unknown API key expiry option: ${String(unknownOption)}`);
    }
  }
}

function expiryOptionLabel(option: ExpiryOption, t: Translate): string {
  switch (option) {
    case "30d":
      return t("DashboardCustody.apiKeyExpiresIn30Days");
    case "90d":
      return t("DashboardCustody.apiKeyExpiresIn90Days");
    case "365d":
      return t("DashboardCustody.apiKeyExpiresIn1Year");
    case "custom":
      return t("DashboardCustody.apiKeyExpiresCustom");
    case "never":
      return t("DashboardCustody.apiKeyExpiresNever");
    default: {
      const unknownOption: never = option;
      throw new Error(`Unknown API key expiry option: ${String(unknownOption)}`);
    }
  }
}

export function apiKeyExpiryError(
  expiry: ApiKeyExpiryResolution | null,
  t: Translate
): string | null {
  if (expiry === null) return null;
  switch (expiry.kind) {
    case "invalid":
      return t("DashboardCustody.invalidExpirationDate");
    case "notInFuture":
      return t("DashboardCustody.apiKeyExpiryNotInFuture");
    case "at":
    case "never":
    case "unset":
      return null;
    default: {
      const unknownExpiry: never = expiry;
      throw new Error(`Unknown API key expiry: ${JSON.stringify(unknownExpiry)}`);
    }
  }
}

function expiryDateLabel(locale: string, timeZone: string, expiresAt: string): string {
  const label = formatDateTime(locale, timeZone, expiresAt);
  if (label === null) throw new Error(`Unreadable API key expiry: ${expiresAt}`);
  return label;
}

export function ApiKeyExpirySection({
  choice,
  expiry,
  onChange,
}: {
  choice: ApiKeyExpiryChoice;
  expiry: ApiKeyExpiryResolution | null;
  onChange: (choice: ApiKeyExpiryChoice) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  return (
    <fieldset>
      <SectionLegend
        label={t("DashboardCustody.apiKeyExpiresLabel")}
        hint={t("DashboardCustody.apiKeyExpiresHint")}
      />
      <Select
        id="api-key-expiry"
        ariaLabel={t("DashboardCustody.apiKeyExpiresLabel")}
        size="xl"
        value={expiryOptionOf(choice)}
        onValueChange={(value) => onChange(expiryChoiceFor(parseExpiryOption(value), choice))}
      >
        {EXPIRY_OPTIONS.map((option) => (
          <SelectItem key={option} value={option}>
            {expiryOptionLabel(option, t)}
          </SelectItem>
        ))}
      </Select>
      <div className="mt-2 flex min-h-5 items-center">
        {choice.kind === "custom" ? (
          <>
            <Label htmlFor="api-key-expiry-date" className="sr-only">
              {t("DashboardCustody.apiKeyExpiryDateLabel")}
            </Label>
            <DateTimePicker
              id="api-key-expiry-date"
              disablePast
              className="h-5 min-h-0 border-b-0 px-0 py-0 text-sm focus-visible:underline"
              value={choice.wallTime === null ? "" : choice.wallTime}
              onChange={(wallTime) =>
                onChange({ kind: "custom", wallTime: wallTime === "" ? null : wallTime })
              }
            />
          </>
        ) : expiry !== null && expiry.kind === "at" ? (
          <p className="text-sm text-secondary">
            {t("DashboardCustody.apiKeyExpiresOn", {
              date: expiryDateLabel(locale, timeZone, expiry.expiresAt),
            })}
          </p>
        ) : null}
      </div>
    </fieldset>
  );
}

export function ApiKeySecuritySection({
  allowedIps,
  onChange,
}: {
  allowedIps: string;
  onChange: (allowedIps: string) => void;
}) {
  return <ApiKeyAllowedIpsField value={allowedIps} onChange={onChange} />;
}
