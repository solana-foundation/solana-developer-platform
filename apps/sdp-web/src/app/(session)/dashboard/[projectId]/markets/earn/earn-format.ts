import { decimalScale, isDecimalString } from "@sdp/solana/amount";
import type { EarnStrategy } from "@sdp/types/earn";
import {
  EARN_COMPOSITION_STALE_MINUTES,
  earnCompositionPercentageSchema,
} from "@sdp/types/earn-composition";
import type { OperationIntent, OperationStatus } from "@sdp/types/operations";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { SOLANA_CLUSTER_LABELS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import type { StatusTone } from "@sdp/ui/status-text";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { compareUnsignedDecimals, isPositiveDecimal } from "./earn-decimal";
import {
  type EarnVaultDepositAvailability,
  earnVaultDepositOnlyEnvironment,
} from "./earn-deposit-availability";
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
 * digit grouping and the decimal separator are locale facts, not en-US
 * constants.
 */
/**
 * `isDecimalString` restated as a type predicate: an unsigned decimal string is
 * exactly what `Intl`'s string overload takes, so this reaches the exact
 * formatter without an `as` cast.
 */
export function isIntlDecimalLiteral(value: string): value is Intl.StringNumericLiteral {
  return isDecimalString(value);
}

function formatDecimalString(
  value: string,
  locale: string,
  maximumFractionDigits: number,
  minimumFractionDigits: number,
  roundingMode: Intl.NumberFormatOptions["roundingMode"] = "trunc"
): string | undefined {
  if (!isIntlDecimalLiteral(value)) return undefined;
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits,
    minimumFractionDigits,
    roundingMode,
  }).format(value);
}

/** Display a provider amount without losing precision or inventing zero. */
export function formatProviderAmount(
  value: string | undefined,
  locale: string,
  symbol?: string,
  maximumFractionDigits = 6,
  minimumFractionDigits = 0,
  roundingMode?: Intl.NumberFormatOptions["roundingMode"]
): string {
  if (value === undefined) return "—";
  const amount = formatDecimalString(
    value,
    locale,
    maximumFractionDigits,
    minimumFractionDigits,
    roundingMode
  );
  if (amount === undefined) return "—";
  return symbol ? `${amount} ${symbol}` : amount;
}

/**
 * A token amount as Earn's records write one: two decimals and the ticker after it, never a
 * dollar sign. An amount above zero but under a hundredth reads "<0.01" rather than nothing.
 *
 * @param value - The unsigned decimal amount.
 * @param mint - The token's mint, which names its ticker.
 * @param locale - The viewer's locale.
 * @param bare - Leave the ticker off, where the line already names it.
 * @returns The amount as it reads.
 *
 * @example
 * ```ts
 * formatTickerAmount("24180", USDC_MINT, "en-US"); // "24,180.00 USDC"
 * ```
 */
export function formatTickerAmount(
  value: string,
  mint: string,
  locale: string,
  bare = false
): string {
  return formatAtPrecision(value, locale, bare ? undefined : tokenSymbol(mint), 2);
}

/**
 * Keep up to six places in the position detail. Cutting
 * 1.999999 down to 1.99 makes a tiny difference look like a whole cent.
 */
export function formatPositionAmount(
  value: string,
  mint: string,
  locale: string,
  bare = false
): string {
  return formatAtPrecision(value, locale, bare ? undefined : tokenSymbol(mint), 6);
}

function formatAtPrecision(
  value: string,
  locale: string,
  symbol: string | undefined,
  digits: 2 | 6
): string {
  const minimum = digits === 2 ? "0.01" : "0.000001";
  if (isPositiveDecimal(value) && compareUnsignedDecimals(value, minimum) === -1) {
    return `<${formatProviderAmount(minimum, locale, symbol, digits, 2)}`;
  }
  return formatProviderAmount(value, locale, symbol, digits, 2);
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

/**
 * A dollar figure, to the cent, everywhere in Earn: provider USD fields (TVL,
 * fees, ceilings), dollar totals summed across USD-stable tokens and, through
 * `formatTokenValue`, every USD-stable deposit-token amount. Truncates like the
 * rest of this module so a balance never rounds UP; a value above zero but
 * under a cent renders "<$0.01" instead of the "$0.00" truncation would print,
 * so a real fee or balance never reads as nothing.
 */
export function formatUsd(value: string | undefined, locale: string): string {
  if (value === undefined || !isIntlDecimalLiteral(value)) return "—";
  if (isBelowOneCent(value)) return `<$${formatDecimalString("0.01", locale, 2, 2) ?? "0.01"}`;
  const amount = formatDecimalString(value, locale, 2, 2);
  return amount === undefined ? "—" : `$${amount}`;
}

/** Keep the sign and every reported digit, including amounts below a cent. */
function signedAmount(value: string | undefined, locale: string) {
  if (value === undefined) return undefined;
  const magnitude = value.startsWith("-") ? value.slice(1) : value;
  if (!isDecimalString(magnitude)) return undefined;
  let sign = "";
  if (/[1-9]/.test(magnitude)) sign = value === magnitude ? "+" : "−";
  const scale = Math.max(2, decimalScale(magnitude));
  // Intl accepts up to 100 fraction digits.
  const exact =
    scale > 100 ? magnitude : formatProviderAmount(magnitude, locale, undefined, scale, 2);
  return { magnitude, sign, exact };
}

/** Both dollar summaries keep the exact signed amount in the info hint. */
export function formatNetEarningsUsd(value: string | undefined, locale: string) {
  const amount = signedAmount(value, locale);
  if (!amount) return undefined;
  const { magnitude, sign, exact } = amount;
  return {
    display: isBelowOneCent(magnitude)
      ? `≈${formatUsd("0", locale)}`
      : `${sign}${formatUsd(magnitude, locale)}`,
    exact: `${sign}$${exact}`,
  };
}

/** Both figures can be negative. Only earnings show a plus for gains. */
export function formatSignedPositionAmount(
  value: string | undefined,
  mint: string | undefined,
  locale: string,
  kind: "earnings" | "principal" = "earnings"
): string | undefined {
  if (mint === undefined) return undefined;
  const amount = signedAmount(value, locale);
  if (!amount) return undefined;
  const sign = kind === "principal" && amount.sign === "+" ? "" : amount.sign;
  return `${sign}${amount.exact} ${tokenSymbol(mint)}`;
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
    currency: "USD",
    notation: "compact",
    maximumSignificantDigits: 3,
    roundingMode: "trunc",
  }).format(value);
}

