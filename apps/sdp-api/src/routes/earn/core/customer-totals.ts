import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import {
  type CustomerLedger,
  EARN_CUSTOMER_VIEW_STATUSES,
  type EarnCustomerAmount,
  type EarnCustomerView,
  type EarnCustomerViewTotals,
} from "@sdp/types/earn-core";
import type { EarnCustomerMembership } from "@/db/repositories/earn-customer-page.repository";
import { internalError } from "@/lib/errors";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";
import { compareWireStrings, type EarnPositionHolding } from "@/routes/earn/position-summary";

type LiveHolding = Pick<EarnPositionHolding, "id" | "ownerAddress" | "tokenMint">;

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

function viewTotals(
  view: EarnCustomerView,
  history: readonly CustomerLedger[],
  holdings: readonly LiveHolding[],
  values: ReadonlyMap<string, HydratedVaultPositionValue>,
  membership: EarnCustomerMembership
): EarnCustomerViewTotals {
  const statuses = EARN_CUSTOMER_VIEW_STATUSES[view];
  const members = new Set(
    membership.wallets
      .filter((wallet) => statuses.includes(wallet.status))
      .map((wallet) => wallet.ownerAddress)
  );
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
    strategies: membership.strategies[view],
    parIntermediatePositionCount: live.filter(
      (holding) => values.get(holding.id)?.parIntermediate !== undefined
    ).length,
  };
}

export function earnCustomerTotals(
  history: readonly CustomerLedger[],
  holdings: readonly LiveHolding[],
  values: ReadonlyMap<string, HydratedVaultPositionValue>,
  membership: EarnCustomerMembership
): Record<EarnCustomerView, EarnCustomerViewTotals> {
  const totals = (view: EarnCustomerView) =>
    viewTotals(view, history, holdings, values, membership);
  return { active: totals("active"), closed: totals("closed"), all: totals("all") };
}
