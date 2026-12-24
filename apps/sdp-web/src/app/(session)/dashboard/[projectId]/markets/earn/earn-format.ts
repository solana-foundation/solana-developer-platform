import { isDecimalString } from "@sdp/solana/amount";
import type { EarnStrategy } from "@sdp/types/earn";
import {
  EARN_COMPOSITION_STALE_MINUTES,
  earnCompositionPercentageSchema,
} from "@sdp/types/earn-composition";
import type { OperationIntent, OperationStatus } from "@sdp/types/operations";
import type { EarnProviderId } from "@sdp/types/provider-access";
import {
  isWellKnownUsdStableMint,
  SOLANA_CLUSTER_LABELS,
  WELL_KNOWN_TOKEN_BY_MINT,
} from "@sdp/types/well-known-tokens";
import type { StatusTone } from "@sdp/ui/status-text";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import {
  formatExactAmount,
  formatListTokenAmount,
  formatReviewTokenAmount,
  isIntlDecimalLiteral,
} from "@/lib/token-amount-format";
import { compareUnsignedDecimals } from "./earn-decimal";
import {
  type EarnVaultDepositAvailability,
  earnVaultDepositOnlyEnvironment,
} from "./earn-deposit-availability";
import type { EarnUnit, EarnUnitTotal } from "./earn-unit";
import { strategyDetailsCopy } from "./strategy-details-copy";

/**
 * Pure display formatters shared by every Earn surface.
 *
 * All money on the live wire is a decimal STRING and never passes through a
 * JavaScript `number`. `Intl.NumberFormat.prototype.format` accepts one
 * directly (ES2023) and formats it exactly, so a balance past 2^53 still
 * renders every digit it was given — which is why there is no `Number()` cast
 * and no hand-rolled digit grouping here.
 *
 * `roundingMode: "trunc"` is deliberate: these figures are balances and
 * ceilings, so rounding the last visible digit UP would display an amount the
 * provider will then refuse.
 *
 * Every formatter takes the caller's `locale`, matching `formatProviderApy` —
 * digit grouping, the decimal separator and the dollar sign's place are locale
 * facts, not en-US constants. A USD stablecoin reads in dollars, by its mint and
 * at face value (`formatEarnAmount`); any other token keeps its own units, since
 * SDP records no price for it. Digits follow the dashboard-wide rules in
 * `@/lib/token-amount-format` (`AmountPrecision`).
 */

/**
 * Which dashboard-wide amount rule applies: two places where an amount is displayed, more detail
 * on a screen that approves moving money, or every digit, as a fee, a rate and a hint need.
 */
export type AmountPrecision = "display" | "review" | "exact";

const AMOUNT_FORMATS = {
  display: formatListTokenAmount,
  review: formatReviewTokenAmount,
  exact: formatExactAmount,
} as const satisfies Record<AmountPrecision, typeof formatListTokenAmount>;

/** A wire amount's sign and digits, undefined unless it is a decimal. Zero carries no sign. */
function signedDigits(value: string | undefined) {
  if (value === undefined) return undefined;
  const digits = value.startsWith("-") ? value.slice(1) : value;
  if (!isIntlDecimalLiteral(digits)) return undefined;
  if (!/[1-9]/.test(digits)) return { sign: "", digits };
  return { sign: digits === value ? "+" : "−", digits };
}

/**
 * An amount as Earn writes one: a USD stablecoin in dollars, any other token in its own units.
 * `formatTickerAmount` names the stablecoin too, where nothing beside the amount does.
 *
 * @param value - The decimal amount, negative where the figure can be, undefined while unknown.
 * @param unit - What it counts in.
 * @param locale - The viewer's locale.
 * @param precision - The digits it shows.
 * @returns The amount as it reads, with a dash for its digits while unknown.
 *
 * @example
 * ```ts
 * formatEarnAmount("24180", { mint: USDC_MINT }, "en-US"); // "$24,180.00"
 * formatEarnAmount("12", { mint: USDY_MINT }, "en-US"); // "12.00 USDY"
 * ```
 */
export function formatEarnAmount(
  value: string | undefined,
  unit: EarnUnit,
  locale: string,
  precision: AmountPrecision = "display"
): string {
  const amount = signedDigits(value);
  const minus = amount?.sign === "−" ? amount.sign : "";
  if (unit === "USD" || isWellKnownUsdStableMint(unit.mint)) {
    return `${minus}${formatUsd(amount?.digits, locale, precision)}`;
  }
  return `${minus}${AMOUNT_FORMATS[precision](amount?.digits, locale, tokenSymbol(unit.mint))}`;
}