/** Above zero but under one cent: exactly what a two-decimal truncation prints as zero. */
function isBelowOneCent(value: string): boolean {
  const [whole = "", fraction = ""] = value.split(".");
  if (/[1-9]/.test(whole) || /[1-9]/.test(fraction.slice(0, 2))) return false;
  return /[1-9]/.test(fraction.slice(2));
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
  return parts.map((part) => part.replaceAll(" ", "\u00a0")).join("\u00a0· ");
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

export function formatTokenQuantity(
  value: string | undefined,
  locale: string,
  symbol: string
): string {
  return formatProviderAmount(value, locale, symbol, 6);
}

/** An operation's amount in its own mint, with the token's symbol, as a review states it. */
export function formatReviewTokenQuantity(
  amount: { mint: string; value: string },
  locale: string
): string {
  return formatTokenQuantity(amount.value, locale, tokenSymbol(amount.mint));
}

/**
 * A deposit-token amount for display: a position's `tokenValue`, a wallet's
 * balance in the deposit token, a withdrawal ceiling. A review states its
 * quotes as token quantities instead (`formatReviewAmount`). Every Earn
 * deposit token is a USD stablecoin (`EARN_DEPOSIT_TOKEN_SYMBOLS`), so a
 * USD-stable mint renders as dollars at par, to the cent. The `isUsdStable`
 * guard is what keeps that honest: any other mint renders as a token quantity
 * with its symbol rather than a wrong `$`, and an unresolved mint renders the
 * bare amount rather than guessing a unit. Par, not a price feed: a depeg is
 * not reflected, the same approximation the Strategies summary's deployed
 * total and the API's exposure caps make.
 */
export function formatTokenValue(
  value: string | undefined,
  tokenMint: string | undefined,
  locale: string
): string {
  if (tokenMint === undefined) return formatProviderAmount(value, locale);
  return WELL_KNOWN_TOKEN_BY_MINT.get(tokenMint)?.isUsdStable
    ? formatUsd(value, locale)
    : formatTokenQuantity(value, locale, tokenSymbol(tokenMint));
}

/**
 * A share count with its unit, singular for exactly one. A strategy's share token carries no
 * symbol of its own, so shares read as shares rather than a shortened mint.
 *
 * @param value - The decimal share count.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The count with its unit.
 */
export function formatShareAmount(
  value: string,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  const unit =
    compareUnsignedDecimals(value, "1") === 0
      ? "DashboardEarn.core.shareUnitOne"
      : "DashboardEarn.core.shareUnit";
  return formatTokenQuantity(value, locale, t(unit));
}

/**
 * A withdrawal's amount asked in a token, as its section counts it: the par intermediate as wYLDS,
 * which the token list doesn't name, any other mint by its symbol.
 *
 * @param amount - The intent's token or intermediate amount.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The amount with its unit.
 */
export function formatAskedWithdrawal(
  amount: {
    readonly kind: "token" | "intermediate";
    readonly mint: string;
    readonly value: string;
  },
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  const unit =
    amount.kind === "intermediate"
      ? t("DashboardEarn.parRedemption.intermediateUnit")
      : tokenSymbol(amount.mint);
  return formatTokenQuantity(amount.value, locale, unit);
}

/**
 * An amount in an operation's terms. A strategy's share token carries no symbol, so an amount in
 * the strategy's own share mint reads as shares; every other mint formats as itself, an unknown
 * one as its shortened address rather than a unit it might not be.
 *
 * @param amount - The quoted mint and decimal value.
 * @param shareMint - The strategy's share mint, when the caller knows it.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The amount as the activity list shows it, a USD stablecoin in dollars.
 */
export function formatOperationAmount(
  amount: { mint: string; value: string },
  shareMint: string | undefined,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  return amount.mint === shareMint
    ? formatShareAmount(amount.value, locale, t)
    : formatTokenValue(amount.value, amount.mint, locale);
}

/**
 * An amount in an operation's terms as a review states it, in the units of the button that sends
 * it: shares as shares, every other mint as a token quantity with its symbol. Never dollars to the
 * cent, which would hide a tolerance on a small amount (0.994999 USDC is not $0.99).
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
    ? formatShareAmount(amount.value, locale, t)
    : formatReviewTokenQuantity(amount, locale);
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
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  if (intent.kind === "earn.deposit") {
    return formatTokenValue(intent.amount.value, intent.amount.mint, locale);
  }
  const { amount } = intent;
  switch (amount.kind) {
    case "all":
      return t("DashboardEarn.core.allHoldings");
    case "shares":
      return formatShareAmount(amount.value, locale, t);
    case "token":
    case "intermediate":
      return formatTokenValue(amount.value, amount.mint, locale);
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

/** Format Unix epoch seconds only when JavaScript can represent the resulting date. */
export function formatEpochSeconds(
  value: string | null | undefined,
  locale: string
): string | undefined {
  if (value === undefined || value === null || !/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds)) return undefined;
  const date = new Date(seconds * 1_000);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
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
