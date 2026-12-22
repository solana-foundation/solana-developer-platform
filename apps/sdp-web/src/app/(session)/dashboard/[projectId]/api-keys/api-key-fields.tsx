"use client";

import { API_KEY_MAX_SIGNING_WALLETS } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { cn } from "@sdp/ui/cn";
import { DateTimePicker } from "@sdp/ui/date-picker";
import { Label } from "@sdp/ui/label";
import { Textarea } from "@sdp/ui/textarea";
import { CheckIcon, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { isKnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { WalletProviderMark } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-provider-mark";
import { useTranslations } from "@/i18n/provider";
import { invalidAllowedIps } from "@/lib/ip-allowlist-input";
import { type ApiKeyWalletAccess, withWalletScope } from "./api-key-authoring";
import { walletDisplayName } from "./api-key-presentation";

export function ApiKeyExpiryField({
  value,
  onChange,
  error,
  hideLabel = false,
  className,
}: {
  value: string;
  onChange: (expiresAt: string) => void;
  error?: string;
  hideLabel?: boolean;
  className?: string;
}) {
  const t = useTranslations();
  return (
    <div className={className}>
      <Label htmlFor="api-key-expiration" className={hideLabel ? "sr-only" : undefined}>
        {t("DashboardCustody.expirationOptional")}
      </Label>
      <DateTimePicker
        id="api-key-expiration"
        className={hideLabel ? undefined : "mt-2"}
        value={value}
        onChange={(nextValue) => {
          if (nextValue !== value) onChange(nextValue);
        }}
      />
      {error ? (
        <p role="alert" className="mt-2 text-sm text-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function ApiKeyAllowedIpsField({
  value,
  onChange,
}: {
  value: string;
  onChange: (allowedIps: string) => void;
}) {
  const t = useTranslations();
  const invalid = invalidAllowedIps(value);
  return (
    <div>
      <Label htmlFor="api-key-allowed-ips">{t("DashboardCustody.apiKeyAllowedIpsLabel")}</Label>
      <Textarea
        id="api-key-allowed-ips"
        className="mt-2"
        rows={3}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={"203.0.113.10\n198.51.100.0/24"}
        aria-describedby="api-key-allowed-ips-helper"
        aria-invalid={invalid.length > 0}
        spellCheck={false}
      />
      {invalid.length > 0 ? (
        <p role="alert" className="mt-2 text-xs text-error">
          {t("DashboardCustody.apiKeyAllowedIpsInvalid", { entries: invalid.join(", ") })}
        </p>
      ) : null}
      <p id="api-key-allowed-ips-helper" className="mt-2 text-xs text-secondary">
        {t("DashboardCustody.apiKeyAllowedIpsHelper")}
      </p>
    </div>
  );
}

function shortAddress(value: string): string {
  if (value.length <= 16) return value;
  return `${value.slice(0, 7)}...${value.slice(-7)}`;
}

function WalletRow({
  wallet,
  checked,
  disabled,
  onToggle,
}: {
  wallet: PaymentsDashboardWallet;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations();
  const label = walletDisplayName(wallet);
  return (
    <li>
      <label
        className={cn(
          "flex items-center gap-3 border-b border-border-subtle px-4 py-3 transition-colors last:border-b-0 motion-reduce:transition-none",
          disabled ? "cursor-not-allowed opacity-40" : "cursor-pointer hover:bg-fill-subtle"
        )}
      >
        <input
          type="checkbox"
          className="peer sr-only"
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
          aria-label={t("DashboardCustody.apiKeySelectWallet", { wallet: label })}
        />
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary motion-reduce:transition-none",
            checked
              ? "border-primary bg-primary text-on-primary"
              : "border-[var(--input-border-idle)]"
          )}
        >
          {checked ? <CheckIcon className="size-3" strokeWidth={2.5} /> : null}
        </span>
        <WalletProviderMark
          provider={
            wallet.provider !== undefined && isKnownCustodyProvider(wallet.provider)
              ? wallet.provider
              : null
          }
          size="row"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body font-medium text-primary">{label}</span>
          <span className="block truncate text-sm text-secondary">
            {shortAddress(wallet.publicKey)}
          </span>
        </span>
      </label>
    </li>
  );
}

export function ApiKeyWalletPicker({
  selectedWalletIds,
  wallets,
  onChange,
}: {
  selectedWalletIds: readonly string[];
  wallets: readonly PaymentsDashboardWallet[];
  onChange: (selectedWalletIds: string[]) => void;
}) {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const selectedIds = useMemo(() => new Set(selectedWalletIds), [selectedWalletIds]);
  const selectedCount = wallets.filter((wallet) => selectedIds.has(wallet.id)).length;
  const query = search.trim().toLowerCase();
  const visibleWallets = wallets.filter(
    (wallet) =>
      query === "" ||
      `${walletDisplayName(wallet)} ${wallet.walletId} ${wallet.publicKey}`
        .toLowerCase()
        .includes(query)
  );
  const unselectedVisibleIds = visibleWallets
    .map((wallet) => wallet.id)
    .filter((id) => !selectedIds.has(id));
  const allVisibleSelected = visibleWallets.length > 0 && unselectedVisibleIds.length === 0;
  const atLimit = selectedWalletIds.length >= API_KEY_MAX_SIGNING_WALLETS;
  const selectVisibleExceedsLimit =
    selectedWalletIds.length + unselectedVisibleIds.length > API_KEY_MAX_SIGNING_WALLETS;
  const toggleWallet = (walletId: string) => {
    if (selectedIds.has(walletId)) {
      onChange(selectedWalletIds.filter((item) => item !== walletId));
      return;
    }
    if (atLimit) return;
    onChange([...selectedWalletIds, walletId]);
  };
  const toggleVisible = () => {
    if (allVisibleSelected) {
      const visibleIds = new Set(visibleWallets.map((wallet) => wallet.id));
      onChange(selectedWalletIds.filter((id) => !visibleIds.has(id)));
      return;
    }
    if (selectVisibleExceedsLimit) return;
    onChange([...selectedWalletIds, ...unselectedVisibleIds]);
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border-default">
      <div className="flex items-center gap-3 border-b border-border-subtle px-4 has-[input:focus-visible]:border-[var(--input-border-focus)] has-[input:focus-visible]:shadow-[inset_0_-1px_0_0_var(--input-border-focus)]">
        <Search aria-hidden="true" className="size-4 shrink-0 text-tertiary" />
        <label htmlFor="api-key-wallet-search" className="sr-only">
          {t("DashboardCustody.apiKeySearchWallets")}
        </label>
        <input
          id="api-key-wallet-search"
          type="search"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          placeholder={t("DashboardCustody.apiKeySearchWallets")}
          autoComplete="off"
          className="h-12 min-w-0 flex-1 bg-transparent text-body text-primary outline-none placeholder:text-tertiary"
        />
        <span className="shrink-0 text-sm text-secondary">
          {selectedCount === 1
            ? t("DashboardCustody.apiKeyWalletsSelectedCountOne", { total: wallets.length })
            : t("DashboardCustody.apiKeyWalletsSelectedCount", {
                count: selectedCount,
                total: wallets.length,
              })}
        </span>
        <button
          type="button"
          disabled={
            visibleWallets.length === 0 || (!allVisibleSelected && selectVisibleExceedsLimit)
          }
          onClick={toggleVisible}
          className="shrink-0 rounded-sm text-sm font-medium text-primary transition-colors hover:text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-40"
        >
          {allVisibleSelected
            ? t("DashboardCustody.apiKeyWalletsClearVisible")
            : t("DashboardCustody.apiKeyWalletsSelectVisible")}
        </button>
      </div>
      {visibleWallets.length > 0 ? (
        <ul className="max-h-80 overflow-y-auto">
          {visibleWallets.map((wallet) => (
            <WalletRow
              key={wallet.id}
              wallet={wallet}
              checked={selectedIds.has(wallet.id)}
              disabled={atLimit && !selectedIds.has(wallet.id)}
              onToggle={() => toggleWallet(wallet.id)}
            />
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-sm text-secondary">
          {t("DashboardCustody.apiKeyNoWalletSearchResults")}
        </p>
      )}
      <p className="border-t border-border-subtle px-4 py-3 text-sm text-secondary">
        {selectedWalletIds.length === 0
          ? t("DashboardCustody.apiKeyWalletsNonePicked")
          : t("DashboardCustody.apiKeyWalletsLimit", { max: API_KEY_MAX_SIGNING_WALLETS })}
      </p>
    </div>
  );
}

export function ApiKeyWalletAccessFields({
  access,
  wallets,
  onChange,
}: {
  access: ApiKeyWalletAccess;
  wallets: readonly PaymentsDashboardWallet[];
  onChange: (access: ApiKeyWalletAccess) => void;
}) {
  const t = useTranslations();

  return (
    <div>
      <div className="space-y-3">
        <label className="flex items-start gap-3 rounded-lg border border-border-default p-3">
          <input
            type="radio"
            name="wallet-scope"
            checked={access.kind === "all"}
            onChange={() => onChange(withWalletScope(access, "all"))}
            className="mt-1"
          />
          <span>
            <span className="block text-sm font-medium text-primary">
              {t("DashboardCustody.allWallets")}
            </span>
            <span className="mt-1 block text-xs text-secondary">
              {t("DashboardCustody.apiKeyAllWalletsHelper")}
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3 rounded-lg border border-border-default p-3">
          <input
            type="radio"
            name="wallet-scope"
            checked={access.kind === "selected"}
            onChange={() => onChange(withWalletScope(access, "selected"))}
            className="mt-1"
          />
          <span>
            <span className="block text-sm font-medium text-primary">
              {t("DashboardCustody.selectedWallets")}
            </span>
            <span className="mt-1 block text-xs text-secondary">
              {t("DashboardCustody.selectedWalletsDescription")}
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3 rounded-lg border border-border-default p-3">
          <input
            type="radio"
            name="wallet-scope"
            checked={access.kind === "none"}
            onChange={() => onChange(withWalletScope(access, "none"))}
            className="mt-1"
          />
          <span>
            <span className="block text-sm font-medium text-primary">
              {t("DashboardCustody.apiKeyWalletsNone")}
            </span>
            <span className="mt-1 block text-xs text-secondary">
              {t("DashboardCustody.apiKeyNoWalletsHelper")}
            </span>
          </span>
        </label>
      </div>
      {access.kind === "selected" ? (
        <div className="mt-4">
          <ApiKeyWalletPicker
            selectedWalletIds={access.walletIds}
            wallets={wallets}
            onChange={(walletIds) => onChange({ kind: "selected", walletIds })}
          />
        </div>
      ) : null}
    </div>
  );
}
