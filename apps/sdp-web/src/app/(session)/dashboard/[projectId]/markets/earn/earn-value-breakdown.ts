import { decimalScale, formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import { isPositiveDecimal, sortByOptionalDecimal } from "./earn-decimal";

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

type ReadableBreakdownItem = EarnBreakdownItem & { value: string };

type EarnBreakdownSlice = ReadableBreakdownItem & {
  units: bigint;
  key: string;
  color: string;
  other: boolean;
};

function hasPositiveValue(item: EarnBreakdownItem): item is ReadableBreakdownItem {
  return item.value !== undefined && isPositiveDecimal(item.value);
}

/** Four named slices, an optional Other slice, then legend rows with no slice. */
export function earnValueBreakdown(items: readonly EarnBreakdownItem[]) {
  const readable = sortByOptionalDecimal(
    items.filter(hasPositiveValue),
    (item) => item.value,
    "descending"
  );
  const scale = readable.reduce((max, item) => Math.max(max, decimalScale(item.value)), 0);
  const slices = SERIES_COLORS.flatMap<EarnBreakdownSlice>((color, index) => {
    const item = readable[index];
    if (item === undefined) return [];
    return [
      {
        ...item,
        key: `item:${item.id}`,
        units: parseDecimalAmount(item.value, scale),
        color,
        other: false,
      },
    ];
  });
  const rest = readable.slice(SERIES_COLORS.length);
  if (rest.length > 0) {
    const units = rest.reduce((total, item) => total + parseDecimalAmount(item.value, scale), 0n);
    slices.push({
      id: "other",
      key: "group:other",
      name: "",
      value: formatDecimalAmount(units, scale),
      units,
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
  const remainderOrder = [...shares].sort(
    (left, right) =>
      Number(right.remainder > left.remainder) - Number(left.remainder > right.remainder)
  );
  for (const slice of remainderOrder.slice(0, Number(DISPLAY_UNITS) - assigned)) {
    slice.tenths += 1;
  }

  return {
    slices: shares,
    withoutSlice: items.filter((item) => !hasPositiveValue(item)),
  };
}
