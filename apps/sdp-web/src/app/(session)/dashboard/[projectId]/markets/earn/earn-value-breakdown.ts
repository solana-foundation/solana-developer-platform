import { decimalScale, formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import { isPositiveDecimal, sortByOptionalDecimal } from "./earn-decimal";

/**
 * An item's dollar value: read, unread, or none for an item in another currency, which stays
 * outside the dollar total. While any item is unread the total is unknown, so there is no ring and
 * no share: every item reads its `absent` line or the view's word for unread.
 */
export type EarnBreakdownDollars =
  | {
      status: "read";
      value: string;
      /** The value counts USD stablecoins only; the item holds other currencies this leaves out. */
      leavesOut?: boolean;
    }
  | { status: "unread" }
  | { status: "none" };

export interface EarnBreakdownItem {
  id: string;
  name: string;
  /** Its dollar value; only a positive read one gets a slice. */
  dollars: EarnBreakdownDollars;
  /** The line under its name. */
  note?: string;
  /** What reads in its value's place when it has no slice; the view's word for unread otherwise. */
  absent?: string;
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

type ReadableBreakdownItem = EarnBreakdownItem & {
  dollars: Extract<EarnBreakdownDollars, { status: "read" }>;
};

type EarnBreakdownSlice = Omit<EarnBreakdownItem, "dollars"> & {
  /** Its dollar value. */
  value: string;
  units: bigint;
  key: string;
  color: string;
  /** How many items the Other slice groups; zero on a named slice. */
  grouped: number;
};

function hasPositiveValue(item: EarnBreakdownItem): item is ReadableBreakdownItem {
  return item.dollars.status === "read" && isPositiveDecimal(item.dollars.value);
}

/**
 * Four named slices, an optional Other slice, then legend rows with no slice. While an item is
 * unread there are no slices: a share of what was read would be a share of a short total.
 */
export function earnValueBreakdown(items: readonly EarnBreakdownItem[]) {
  const withheld = items.some((item) => item.dollars.status === "unread");
  const readable = withheld
    ? []
    : sortByOptionalDecimal(
        items.filter(hasPositiveValue),
        (item) => item.dollars.value,
        "descending"
      );
  const scale = readable.reduce((max, item) => Math.max(max, decimalScale(item.dollars.value)), 0);
  const slices = SERIES_COLORS.flatMap<EarnBreakdownSlice>((color, index) => {
    const item = readable[index];
    if (item === undefined) return [];
    return [
      {
        id: item.id,
        name: item.name,
        note: item.note,
        value: item.dollars.value,
        key: `item:${item.id}`,
        units: parseDecimalAmount(item.dollars.value, scale),
        color,
        grouped: 0,
      },
    ];
  });
  const rest = readable.slice(SERIES_COLORS.length);
  if (rest.length > 0) {
    const units = rest.reduce(
      (total, item) => total + parseDecimalAmount(item.dollars.value, scale),
      0n
    );
    slices.push({
      id: "other",
      key: "group:other",
      name: "",
      value: formatDecimalAmount(units, scale),
      units,
      color: OTHER_COLOR,
      grouped: rest.length,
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
    total: total === 0n ? undefined : formatDecimalAmount(total, scale),
    withoutSlice: withheld ? [...items] : items.filter((item) => !hasPositiveValue(item)),
    // Whether a counted item holds currencies this dollar total leaves out; the view says so.
    leavesOut: items.some(
      (item) => item.dollars.status === "read" && item.dollars.leavesOut === true
    ),
  };
}
