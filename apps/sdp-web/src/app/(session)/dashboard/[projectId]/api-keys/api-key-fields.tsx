"use client";

import type { ApiKeyWalletScope } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { DateTimePicker } from "@sdp/ui/date-picker";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Textarea } from "@sdp/ui/textarea";
import { Search, Wallet } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslations } from "@/i18n/provider";
import { invalidAllowedIps } from "@/lib/ip-allowlist-input";
import { walletDisplayName } from "./api-key-presentation";

export function ApiKeyNameField({
  value,
  onChange,
  className,
}: {
  value: string;
  onChange: (name: string) => void;
  className?: string;
}) {
  const t = useTranslations();
  return (
    <div className={className}>
      <Label htmlFor="api-key-name">{t("DashboardCustody.nameLabel")}</Label>
      <Input
        id="api-key-name"
        className="mt-2"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={t("DashboardCustody.namePlaceholder")}
        autoFocus
      />
    </div>
  );
}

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
  onToggle,
}: {
  wallet: PaymentsDashboardWallet;
  checked: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations();
  const label = walletDisplayName(wallet);
  return (
    <div className="flex items-center gap-3 border-b border-border-subtle px-3 py-3 last:border-b-0">
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        aria-label={t("DashboardCustody.apiKeySelectWallet", { wallet: label })}
      />
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-fill-subtle text-secondary">
        <Wallet className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-primary">{label}</p>
        <p className="truncate text-xs text-secondary">{shortAddress(wallet.publicKey)}</p>
      </div>
    </div>
  );
}

export type ApiKeyWalletAccessChange =
  | { walletScope: ApiKeyWalletScope }
  | { selectedWalletIds: string[] };

export function ApiKeyWalletAccessFields({
  walletScope,
  selectedWalletIds,
  wallets,
  onChange,
}: {
  walletScope: ApiKeyWalletScope;
  selectedWalletIds: readonly string[];
  wallets: readonly PaymentsDashboardWallet[];
  onChange: (change: ApiKeyWalletAccessChange) => void;
}) {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const selectedIds = useMemo(() => new Set(selectedWalletIds), [selectedWalletIds]);
  const selectedWallets = wallets.filter((wallet) => selectedIds.has(wallet.id));
  const filteredWallets = wallets.filter((wallet) => {
    const query = search.trim().toLowerCase();
    if (!query) return true;
    return `${walletDisplayName(wallet)} ${wallet.walletId} ${wallet.publicKey}`
      .toLowerCase()
      .includes(query);
  });
  const toggleWallet = (walletId: string) => {
    onChange({
      selectedWalletIds: selectedIds.has(walletId)
        ? selectedWalletIds.filter((item) => item !== walletId)
        : [...selectedWalletIds, walletId],
    });
  };

  return (
    <div>
      <div className="space-y-3">
        <label className="flex items-start gap-3 rounded-lg border border-border-default p-3">
          <input
            type="radio"
            name="wallet-scope"
            checked={walletScope === "all"}
            onChange={() => onChange({ walletScope: "all" })}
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
            checked={walletScope === "selected"}
            onChange={() => onChange({ walletScope: "selected" })}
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
      </div>
      {walletScope === "selected" ? (
        <div className="mt-4">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="api-key-wallet-search">
              {t("DashboardCustody.apiKeySelectedWalletCount", {
                count: selectedWallets.length,
              })}
            </Label>
          </div>
          <div className="relative mt-2">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
            <Input
              id="api-key-wallet-search"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              placeholder={t("DashboardCustody.apiKeySearchWallets")}
              className="pl-9"
            />
          </div>
          <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-border-default">
            {filteredWallets.length > 0 ? (
              filteredWallets.map((wallet) => (
                <WalletRow
                  key={wallet.id}
                  wallet={wallet}
                  checked={selectedIds.has(wallet.id)}
                  onToggle={() => toggleWallet(wallet.id)}
                />
              ))
            ) : (
              <p className="p-4 text-sm text-secondary">
                {t("DashboardCustody.apiKeyNoWalletSearchResults")}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
