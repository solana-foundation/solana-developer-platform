import { isWellKnownUsdStableMint } from "@sdp/types/well-known-tokens";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { isIntlDecimalLiteral } from "@/lib/token-amount-format";
import { earnUnbrokenDetailLine, formatEarnAmount, tokenSymbol } from "./earn-format";
import type { EarnUnit } from "./earn-unit";

/** An amount in a table row: the figure, and the line under it where there is more to say. */
export interface EarnAmountDisplay {
  figure: string;
  note?: string;
  /** For a screen reader alone: the token, where the row's mark shows it, or what a dash means. */
  spokenNote?: string;
}

/** The row's token mark, if any, and the viewer's language. */
export interface EarnAmountContext {
  markMint: string | undefined;
  locale: string;
  t: (key: MessageKey, values?: TranslationValues) => string;
}

/**
 * The line under a row's figure.
 *
 * @param parts - What it says, in order, an undefined part left out.
 * @returns The parts joined by a dot, or undefined when there are none.
 */
export function earnAmountNote(...parts: readonly (string | undefined)[]): string | undefined {
  return earnUnbrokenDetailLine(parts.filter((part) => part !== undefined)) || undefined;
}

/**
 * An amount as a table row states it. Dollars stand alone where the row's mark draws their token,
 * and name it under the figure where the mark draws another. A token with no dollar value keeps its
 * own units and says so.
 *
 * @param value - The decimal amount, undefined while unknown.
 * @param unit - What it counts in, undefined while its holdings share no unit.
 * @param context - The token the row's mark shows, the viewer's locale and the translator.
 * @param options - `certainty` qualifies the figure ("Estimate"); `sign` leads a proven movement.
 * @returns The figure and the line under it.
 */
export function earnRowAmount(
  value: string | undefined,
  unit: EarnUnit | undefined,
  { locale, markMint, t }: EarnAmountContext,
  { certainty, sign = "" }: { certainty?: string; sign?: string } = {}
): EarnAmountDisplay {
  if (value === undefined || unit === undefined || !isIntlDecimalLiteral(value)) {
    return { figure: "—" };
  }
  // Where the locale sets the dollar sign apart, a narrow cell may wrap it as it wraps a ticker.
  const figure = `${sign}${formatEarnAmount(value, unit, locale)}`.replace("\u00a0", " ");
  if (unit === "USD") return { figure, note: certainty };
  if (!isWellKnownUsdStableMint(unit.mint)) {
    return { figure, note: earnAmountNote(t("DashboardEarn.activity.noUsdPrice"), certainty) };
  }
  const token = tokenSymbol(unit.mint);
  return unit.mint === markMint
    ? { figure, note: certainty, spokenNote: token }
    : { figure, note: earnAmountNote(token, certainty) };
}

/**
 * A row's amount as one phrase, for a label that speaks for the whole row.
 *
 * @param amount - The amount as the row states it.
 * @returns The figure with its token, then the line under it: "$3,998.75 PYUSD, Estimate".
 */
export function earnAmountLabel({ figure, note, spokenNote }: EarnAmountDisplay): string {
  const amount = spokenNote ? `${figure} ${spokenNote}` : figure;
  return note ? `${amount}, ${note}` : amount;
}