/**
 * An amount that names its token, for a line with no token mark: a USD stablecoin in dollars with
 * its ticker, any other token in its own units.
 *
 * @param amount - The token's mint and its decimal amount.
 * @param locale - The viewer's locale.
 * @param precision - The digits it shows.
 * @returns The amount as it reads.
 *
 * @example
 * ```ts
 * formatTickerAmount({ mint: USDC_MINT, value: "24180" }, "en-US"); // "$24,180.00 USDC"
 * formatTickerAmount({ mint: USDY_MINT, value: "12" }, "en-US"); // "12.00 USDY"
 * ```
 */
export function formatTickerAmount(
  amount: { readonly mint: string; readonly value: string },
  locale: string,
  precision: AmountPrecision = "display"
): string {
  const figure = formatEarnAmount(amount.value, amount, locale, precision);
  return isWellKnownUsdStableMint(amount.mint) ? `${figure} ${tokenSymbol(amount.mint)}` : figure;
}

/** Parts as one line that never breaks inside a part, only at the separator's own space. */
function joinWhole(parts: readonly string[], separator: string): string {
  return parts.map((part) => part.replaceAll(" ", "\u00a0")).join(separator);
}

/** Amounts as one phrase, which a narrow line breaks only between them. */
export function joinAmounts(amounts: readonly string[]): string {
  return joinWhole(amounts, ", ");
}

/**
 * Totals in several units as one phrase (`joinAmounts`).
 *
 * @param totals - The totals (`sumByUnit`).
 * @param locale - The viewer's locale.
 * @returns The phrase, "$3.00, 2.00 SOL", empty without totals.
 */
export function formatEarnAmounts(totals: readonly EarnUnitTotal[], locale: string): string {
  return joinAmounts(totals.map(({ unit, value }) => formatEarnAmount(value, unit, locale)));
}

/** A percent-unit weight ("23.94" = 23.94%) as a locale percent string, for the strategy
 * details' composition tab. A live weight too small for one decimal would print as "0.0%"
 * and read as nothing, so it is shown as "<0.1%" instead; a weight that IS nothing never
 * reaches here (see `strategyCompositionRows`).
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

/**
 * How current a composition snapshot is, named so its message can be selected
 * with a switch. Shared by every composition tab so the surfaces judge
 * staleness alike: `unknown` when there is no snapshot yet or the viewer's
 * clock has not ticked, `stale` past the shared two-interval threshold,
 * `fresh` otherwise.
 */
export type CompositionFreshness =
  | { state: "unknown" }
  | { state: "stale"; ageMinutes: number }
  | { state: "fresh" };

export function compositionFreshness(
  fetchedAt: string | undefined,
  now: number | null
): CompositionFreshness {
  if (fetchedAt === undefined || now === null) return { state: "unknown" };
  const ageMinutes = Math.max(0, Math.ceil((now - Date.parse(fetchedAt)) / 60_000));
  if (!Number.isFinite(ageMinutes)) return { state: "unknown" };
  if (ageMinutes > EARN_COMPOSITION_STALE_MINUTES) return { state: "stale", ageMinutes };
  return { state: "fresh" };
}

/** Dollars, for the formatters that write a currency as the viewer's locale does. */
const US_DOLLARS = { currency: "USD" } as const;

/**
 * The dollar sign as the viewer's locale writes it, for a field that takes the digits alone.
 *
 * @param locale - The viewer's locale.
 * @returns The sign: "$" in English, "US$" in Spanish.
 */
export function dollarSign(locale: string): string {
  const sign = new Intl.NumberFormat(locale, { style: "currency", ...US_DOLLARS })
    .formatToParts(0)
    .find(({ type }) => type === "currency");
  if (!sign) throw new Error(`No dollar sign for locale ${locale}`);
  return sign.value;
}

/**
 * A dollar figure, to the cent unless its precision says otherwise: provider USD fields (TVL,
 * fees, ceilings) and totals summed across USD-stable tokens. The locale places the sign, as in
 * Payments ("$1,250.00", "1250,00 US$"). Truncates like the rest of this module so a balance never
 * rounds UP; a value above zero but under a cent renders "<$0.01" instead of the "$0.00" truncation
 * would print, so a real fee or balance never reads as nothing.
 */
export function formatUsd(
  value: string | undefined,
  locale: string,
  precision: AmountPrecision = "display"
): string {
  if (value === undefined || !isIntlDecimalLiteral(value)) return "—";
  return AMOUNT_FORMATS[precision](value, locale, US_DOLLARS);
}

