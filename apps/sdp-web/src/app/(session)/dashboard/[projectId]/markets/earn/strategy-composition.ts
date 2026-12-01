import { decimalScale, isDecimalString, parseDecimalAmount } from "@sdp/solana/amount";
import type { EarnVaultComposition } from "@sdp/types/earn-composition";
import { BASE58_ADDRESS_PATTERN } from "@/app/(session)/dashboard/[projectId]/markets/base58-address";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";

/**
 * The composition tab's rows for every strategy, whatever the provider: pure
 * and directive-free so the details view and its unit tests read the same rows.
 * The weight ordering takes ONE `Number` per percent, like `formatProviderApy`.
 */

/** One reported holding, as discovery returns it. */
type StrategyHolding = EarnVaultComposition["allocations"][number];

/** One composition row: a holding, or the share left unallocated. */
export type StrategyCompositionRow =
  | { kind: "holding"; reserve: string; marketName: string; pct: string }
  | { kind: "unallocated"; pct: string };

/** Exactly zero, decided on the decimal string: "0", "0.00" and "0.000" all qualify. */
function isZeroWeight(pct: string): boolean {
  if (!isDecimalString(pct)) return false;
  return parseDecimalAmount(pct, decimalScale(pct)) === 0n;
}

/**
 * A holding's display name. Providers report an unnamed market by its address,
 * which is shortened the way SDP shows any address; callers keep the full
 * string reachable when the two differ.
 *
 * @param marketName - The provider's holding name.
 * @returns The name, or the shortened address.
 */
export function strategyHoldingName(marketName: string): string {
  if (!BASE58_ADDRESS_PATTERN.test(marketName)) return marketName;
  return truncateMiddle(marketName, 6, 4);
}

/**
 * Holdings heaviest first. Rows whose weight cannot be read sort last, keeping
 * the provider's order among themselves.
 *
 * @param allocations - The snapshot's holdings, never reordered in place.
 * @returns A sorted copy.
 */
export function strategyHoldingsByWeight(
  allocations: readonly StrategyHolding[]
): StrategyHolding[] {
  // The sort is stable, so ties keep the provider's order.
  return allocations.slice().sort((left, right) => {
    const leftWeight = Number(left.actualPct);
    const rightWeight = Number(right.actualPct);
    const leftComparable = Number.isFinite(leftWeight);
    const rightComparable = Number.isFinite(rightWeight);
    if (leftComparable && rightComparable && leftWeight !== rightWeight) {
      return rightWeight - leftWeight;
    }
    if (leftComparable !== rightComparable) return leftComparable ? -1 : 1;
    return 0;
  });
}

/**
 * The rows the composition tab lists: holdings heaviest first, then the
 * unallocated share. A weight of exactly zero says nothing about where the
 * capital is, so it is left out; an unreadable weight stays, shown as "—".
 *
 * @param composition - The snapshot discovery attached to the strategy.
 * @returns The rows to render; empty when the snapshot names no capital.
 */
export function strategyCompositionRows(
  composition: EarnVaultComposition
): StrategyCompositionRow[] {
  const rows: StrategyCompositionRow[] = strategyHoldingsByWeight(composition.allocations)
    .filter((holding) => !isZeroWeight(holding.actualPct))
    .map((holding) => ({
      kind: "holding",
      reserve: holding.reserve,
      marketName: holding.marketName,
      pct: holding.actualPct,
    }));
  if (!isZeroWeight(composition.unallocated.pct)) {
    rows.push({ kind: "unallocated", pct: composition.unallocated.pct });
  }
  return rows;
}
