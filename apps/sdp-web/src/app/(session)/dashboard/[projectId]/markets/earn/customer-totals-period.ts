import { utcDaySchema } from "@sdp/types/timestamps";
import { z } from "zod";

const DAY_MS = 86_400_000;

/** In the order the picker offers them. The first is the default. */
export const CUSTOMER_PERIOD_PRESETS = ["30d", "90d", "all"] as const;

export type CustomerPeriodPreset = (typeof CUSTOMER_PERIOD_PRESETS)[number];

/** The days each preset covers, today included. */
const PRESET_DAYS = { "30d": 30, "90d": 90, all: null } as const satisfies Record<
  CustomerPeriodPreset,
  number | null
>;

/** The period the Customers totals cover. */
export interface CustomerPeriod {
  /** "custom" once the viewer picks a day. */
  preset: CustomerPeriodPreset | "custom";
  /** First and last UTC day as the date fields show them, "" for an open side. */
  from: string;
  to: string;
}

const pickedDays = z
  .object({ from: utcDaySchema.nullable(), to: utcDaySchema.nullable() })
  .refine(({ from, to }) => (from || to) && !(from && to && from > to));

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Reads the period from `?from=` and `?to=`. A preset is `from`'s name ("90d", "all"), so a
 * bookmark keeps meaning the last 90 days. Anything unreadable falls back to the last 30.
 *
 * @param from - The `from` param: a preset's name or a UTC day.
 * @param to - The `to` param: a UTC day.
 * @param now - The current time in milliseconds.
 * @returns The period.
 */
export function readCustomerPeriod(
  from: string | null,
  to: string | null,
  now: number
): CustomerPeriod {
  const named = CUSTOMER_PERIOD_PRESETS.find((preset) => preset === from);
  if (named === undefined) {
    const picked = pickedDays.safeParse({ from, to });
    if (picked.success) {
      return { preset: "custom", from: picked.data.from ?? "", to: picked.data.to ?? "" };
    }
  }
  const preset = named ?? CUSTOMER_PERIOD_PRESETS[0];
  const days = PRESET_DAYS[preset];
  return days === null
    ? { preset, from: "", to: "" }
    : { preset, from: utcDay(now - (days - 1) * DAY_MS), to: utcDay(now) };
}

/** What the API reads. A preset runs to now, so it names no last day. */
export function customerPeriodQuery({ preset, from, to }: CustomerPeriod): {
  from?: string;
  to?: string;
} {
  return { from: from || undefined, to: (preset === "custom" && to) || undefined };
}

/** The URL params of a preset. The default needs none. */
export function customerPresetParams(preset: CustomerPeriod["preset"]) {
  return { from: preset === CUSTOMER_PERIOD_PRESETS[0] ? null : preset, to: null };
}

/**
 * The URL params once the viewer picks a day, keeping the other day the fields show. A day past
 * the other one moves both to it, so the range is never backwards; clearing both is all time.
 *
 * @param period - The period on screen.
 * @param side - The field that changed.
 * @param day - Its new UTC day, or "" once cleared.
 * @returns The params to write.
 */
export function customerDayParams(period: CustomerPeriod, side: "from" | "to", day: string) {
  const days = { from: period.from, to: period.to, [side]: day };
  if (days.from && days.to && days.from > days.to) return { from: day, to: day };
  return days.from || days.to ? days : customerPresetParams("all");
}