/**
 * Earnings to date, signed for a gain as well as a fall. A change too small to show reads as about
 * zero, and `exact` keeps its sign and every digit for the hint.
 *
 * @param value - The signed decimal amount, undefined while unknown.
 * @param unit - What it counts in, undefined while its holdings share no unit.
 * @param locale - The viewer's locale.
 * @returns Both figures, or undefined when the earnings can't be stated.
 *
 * @example
 * ```ts
 * formatEarnings("-0.002", "USD", "en-US"); // { display: "≈$0.00", exact: "−$0.002" }
 * ```
 */
export function formatEarnings(
  value: string | undefined,
  unit: EarnUnit | undefined,
  locale: string
): { display: string; exact: string } | undefined {
  const amount = signedDigits(value);
  if (!amount || unit === undefined) return undefined;
  const { sign, digits } = amount;
  const shown = formatEarnAmount(digits, unit, locale);
  return {
    display: shown.startsWith("<") ? `≈${formatEarnAmount("0", unit, locale)}` : `${sign}${shown}`,
    exact: `${sign}${formatEarnAmount(digits, unit, locale, "exact")}`,
  };
}

/**
 * A provider-reported dollar total in compact notation ("$32M", "$1.23B"), where cents and whole
 * dollars are noise. It truncates like every Earn figure, so it never overstates.
 *
 * @param value - The total as a decimal string, or undefined when the provider reports none.
 * @param locale - The viewer's locale.
 * @returns The compact figure, or "—" when the total is unknown.
 */
export function formatCompactUsd(value: string | undefined, locale: string): string {
  if (value === undefined || !isIntlDecimalLiteral(value)) return "—";
  return new Intl.NumberFormat(locale, {
    style: "currency",
    ...US_DOLLARS,
    notation: "compact",
    maximumSignificantDigits: 3,
    roundingMode: "trunc",
  }).format(value);
}

/**
 * How each operation status reads, in the design system's status tones. A prepared operation
 * still waits on the user's decision, so it reads as plain text.
 */
export const EARN_OPERATION_STATUS_TONE = {
  prepared: null,
  queued: "progress",
  awaiting_signature: "progress",
  submitted: "progress",
  settling: "progress",
  completed: "positive",
  failed: "critical",
  cancelled: "neutral",
} as const satisfies Record<OperationStatus, StatusTone | null>;

/** The parts of a table row's detail line, joined by the design's middle dot. */
export function earnDetailLine(parts: readonly string[]): string {
  return parts.join(" · ");
}

/** `earnDetailLine` with each part kept whole: a narrow line breaks only after a dot. */
export function earnUnbrokenDetailLine(parts: readonly string[]): string {
  return joinWhole(parts, "\u00a0· ");
}

export function tokenSymbol(mint: string): string {
  return WELL_KNOWN_TOKEN_BY_MINT.get(mint)?.symbol ?? truncateMiddle(mint, 4, 4);
}

export function shortenMarketAddress(value: string): string {
  return value.length <= 16 ? value : truncateMiddle(value, 6, 6);
}

/**
 * A vault position's display name: the label the provider gave it, or the
 * shortened provider reference when it arrives unnamed. One rule for every
 * surface that names a position.
 */
export function positionDisplayName(position: {
  label: string;
  providerReference: string;
}): string {
  return position.label || shortenMarketAddress(position.providerReference);
}

/** An amount in a unit the copy names, such as shares. A token's amount is `formatEarnAmount`. */
export function formatTokenQuantity(
  value: string | undefined,
  locale: string,
  symbol: string,
  precision: AmountPrecision = "display"
): string {
  if (value === undefined || !isIntlDecimalLiteral(value)) return "—";
  return AMOUNT_FORMATS[precision](value, locale, symbol);
}

/**
 * A network fee with every digit and its token's symbol: a fee sits far below the hundredth a
 * token amount shows, so two places would read it as "<0.01".
 */
export function formatFeeTokenQuantity(
  amount: { mint: string; value: string },
  locale: string
): string {
  return formatTickerAmount(amount, locale, "exact");
}

/**
 * A share count with its unit, singular for exactly one. A strategy's share token carries no
 * symbol of its own, so shares read as shares rather than a shortened mint.
 *
 * @param value - The decimal share count.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @param precision - The display rule, or the review rule on a review screen.
 * @returns The count with its unit.
 */
