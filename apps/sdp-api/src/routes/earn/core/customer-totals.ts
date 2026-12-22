import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import type {
  CustomerLedger,
  EarnCorePositionSummary,
  EarnCustomerAmount,
  EarnCustomerStrategyCount,
  EarnCustomerView,
  EarnCustomerViewTotals,
} from "@sdp/types/earn-core";
import { internalError } from "@/lib/errors";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";
import { compareWireStrings, type EarnPositionHolding } from "@/routes/earn/position-summary";

type LiveHolding = Pick<
  EarnPositionHolding,
  "id" | "ownerAddress" | "provider" | "providerReference" | "tokenMint"
>;

function strategyKey(provider: string, providerReference: string): string {
  return JSON.stringify([provider, providerReference]);
}

function sumByMint(amounts: readonly { tokenMint: string; value: string | null }[]) {
  const byMint = new Map<string, (string | null)[]>();
  for (const { tokenMint, value } of amounts) {
    const values = byMint.get(tokenMint);
    if (values) values.push(value);
    else byMint.set(tokenMint, [value]);
  }
  return Array.from(byMint, ([tokenMint, values]): EarnCustomerAmount => {
    const known = values.filter((value): value is string => value !== null);
    if (known.length < values.length) return { tokenMint, value: null };
    const value = sumSignedDecimalAmounts(known);
    if (value === undefined) throw internalError("Earn customer amount is not a decimal");
    return { tokenMint, value };
  }).sort((left, right) => compareWireStrings(left.tokenMint, right.tokenMint));
}

function viewOwners(
  view: EarnCustomerView,
  live: ReadonlySet<string>,
  pending: ReadonlySet<string>,
  history: ReadonlySet<string>
): Set<string> {
  switch (view) {
    case "active":
      return new Set([...live, ...pending]);
    case "closed":
      return new Set([...history].filter((owner) => !live.has(owner) && !pending.has(owner)));
    case "all":
      return new Set([...live, ...history]);
    default: {
      const exhaustive: never = view;
      throw internalError(`Unhandled Earn customer view: ${String(exhaustive)}`);
    }
  }
}

function recordInView(
  view: EarnCustomerView,
  record: CustomerLedger,
  live: ReadonlySet<string>,
  pending: ReadonlySet<string>
): boolean {
  switch (view) {
    case "active":
      return record.pending;
    case "closed":
      return !live.has(record.ownerAddress) && !pending.has(record.ownerAddress);
    case "all":
      return true;
    default: {
      const exhaustive: never = view;
      throw internalError(`Unhandled Earn customer view: ${String(exhaustive)}`);
    }
  }
}

function liveStrategiesInView(view: EarnCustomerView): boolean {
  switch (view) {
    case "active":
    case "all":
      return true;
    case "closed":
      return false;
    default: {
      const exhaustive: never = view;
      throw internalError(`Unhandled Earn customer view: ${String(exhaustive)}`);
    }
  }
}

function viewStrategies(
  view: EarnCustomerView,
  records: readonly CustomerLedger[],
  holdings: readonly LiveHolding[],
  totalsByStrategy: EarnCorePositionSummary["totalsByStrategy"],
  live: ReadonlySet<string>,
  pending: ReadonlySet<string>
): EarnCustomerStrategyCount[] {
  const memberships = new Map<string, Set<string>>();
  for (const holding of holdings) {
    const key = strategyKey(holding.provider, holding.providerReference);
    const members = memberships.get(key);
    if (members) members.add(holding.ownerAddress);
    else memberships.set(key, new Set([holding.ownerAddress]));
  }
  const rows = new Map<string, EarnCustomerStrategyCount>();
  if (liveStrategiesInView(view)) {
    for (const strategy of totalsByStrategy) {
      const [token] = strategy.totalsByToken;
      if (!token) throw internalError("Earn strategy total has no token");
      rows.set(strategyKey(strategy.provider, strategy.providerReference), {
        provider: strategy.provider,
        providerReference: strategy.providerReference,
        label: strategy.label,
        tokenMint: token.tokenMint,
        walletCount: strategy.walletCount,
      });
    }
  }
  for (const record of records) {
    if (!recordInView(view, record, live, pending)) continue;
    const key = strategyKey(record.provider, record.providerReference);
    const members = memberships.get(key);
    if (members?.has(record.ownerAddress)) continue;
    if (members) members.add(record.ownerAddress);
    else memberships.set(key, new Set([record.ownerAddress]));
    const row = rows.get(key);
    if (row) row.walletCount += 1;
    else
      rows.set(key, {
        provider: record.provider,
        providerReference: record.providerReference,
        label: record.label,
        tokenMint: record.tokenMint,
        walletCount: 1,
      });
  }
  return [...rows.values()];
}

function viewTotals(
  view: EarnCustomerView,
  history: readonly CustomerLedger[],
  holdings: readonly LiveHolding[],
  values: ReadonlyMap<string, HydratedVaultPositionValue>,
  totalsByStrategy: EarnCorePositionSummary["totalsByStrategy"],
  owners: { live: ReadonlySet<string>; pending: ReadonlySet<string>; history: ReadonlySet<string> }
): EarnCustomerViewTotals {
  const members = viewOwners(view, owners.live, owners.pending, owners.history);
  const records = history.filter((record) => members.has(record.ownerAddress));
  const live = holdings.filter((holding) => members.has(holding.ownerAddress));
  const tracked = records.filter((record) => record.tracked !== false);
  const recordIds = new Set(records.map((record) => record.id));
  return {
    walletCount: members.size,
    deposits: sumByMint(
      tracked.map((record) => ({ tokenMint: record.tokenMint, value: record.deposits }))
    ),
    withdrawals: sumByMint(
      tracked.map((record) => ({ tokenMint: record.tokenMint, value: record.withdrawals }))
    ),
    earned: sumByMint([
      ...records.map((record) => ({
        tokenMint: record.tokenMint,
        value: record.pending || record.tracked === false ? null : record.earned,
      })),
      ...live
        .filter((holding) => !recordIds.has(holding.id))
        .map((holding) => ({ tokenMint: holding.tokenMint, value: null })),
    ]),
    strategies: viewStrategies(view, records, live, totalsByStrategy, owners.live, owners.pending),
    parIntermediatePositionCount: live.filter(
      (holding) => values.get(holding.id)?.parIntermediate !== undefined
    ).length,
  };
}

export function earnCustomerTotals(
  history: readonly CustomerLedger[],
  holdings: readonly LiveHolding[],
  values: ReadonlyMap<string, HydratedVaultPositionValue>,
  totalsByStrategy: EarnCorePositionSummary["totalsByStrategy"]
) {
  const owners = {
    live: new Set(holdings.map((holding) => holding.ownerAddress)),
    pending: new Set(
      history.filter((record) => record.pending).map((record) => record.ownerAddress)
    ),
    history: new Set(history.map((record) => record.ownerAddress)),
  };
  const totals = (view: EarnCustomerView) =>
    viewTotals(view, history, holdings, values, totalsByStrategy, owners);
  return { active: totals("active"), closed: totals("closed"), all: totals("all") };
}
