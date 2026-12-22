"use client";

import type { PaymentTransactionKind } from "@sdp/types/unified-transactions";
import {
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_STATUSES,
  type UnifiedTransactionKind,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { FilterMenuOptions, type FilterMenuSection } from "@sdp/ui/filter-menu";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import { useSolanaCluster } from "@/lib/use-solana-cluster";
import { kindMessageKey } from "./transaction-status";
import { parseTransactionModule, type TransactionFilters } from "./transactions-query";
import type {
  TransactionCounterpartyOption,
  TransactionWalletOption,
} from "./transactions-workspace";

const DATE_BOUNDS = ["from", "to"] as const;

/** "module:kind" for one kind, "module:" for every kind in a module. */
function typeOptionValue(
  filters: Pick<TransactionFilters, "module" | "kind">,
  lockedModule: UnifiedTransactionModule | undefined
) {
  if (filters.module === undefined) return undefined;
  // Within one module, the module alone is no choice: only its kinds narrow it.
  if (lockedModule !== undefined && filters.kind === undefined) return undefined;
  return `${filters.module}:${filters.kind ?? ""}`;
}

/**
 * The ledger workspace's filter menu (state, type, wallet, token, contact, date) and the chips
 * that show and clear each filter in use. One module's workspace offers that module's kinds only.
 */
export function useTransactionFilterSections({
  filters,
  update,
  issuedTokensByMint,
  wallets,
  counterparties,
  counterpartyNames,
  modules,
  paymentKinds,
  lockedModule,
}: {
  filters: TransactionFilters;
  update: (changes: Partial<TransactionFilters>) => void;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  wallets: readonly TransactionWalletOption[];
  counterparties: readonly TransactionCounterpartyOption[];
  counterpartyNames: ReadonlyMap<string, string>;
  modules: readonly UnifiedTransactionModule[];
  paymentKinds: readonly PaymentTransactionKind[];
  lockedModule: UnifiedTransactionModule | undefined;
}) {
  const t = useTranslations();
  const cluster = useSolanaCluster();
  const walletOptions = wallets.map((wallet) => ({
    value: wallet.id,
    label: wallet.label ?? shortenAddress(wallet.publicKey),
  }));
  const tokenOptions = [
    ...Object.values(WELL_KNOWN_TOKENS).flatMap((token) => {
      const mint = token.mints[cluster as keyof typeof token.mints];
      return mint ? [{ value: mint.address, label: token.symbol }] : [];
    }),
    ...Object.values(issuedTokensByMint).map((token) => ({
      value: token.mintAddress,
      label: token.symbol,
    })),
  ];
  const moduleLabel = (module: UnifiedTransactionModule) =>
    t(`DashboardPayments.transactions.modules.${module}` as MessageKey);
  // A kind already named for its module ("Earn deposit") is not prefixed with it again.
  const typeLabel = (
    module: UnifiedTransactionModule,
    kind: UnifiedTransactionKind<UnifiedTransactionModule>
  ) => {
    const kindLabel = t(kindMessageKey(module, kind));
    return kindLabel.startsWith(moduleLabel(module))
      ? kindLabel
      : `${moduleLabel(module)} · ${kindLabel}`;
  };
  const typeOptions = modules.flatMap((module) => [
    ...(lockedModule === undefined ? [{ value: `${module}:`, label: moduleLabel(module) }] : []),
    ...(module === "payments"
      ? paymentKinds
      : UNIFIED_TRANSACTION_MODULE_CONTRACTS[module].kinds
    ).map((kind) => ({
      value: `${module}:${kind}`,
      label: lockedModule === undefined ? typeLabel(module, kind) : t(kindMessageKey(module, kind)),
    })),
  ]);
  const labelOf = (options: readonly { value: string; label: string }[], value?: string) =>
    value === undefined
      ? undefined
      : (options.find((option) => option.value === value)?.label ?? shortenAddress(value));
  const statusLabel = (status: string) =>
    t(`DashboardPayments.transactions.statuses.${status}` as MessageKey);
  const dateLabel =
    filters.from === undefined && filters.to === undefined
      ? undefined
      : `${filters.from ?? "…"} – ${filters.to ?? "…"}`;
  const anyLabel = t("Shared.SharedComponents.any");

  const sections: FilterMenuSection[] = [
    {
      id: "state",
      label: t("DashboardPayments.transactions.filterState"),
      value: filters.status === undefined ? undefined : statusLabel(filters.status),
      content: (
        <FilterMenuOptions
          value={filters.status}
          anyLabel={anyLabel}
          options={UNIFIED_TRANSACTION_STATUSES.map((status) => ({
            value: status,
            label: statusLabel(status),
          }))}
          onChange={(value) =>
            update({ status: UNIFIED_TRANSACTION_STATUSES.find((status) => status === value) })
          }
        />
      ),
    },
    {
      id: "type",
      label: t("DashboardPayments.transactions.filterType"),
      value: labelOf(typeOptions, typeOptionValue(filters, lockedModule)),
      content: (
        <FilterMenuOptions
          value={typeOptionValue(filters, lockedModule)}
          anyLabel={anyLabel}
          options={typeOptions}
          onChange={(value) => {
            const [module, kind] = (value ?? "").split(":");
            update({ module: parseTransactionModule(module, modules), kind: kind || undefined });
          }}
        />
      ),
    },
    {
      id: "wallet",
      label: t("DashboardPayments.transactions.filterWallet"),
      value: labelOf(walletOptions, filters.custodyWalletId),
      content: (
        <FilterMenuOptions
          value={filters.custodyWalletId}
          anyLabel={anyLabel}
          options={walletOptions}
          onChange={(value) => update({ custodyWalletId: value })}
        />
      ),
    },
    {
      id: "token",
      label: t("DashboardPayments.transactions.filterToken"),
      value: labelOf(tokenOptions, filters.token),
      content: (
        <FilterMenuOptions
          value={filters.token}
          anyLabel={anyLabel}
          options={tokenOptions}
          onChange={(value) => update({ token: value })}
        />
      ),
    },
    {
      id: "contact",
      label: t("DashboardPayments.transactions.filterContact"),
      value:
        filters.counterpartyId === undefined
          ? undefined
          : (counterpartyNames.get(filters.counterpartyId) ??
            shortenAddress(filters.counterpartyId)),
      content: (
        <FilterMenuOptions
          value={filters.counterpartyId}
          anyLabel={anyLabel}
          options={counterparties.map((counterparty) => ({
            value: counterparty.id,
            label: counterparty.name,
          }))}
          onChange={(value) => update({ counterpartyId: value })}
        />
      ),
    },
    {
      id: "date",
      label: t("DashboardPayments.transactions.filterDate"),
      value: dateLabel,
      content: (
        // Native date fields rather than a calendar popover: a popover inside a menu fights
        // the menu for focus. Keydowns stay here so typing a date does not trigger typeahead.
        // biome-ignore lint/a11y/noStaticElementInteractions: Only stops keydown propagation to the menu.
        <div className="grid gap-3 p-2" onKeyDown={(event) => event.stopPropagation()}>
          {DATE_BOUNDS.map((bound) => (
            <label key={bound} className="grid gap-1 text-meta text-secondary">
              {t(
                bound === "from"
                  ? "DashboardPayments.transactions.fromDate"
                  : "DashboardPayments.transactions.toDate"
              )}
              <input
                type="date"
                value={filters[bound] ?? ""}
                onChange={(event) => update({ [bound]: event.currentTarget.value || undefined })}
                className="h-9 border-b border-border-default bg-transparent text-body text-primary outline-none focus:border-primary dark:[color-scheme:dark]"
              />
            </label>
          ))}
        </div>
      ),
    },
  ];

  const activeChips = sections.flatMap((section) =>
    section.value === undefined
      ? []
      : [
          {
            id: section.id,
            label: section.label,
            value: section.value,
            clear: () =>
              update(
                section.id === "state"
                  ? { status: undefined }
                  : section.id === "type"
                    ? { module: undefined, kind: undefined }
                    : section.id === "wallet"
                      ? { custodyWalletId: undefined }
                      : section.id === "token"
                        ? { token: undefined }
                        : section.id === "contact"
                          ? { counterpartyId: undefined }
                          : { from: undefined, to: undefined }
              ),
          },
        ]
  );
  return { sections, activeChips };
}