export function formatShareAmount(
  value: string,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string,
  precision: AmountPrecision = "display"
): string {
  const unit =
    compareUnsignedDecimals(value, "1") === 0
      ? "DashboardEarn.core.shareUnitOne"
      : "DashboardEarn.core.shareUnit";
  return formatTokenQuantity(value, locale, t(unit), precision);
}

/**
 * A withdrawal's amount asked in a token, as its section counts it: the par intermediate as wYLDS,
 * which the token list doesn't name, a USD stablecoin in dollars with its ticker, any other token
 * in its own units.
 *
 * @param amount - The intent's token or intermediate amount.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @param precision - The digits it shows.
 * @returns The amount with its unit.
 */
export function formatAskedWithdrawal(
  amount: {
    readonly kind: "token" | "intermediate";
    readonly mint: string;
    readonly value: string;
  },
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string,
  precision: AmountPrecision = "display"
): string {
  if (amount.kind === "token") return formatTickerAmount(amount, locale, precision);
  const unit = t("DashboardEarn.parRedemption.intermediateUnit");
  return formatTokenQuantity(amount.value, locale, unit, precision);
}

/**
 * An amount on a review screen, by the review rule. It names the unit the button sends: shares as
 * shares, a token by its ticker.
 *
 * @param amount - The quoted mint and decimal value.
 * @param shareMint - The strategy's share mint, when the caller knows it.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The amount as a review row or a route card shows it.
 */
export function formatReviewAmount(
  amount: { mint: string; value: string },
  shareMint: string | undefined,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  return amount.mint === shareMint
    ? formatShareAmount(amount.value, locale, t, "review")
    : formatTickerAmount(amount, locale, "review");
}

/**
 * The amount an operation's intent asks to move: the deposit, or the withdrawal as requested.
 *
 * @param intent - The operation's intent.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The requested amount as Earn surfaces name it.
 */
export function formatIntentAmount(
  intent: OperationIntent,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string,
  precision: AmountPrecision = "display"
): string {
  if (intent.kind === "earn.deposit") return formatTickerAmount(intent.amount, locale, precision);
  const { amount } = intent;
  switch (amount.kind) {
    case "all":
      return t("DashboardEarn.core.allHoldings");
    case "shares":
      return formatShareAmount(amount.value, locale, t, precision);
    case "token":
    case "intermediate":
      return formatAskedWithdrawal(amount, locale, t, precision);
    default: {
      const unknownAmount: never = amount;
      throw new Error(`Unknown withdrawal amount: ${JSON.stringify(unknownAmount)}`);
    }
  }
}

/** APY is a decimal rate (`0.062` = 6.2%); absent and malformed values stay unavailable. */
export function formatProviderApy(value: string | undefined, locale: string): string {
  if (value === undefined || !isDecimalString(value)) return "—";
  const rate = Number(value);
  if (!Number.isFinite(rate)) return "—";
  return new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  }).format(rate);
}

/** A rate in basis points as a percentage: 25 is "0.25%". */
export function formatBasisPoints(bps: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(
    bps / 10_000
  );
}

/** Turn a provider duration into one short, human unit for product copy. */
export function formatDurationSeconds(seconds: number, locale: string): string | undefined {
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;

  const units =
    seconds < 60
      ? ({ divisor: 1, unit: "second" } as const)
      : seconds < 3_600
        ? ({ divisor: 60, unit: "minute" } as const)
        : seconds < 86_400
          ? ({ divisor: 3_600, unit: "hour" } as const)
          : ({ divisor: 86_400, unit: "day" } as const);

  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
    style: "unit",
    unit: units.unit,
    unitDisplay: "long",
  }).format(seconds / units.divisor);
}

/**
 * Display labels for vault-infra provider ids. Exhaustive over the registry so
 * a newly registered provider must state its label, but `strategy.provider` is
 * an open read-model string, so an unknown id renders as-is rather than being
 * hidden or renamed.
 */
const EARN_PROVIDER_LABELS = {
  kamino: "Kamino",
  hastra: "Hastra / Figure",
  jupiter_lend: "Jupiter Lend",
  ondo: "Ondo",
  perena: "Perena",
  upshift: "Upshift",
  veda: "Veda",
  wisdomtree: "WisdomTree",
  plume: "Plume",
} as const satisfies Record<EarnProviderId, string>;

export function earnProviderLabel(provider: string): string {
  return Object.hasOwn(EARN_PROVIDER_LABELS, provider)
    ? EARN_PROVIDER_LABELS[provider as EarnProviderId]
    : provider;
}

/**
 * Display labels for the curator ids providers report (`riskMetadata.curator`). A Map, since the
 * id is open wire data and a prototype key like "toString" must not resolve.
 */
