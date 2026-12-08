import { decimalScale, parseDecimalAmount } from "@sdp/solana/amount";
import { isPositiveDecimal, sortByOptionalDecimal, sumDecimalStrings } from "./earn-decimal";

export interface EarnBreakdownItem {
  id: string;
  name: string;
  value: string | undefined;
}

const SERIES_COLORS = [
  "var(--sdp-series-1)",
  "var(--sdp-series-2)",
  "var(--sdp-series-3)",
  "var(--sdp-series-4)",
] as const;
const OTHER_COLOR = "var(--border-m)";
const DISPLAY_UNITS = 1000n;
const RING_UNITS = 1000000n;

/** Four named slices, an optional Other slice, then legend rows with no slice. */
export function earnValueBreakdown(items: readonly EarnBreakdownItem[]) {
  const withValue = sortByOptionalDecimal(
    items.filter((item) => item.value !== undefined && isPositiveDecimal(item.value)),
    (item) => item.value,
    "descending"
  );
  const first = withValue.slice(0, SERIES_COLORS.length);
  const rest = withValue.slice(SERIES_COLORS.length);
  const scale = withValue.reduce((max, item) => Math.max(max, decimalScale(item.value ?? "0")), 0);
  const slices: (EarnBreakdownItem & {
    units: bigint;
    key: string;
    color: string;
    other: boolean;
  })[] = first.map((item, index) => ({
    ...item,
    key: `item:${item.id}`,
    units: parseDecimalAmount(item.value ?? "0", scale),
    color: SERIES_COLORS[index] ?? OTHER_COLOR,
    other: false,
  }));
  if (rest.length > 0) {
    const value = sumDecimalStrings(rest.map((item) => item.value ?? "0")) ?? "0";
    slices.push({
      id: "other",
      key: "group:other",
      name: "",
      value,
      units: parseDecimalAmount(value, scale),
      color: OTHER_COLOR,
      other: true,
    });
  }

  const total = slices.reduce((sum, slice) => sum + slice.units, 0n);
  let cumulative = 0n;
  const shares = slices.map((slice) => {
    const start = Number((cumulative * RING_UNITS) / total) / Number(RING_UNITS);
    cumulative += slice.units;
    const end = Number((cumulative * RING_UNITS) / total) / Number(RING_UNITS);
    const display = slice.units * DISPLAY_UNITS;
    return {
      ...slice,
      start,
      end,
      tenths: Number(display / total),
      remainder: display % total,
    };
  });

  // Give the unassigned tenths to the largest remainders so the legend adds to 100.0%.
  const assigned = shares.reduce((sum, slice) => sum + slice.tenths, 0);
  const remainderOrder = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? 0 : a.remainder < b.remainder ? 1 : -1
  );
  for (const slice of remainderOrder.slice(0, Number(DISPLAY_UNITS) - assigned)) {
    slice.tenths += 1;
  }

  return {
    slices: shares,
    withoutSlice: items.filter(
      (item) => item.value === undefined || !isPositiveDecimal(item.value)
    ),
  };
}
