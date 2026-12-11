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
import { type ReactNode, useId, useState } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import {
  API_KEY_ACCESS_PRESETS,
  API_KEY_NAME_MAX_LENGTH,
  type ApiKeyAccessPreset,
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

function ChoiceGroup({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-card border border-border-default bg-surface-tile">
      {children}
    </div>
  );
}

function ChoiceRow({
  name,
  checked,
  title,
  note,
  onSelect,
}: {
  name: string;
  checked: boolean;
  title: string;
  note?: string;
  onSelect: (() => void) | null;
}) {
  return (
    <label
      className={cn(
        "flex items-center gap-4 border-b border-border-subtle px-5 py-4 last:border-b-0",
        onSelect === null ? "cursor-default" : "cursor-pointer"
      )}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={onSelect === null}
        onChange={onSelect === null ? undefined : onSelect}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={cn(
          "size-5 shrink-0 rounded-full border border-border-strong transition-[border-width] motion-reduce:transition-none",
          "peer-checked:border-[6px] peer-checked:border-primary",
          "peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary"
        )}
      />
      <span className="min-w-0 flex-1 text-nav text-primary">{title}</span>
      {note ? <span className="shrink-0 text-right text-body text-secondary">{note}</span> : null}
    </label>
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
  return (
    <div>
      <Label htmlFor="api-key-name" className={SECTION_LABEL_CLASS}>
        {t("DashboardCustody.nameLabel")}
      </Label>
      <Input
        id="api-key-name"
        size="xl"
        className="mt-2"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={t("DashboardCustody.apiKeyNamePlaceholder")}
        error={
          apiKeyNameIssue(value) === "tooLong"
            ? t("DashboardCustody.apiKeyNameTooLong", { max: API_KEY_NAME_MAX_LENGTH })
            : undefined
        }
        autoComplete="off"
        autoFocus
      />
    </div>
  );
}

function accessPresetCopy(
  preset: ApiKeyAccessPreset,
  t: Translate
): { title: string; note: string } {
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
  const role = accessRoleOf(grants, offered);
  const permissionCount = offered.filter((action) => grantsCoverAction(grants, action)).length;
  return (
    <fieldset>
      <SectionLegend
        label={t("DashboardCustody.apiKeyAccessLabel")}
        hint={t("DashboardCustody.apiKeyAccessHint")}
      />
      <ChoiceGroup>
        {API_KEY_ACCESS_PRESETS.map((preset) => {
          const copy = accessPresetCopy(preset, t);
          return (
            <ChoiceRow
              key={preset}
              name="api-key-access-role"
              checked={role === preset}
              title={copy.title}
              note={copy.note}
              onSelect={() => onChange(accessPresetGrants(preset, offered))}
            />
          );
        })}
        {role === "custom" ? (
          <ChoiceRow
            name="api-key-access-role"
            checked
            title={t("DashboardCustody.apiKeyRoleCustom")}
            note={permissionCountLabel(permissionCount, t)}
            onSelect={null}
          />
        ) : null}
      </ChoiceGroup>
      <ApiKeyGrantGrid
        className="mt-4"
        offered={offered}
        grants={grants}
        touched
        onChange={onChange}
      />
    </fieldset>
  );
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
  const signing = wallets.filter((wallet) => wallet.isRuntimeExecutionAllowed).length;
  return (
    <fieldset>
      <SectionLegend
        label={t("DashboardCustody.apiKeyWalletsLabel")}
        hint={t("DashboardCustody.apiKeyWalletsHint")}
      />
      <ChoiceGroup>
        <ChoiceRow
          name="api-key-wallet-scope"
          checked={walletScope === "all"}
          title={t("DashboardCustody.apiKeyWalletsAll")}
          note={t("DashboardCustody.apiKeyWalletsCanSign", { signing, total: wallets.length })}
          onSelect={() => onScopeChange("all")}
        />
        <ChoiceRow
          name="api-key-wallet-scope"
          checked={walletScope === "selected"}
          title={t("DashboardCustody.selectedWallets")}
          onSelect={() => onScopeChange("selected")}
        />
      </ChoiceGroup>
      <AnimatePresence initial={false}>
        {walletScope === "selected" ? (
          <HeightReveal key="selected-wallets">
            <div className="pt-4">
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

function ExpiryNote({ expiry }: { expiry: ApiKeyExpiryResolution | null }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  if (expiry === null) return null;
  switch (expiry.kind) {
    case "at": {
      const date = formatDateTime(locale, timeZone, expiry.expiresAt);
      if (date === null) throw new Error(`Unreadable API key expiry: ${expiry.expiresAt}`);
      return (
        <p className="text-body text-secondary">
          {t("DashboardCustody.apiKeyStopsWorkingOn", { date })}
        </p>
      );
    }
    case "never":
      return <p className="text-body text-secondary">{t("DashboardCustody.apiKeyNeverExpires")}</p>;
    case "unset":
    case "invalid":
    case "notInFuture":
      return null;
    default: {
      const unknownExpiry: never = expiry;
      throw new Error(`Unknown API key expiry: ${JSON.stringify(unknownExpiry)}`);
    }
  }
}

function expiryError(expiry: ApiKeyExpiryResolution | null, t: Translate): string | null {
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
  const error = expiryError(expiry, t);
  return (
    <fieldset>
      <SectionLegend
        label={t("DashboardCustody.apiKeyExpiresLabel")}
        hint={t("DashboardCustody.apiKeyExpiresHint")}
      />
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-8">
        <Select
          id="api-key-expiry"
          ariaLabel={t("DashboardCustody.apiKeyExpiresLabel")}
          size="xl"
          className="sm:w-64"
          value={expiryOptionOf(choice)}
          onValueChange={(value) => onChange(expiryChoiceFor(parseExpiryOption(value), choice))}
        >
          {EXPIRY_OPTIONS.map((option) => (
            <SelectItem key={option} value={option}>
              {expiryOptionLabel(option, t)}
            </SelectItem>
          ))}
        </Select>
        <ExpiryNote expiry={expiry} />
      </div>
      <AnimatePresence initial={false}>
        {choice.kind === "custom" ? (
          <HeightReveal key="custom-expiry">
            <div className="pt-4 sm:w-64">
              <Label htmlFor="api-key-expiry-date" className="sr-only">
                {t("DashboardCustody.apiKeyExpiryDateLabel")}
              </Label>
              <DateTimePicker
                id="api-key-expiry-date"
                disablePast
                value={choice.wallTime === null ? "" : choice.wallTime}
                onChange={(wallTime) =>
                  onChange({ kind: "custom", wallTime: wallTime === "" ? null : wallTime })
                }
              />
              {error === null ? null : (
                <p role="alert" className="mt-2 text-sm text-error">
                  {error}
                </p>
              )}
            </div>
          </HeightReveal>
        ) : null}
      </AnimatePresence>
    </fieldset>
  );
}

export function ApiKeyNetworkAccessSection({
  allowedIps,
  onChange,
}: {
  allowedIps: string;
  onChange: (allowedIps: string) => void;
}) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div>
      <button
        type="button"
        className={cn(SECTION_LABEL_CLASS, "transition-colors hover:text-secondary")}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        {t("DashboardCustody.apiKeyNetworkAccessOptional")}
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-4 text-secondary transition-transform motion-reduce:transition-none",
            open && "rotate-180"
          )}
        />
      </button>
      <div id={panelId}>
        <AnimatePresence initial={false}>
          {open ? (
            <HeightReveal key="network-access">
              <div className="pt-4">
                <ApiKeyAllowedIpsField value={allowedIps} onChange={onChange} />
              </div>
            </HeightReveal>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}
