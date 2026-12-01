import { decimalScale, isDecimalString, parseDecimalAmount } from "@sdp/solana/amount";
import {
  type EarnVaultComposition,
  earnCompositionPercentageSchema,
} from "@sdp/types/earn-composition";
import { BASE58_ADDRESS_PATTERN } from "@/app/(session)/dashboard/[projectId]/markets/base58-address";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";

/**
 * Display helpers for the Treasury Solutions "Information" column. Pure and
 * directive-free so the workspace renders and the unit tests read the exact
 * same figures.
 *
 * Like `formatProviderApy`, the weight formatter deliberately takes ONE
 * `Number` on a percent for `Intl` percent output.
 */

/** One allocation row of the composition, as discovery returns it. */
type KaminoVaultAllocation = EarnVaultComposition["allocations"][number];

/**
 * A percent-unit weight ("23.94" = 23.94%) as a locale percent string. A live
 * weight too small for one decimal would print as "0.0%" and read as nothing,
 * so it is shown as "<0.1%" instead; a weight that IS nothing never reaches
 * here (see `kaminoDisclosureRows`).
 */
export function formatAllocationWeight(pct: string | undefined, locale: string): string {
  if (!earnCompositionPercentageSchema.safeParse(pct).success) return "—";
  const value = Number(pct);
  if (!Number.isFinite(value)) return "—";
  const formatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    minimumFractionDigits: 1,
    style: "percent",
  });
  if (value > 0 && value < 0.05) return `<${formatter.format(0.001)}`;
  return formatter.format(value / 100);
}

/** Exactly zero, decided on the decimal string: "0", "0.00" and "0.000" all qualify. */
function isZeroWeight(pct: string): boolean {
  if (!isDecimalString(pct)) return false;
  return parseDecimalAmount(pct, decimalScale(pct)) === 0n;
}

/**
 * The disclosure's label for a market. Kamino reports an unnamed market by its
 * address; that is shortened the way SDP shows any address, with the full
 * string kept in the cell's `title`.
 */
export function kaminoMarketLabel(marketName: string): string {
  if (!BASE58_ADDRESS_PATTERN.test(marketName)) return marketName;
  return truncateMiddle(marketName, 6, 4);
}

/**
 * Reserve rows for the disclosure, heaviest first. Rows whose
 * weight cannot be read sort last, preserving the provider's order among
 * themselves.
 */
export function kaminoAllocationsByWeight(
  allocations: readonly KaminoVaultAllocation[]
): KaminoVaultAllocation[] {
  // Copy first: the caller's array is never reordered in place. The sort is
  // stable, so ties keep the provider's order.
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

type KaminoDisclosureRow =
  | { kind: "market"; reserve: string; marketName: string; pct: string }
  | { kind: "idle"; pct: string };

/**
 * The rows the disclosure lists: markets holding capital, heaviest first, then
 * the idle share. A weight that is exactly zero says nothing about where the
 * vault's capital is, so it is left out (an unreadable weight stays, as "—").
 */
export function kaminoDisclosureRows(composition: EarnVaultComposition): KaminoDisclosureRow[] {
  const rows: KaminoDisclosureRow[] = kaminoAllocationsByWeight(composition.allocations)
    .filter((row) => !isZeroWeight(row.actualPct))
    .map((row) => ({
      kind: "market",
      reserve: row.reserve,
      marketName: row.marketName,
      pct: row.actualPct,
    }));
  if (!isZeroWeight(composition.unallocated.pct)) {
    rows.push({ kind: "idle", pct: composition.unallocated.pct });
  }
  return rows;
}

/** Whether the composition carries anything the disclosure can honestly show. */
export function hasKaminoAllocationContent(composition: EarnVaultComposition): boolean {
  return kaminoDisclosureRows(composition).length > 0;
}

/** Locale timestamp for the provider's `asOf` marker; undefined when unusable. */
export function formatKaminoAsOf(
  asOf: string | undefined,
  locale: string,
  timeZone: string
): string | undefined {
  if (!asOf) return undefined;
  const date = new Date(asOf);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}
