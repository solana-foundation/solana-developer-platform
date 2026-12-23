import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { isIntlDecimalLiteral } from "@/lib/token-amount-format";
import { formatReviewTokenQuantity, formatUsd, tokenSymbol } from "./earn-format";
import { isWellKnownUsdStableMint } from "./holdings/holdings-allocation";

/** The figure and supporting lines in a Strategies or Activity row. */
export interface EarnAmountDisplay {
  figure: string;
  note?: string;
  /** The token amount for screen readers when the row already shows a USDC mark. */
  spokenNote?: string;
}

/** The row's token mark, if any, and the viewer's language. */
export interface EarnAmountContext {
  markMint: string | undefined;
  locale: string;
  t: (key: MessageKey, values?: TranslationValues) => string;
}

/**
 * Only a known USD stablecoin mint counts at face value. Name the token below
 * the dollars unless the row already shows the matching USDC mark.
 */
export function earnTokenAmount(
  amount: { mint: string; value: string | undefined },
  { locale, markMint, t }: EarnAmountContext,
  {
    certainty,
    sign = "",
    formatUnpriced,
  }: {
    certainty?: string;
    sign?: string;
    /** A movement can name a requested intermediate token outside the catalogue. */
    formatUnpriced?: () => string;
  } = {}
): EarnAmountDisplay {
  const { mint, value } = amount;
  if (value === undefined || !isIntlDecimalLiteral(value)) return { figure: "—" };
  const tokens = () => formatReviewTokenQuantity({ mint, value }, locale);
  const note = (line: string) => (certainty === undefined ? line : `${certainty}\n${line}`);
  if (!isWellKnownUsdStableMint(mint)) {
    return {
      figure: formatUnpriced?.() ?? tokens(),
      note: note(t("DashboardEarn.activity.noUsdPrice")),
    };
  }
  const figure = `${sign}${formatUsd(value, locale)}`;
  if (mint === markMint && tokenSymbol(mint) === "USDC") {
    return { figure, note: certainty, spokenNote: tokens() };
  }
  return { figure, note: note(tokens()) };
}
