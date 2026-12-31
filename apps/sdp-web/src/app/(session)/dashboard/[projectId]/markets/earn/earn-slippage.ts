import { EARN_SWAP_MAX_SLIPPAGE_BPS } from "@sdp/types/earn";
import { z } from "zod";
import type { AppLocale } from "@/i18n/config";
import { readTypedNumber, writeTypedNumber } from "@/lib/typed-number";

/**
 * A slippage tolerance as an Earn section chooses it: one of a few presets, or a custom
 * percentage. Deposits and withdrawals take the same control, so nothing here knows which
 * direction it serves. Tolerances travel in basis points; only the field shows
 * percentages, and a percentage turns into basis points from its digits, never through a float.
 */

/** The tolerances one press sets, in basis points: 0.1%, 0.5% and 1%. */
export const EARN_SLIPPAGE_PRESETS_BPS = [10, 50, 100] as const;

/** The tolerances the API accepts on an Earn intent, in basis points, both ends included. */
export const EARN_SLIPPAGE_RANGE_BPS = { min: 0, max: EARN_SWAP_MAX_SLIPPAGE_BPS } as const;

/** The tolerances a control allows, in basis points, both ends included. */
export type EarnSlippageRange = { readonly min: number; readonly max: number };

/**
 * A tolerance as chosen: a preset's basis points, or a custom percentage exactly as typed, so the
 * field never rewrites what the user is entering.
 */
export const earnSlippageChoiceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("preset"), bps: z.number() }),
  z.object({ kind: z.literal("custom"), text: z.string() }),
]);

export type EarnSlippageChoice = z.infer<typeof earnSlippageChoiceSchema>;

/**
 * The choice a tolerance opens on: its preset when it is one, else Custom holding the same value.
 *
 * @param bps - The tolerance to start from, in basis points.
 * @param presets - The control's presets, in basis points.
 * @param locale - The viewer's locale.
 * @returns The opening choice.
 */
export function earnSlippageChoice(
  bps: number,
  presets: readonly number[],
  locale: AppLocale
): EarnSlippageChoice {
  return presets.includes(bps)
    ? { kind: "preset", bps }
    : { kind: "custom", text: bpsToPercentText(bps, locale) };
}

/**
 * A tolerance as the custom field writes it: 2 bps is "0.02", 50 is "0.5", 100 is "1", with a
 * comma where the viewer's language has a decimal comma.
 *
 * @param bps - Whole basis points.
 * @param locale - The viewer's locale.
 * @returns The percentage, without its sign.
 */
export function bpsToPercentText(bps: number, locale: AppLocale): string {
  const whole = Math.trunc(bps / 100);
  const fraction = bps % 100;
  if (fraction === 0) return String(whole);
  const percent = `${whole}.${String(fraction).padStart(2, "0").replace(/0$/, "")}`;
  return writeTypedNumber(percent, locale);
}

// Up to two decimals: a basis point is the finest tolerance the API takes.
const PERCENT = /^(\d{1,3})(?:\.(\d{1,2}))?$/;

/**
 * A typed percentage in basis points, read as the viewer's language writes it: "0.02" is 2, "0.5%"
 * is 50, ".5" and "5." read as written. Anything finer than a basis point, or not a percentage at
 * all, is no tolerance.
 *
 * @param text - The custom field's text.
 * @param locale - The viewer's locale.
 * @returns Whole basis points, or undefined.
 */
export function percentTextToBps(text: string, locale: AppLocale): number | undefined {
  const typed = readTypedNumber(text.trim().replace(/%$/, ""), locale);
  const match = typed.kind === "number" ? PERCENT.exec(typed.value) : null;
  if (match === null) return undefined;
  const [, whole = "", fraction = ""] = match;
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/**
 * The tolerance a choice names, when the range allows it.
 *
 * @param choice - The control's choice.
 * @param range - The tolerances allowed.
 * @param locale - The viewer's locale, which says how a custom text reads.
 * @returns Whole basis points, or undefined for a custom text that is no tolerance or lies
 *   outside the range.
 */
export function earnSlippageBps(
  choice: EarnSlippageChoice,
  range: EarnSlippageRange,
  locale: AppLocale
): number | undefined {
  const bps = choice.kind === "preset" ? choice.bps : percentTextToBps(choice.text, locale);
  if (bps === undefined || bps < range.min || bps > range.max) return undefined;
  return bps;
}

/** A missing policy takes no tolerance, even if an earlier quote allowed one. */
export function earnSlippageOf(
  defaultBps: number | undefined,
  chosen: EarnSlippageChoice | undefined,
  locale: AppLocale
) {
  if (defaultBps === undefined) return { choice: undefined, bps: undefined, invalid: false };
  const choice = chosen ?? earnSlippageChoice(defaultBps, EARN_SLIPPAGE_PRESETS_BPS, locale);
  const bps = earnSlippageBps(choice, EARN_SLIPPAGE_RANGE_BPS, locale);
  return { choice, bps, invalid: bps === undefined };
}