const EARN_CURATOR_LABELS: ReadonlyMap<string, string> = new Map([
  ["hastra", "Hastra"],
  ["jupiter", "Jupiter"],
  ["ondo", "Ondo"],
  ["plume", "Plume"],
  ["wisdomtree", "WisdomTree"],
]);

/**
 * A strategy's curator as a viewer reads it.
 *
 * @param curator - The curator id the provider reports.
 * @returns Its label, or the id as supplied when no label is known.
 */
export function earnCuratorLabel(curator: string): string {
  return EARN_CURATOR_LABELS.get(curator) ?? curator;
}

/**
 * Liquidity term for a catalogue row. `liquidityTerm` is typed closed but the
 * read model is open wire data, so a value outside the vocabulary returns
 * undefined and the caller renders its placeholder: a term is never invented.
 * A delayed row without a usable day count still says "Delayed"; the day count
 * renders only when it is a positive integer. Where the provider's copy says the
 * count is a share lock after a deposit (`shareLock`, Veda's), it reads as that
 * lock, never as T+N, which would say when a withdrawal pays.
 */
export function earnStrategyLiquidityLabel(
  strategy: EarnStrategy,
  t: (key: MessageKey, values?: TranslationValues) => string
): string | undefined {
  if (strategy.liquidityTerm === "instant") return t("DashboardMarkets.liquidity.instant");
  if (strategy.liquidityTerm !== "delayed") return undefined;
  const days = strategy.redemptionDelayDays;
  if (days === undefined || !Number.isInteger(days) || days <= 0) {
    return t("DashboardMarkets.liquidity.delayed");
  }
  if (strategyDetailsCopy(strategy.provider).shareLock) {
    return days === 1
      ? t("DashboardMarkets.liquidity.shareLockDay")
      : t("DashboardMarkets.liquidity.shareLockDays", { days });
  }
  return days === 1
    ? t("DashboardMarkets.liquidity.delayedDay")
    : t("DashboardMarkets.liquidity.delayedDays", { days });
}

/**
 * Label keys per availability verdict, plus `production_only`: the
 * `environment_unavailable` verdict is about the CURRENT project, so the label
 * names the other side. Providers that deposit only in production (Jupiter
 * Lend, Ondo) read "Production only"; the sandbox-era providers keep
 * "Sandbox only".
 */
export type EarnDepositAvailabilityLabels = Readonly<
  Record<EarnVaultDepositAvailability | "production_only", MessageKey>
>;

/**
 * Why a strategy takes no deposit here, in a sentence: the reason under the Embed picker and in
 * a strategy record's state band.
 */
export const EARN_DEPOSIT_AVAILABILITY_HINTS = {
  available: "DashboardMarkets.treasury.deposit",
  cluster_unavailable: "DashboardMarkets.embeddedYield.unavailableClusterDescription",
  strategy_unavailable: "DashboardMarkets.embeddedYield.unavailableStrategyDescription",
  environment_unavailable: "DashboardMarkets.embeddedYield.unavailableEnvironmentDescription",
  region_unavailable: "DashboardMarkets.embeddedYield.unavailableRegionDescription",
  access_unavailable: "DashboardMarkets.embeddedYield.unavailableAccessDescription",
  provider_not_configured: "DashboardMarkets.embeddedYield.unavailableNotConfiguredDescription",
  provider_disabled: "DashboardMarkets.embeddedYield.unavailableStrategyDescription",
  production_only: "DashboardMarkets.embeddedYield.unavailableEnvironmentProductionDescription",
} as const satisfies EarnDepositAvailabilityLabels;

/**
 * An availability verdict in the words of the labels given. Every label may name the strategy's
 * cluster or provider, so both are always passed.
 *
 * @param availability - The deposit verdict (`earnVaultDepositAvailability`).
 * @param labels - The words for each verdict.
 * @param strategy - The strategy the verdict is about.
 * @param t - The translator.
 * @returns The verdict as it reads.
 */
export function earnDepositAvailabilityLabel(
  availability: EarnVaultDepositAvailability,
  labels: EarnDepositAvailabilityLabels,
  strategy: Pick<EarnStrategy, "hostCluster" | "provider">,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  const values = {
    cluster: SOLANA_CLUSTER_LABELS[strategy.hostCluster],
    provider: earnProviderLabel(strategy.provider),
  };
  if (
    availability === "environment_unavailable" &&
    earnVaultDepositOnlyEnvironment(strategy.provider) === "production"
  ) {
    return t(labels.production_only, values);
  }
  return t(labels[availability], values);
}
