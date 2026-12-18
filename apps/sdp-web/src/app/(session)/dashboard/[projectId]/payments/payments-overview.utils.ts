import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import {
  PAYMENT_TRANSFER_STATUS_TONE,
  type PaymentTransferStatus,
  type PaymentTransferStatusTone,
  type PaymentTransferSummary as TransferRecord,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { SOL_DECIMALS, SOL_MINT, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import type { BadgeVariant } from "@sdp/ui/badge";
import { isAddress } from "@solana/kit";
import { toTitleCase } from "@/app/(session)/dashboard/[projectId]/activity-format-utils";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatExactAmount, formatListTokenAmount } from "@/lib/token-amount-format";
import type { PaymentsIssuedTokenSymbol } from "./payments-page.data";

type Translate = (key: MessageKey, values?: TranslationValues) => string;

function formatUiAmountFromRaw(amount: bigint, decimals: number): string {
  if (decimals <= 0) {
    return amount.toString();
  }

  const scale = BigInt(10) ** BigInt(decimals);
  const whole = amount / scale;
  const fraction = (amount % scale).toString().padStart(decimals, "0").replace(/0+$/, "");

  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * Whether `mint` is a well-known USD stablecoin. Matched by mint, never by symbol: anyone can
 * mint a token called "USDC".
 */
function isUsdStableMint(mint: string): boolean {
  return WELL_KNOWN_TOKEN_BY_MINT.get(mint.trim())?.isUsdStable === true;
}

function resolveFallbackUsdValue(balance: Pick<CustodyWalletTokenBalance, "mint" | "uiAmount">) {
  if (!isUsdStableMint(balance.mint)) {
    return null;
  }

  const uiAmount = Number(balance.uiAmount);
  return Number.isFinite(uiAmount) ? uiAmount : null;
}

export function resolveUsdBalanceValue(
  balance: Pick<CustodyWalletTokenBalance, "mint" | "uiAmount" | "usdValue">
): number | null {
  if (typeof balance.usdValue === "number" && Number.isFinite(balance.usdValue)) {
    return balance.usdValue;
  }

  return resolveFallbackUsdValue(balance);
}

/**
 * A mint's USD price from a balance read: the market price its row carried, or a dollar for a
 * well-known USD stablecoin, as its balance row is valued. Null when it has neither.
 */
export function resolveUsdUnitPrice(
  mint: string,
  balances: readonly CustodyWalletTokenBalance[]
): number | null {
  const normalizedMint = mint.trim();
  const usdPrice = balances.find((balance) => balance.mint.trim() === normalizedMint)?.usdPrice;
  if (typeof usdPrice === "number" && Number.isFinite(usdPrice)) {
    return usdPrice;
  }

  return isUsdStableMint(normalizedMint) ? 1 : null;
}

/**
 * Whether a balance row holds anything. A spent token account keeps its row at zero, and an
 * amount that will not parse cannot be ranked or summed, so neither is a holding.
 */
export function isHeldBalance(balance: Pick<CustodyWalletTokenBalance, "uiAmount">): boolean {
  const amount = Number(balance.uiAmount);
  return Number.isFinite(amount) && amount > 0;
}

export function isSolBalance(balance: Pick<CustodyWalletTokenBalance, "token" | "mint">): boolean {
  return balance.token.trim().toUpperCase() === "SOL" || balance.mint.trim() === SOL_MINT;
}

export function shortenAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/**
 * A balance row's token name as shown: a mint address standing in for a name is shortened, and a
 * real name is left whole for the row's `truncate` to clip at its width.
 */
export function balanceTokenLabel(name: string): string {
  return isAddress(name) ? shortenAddress(name) : name;
}

/**
 * Turns a transfer's `token` field into something displayable. The field holds a
 * mint address, so rendering it directly puts a 44-character base58 string in a
 * table cell. Every surface that shows a transfer token should go through here,
 * otherwise the same transfer reads as "USDC" on one screen and
 * "4zMMC9srt5…" on another.
 */
export function resolveTransferTokenLabel(
  token: string | null | undefined,
  /**
   * Symbols the caller has already resolved, keyed by mint. Surfaces that load
   * balances get this for free and can name tokens the catalogue has never
   * heard of; surfaces without it fall back to the shortened mint.
   */
  symbolsByMint?: Readonly<Record<string, string>>
): string | undefined {
  const trimmed = token?.trim();
  if (!trimmed) {
    return undefined;
  }

  const resolvedSymbol = symbolsByMint?.[trimmed]?.trim();
  if (resolvedSymbol && resolvedSymbol !== trimmed) {
    return resolvedSymbol;
  }

  const knownSymbol = WELL_KNOWN_TOKEN_BY_MINT.get(trimmed)?.symbol;
  if (knownSymbol) {
    return knownSymbol;
  }

  return trimmed.length > 10 ? shortenAddress(trimmed) : trimmed;
}

const TOKEN_AMOUNT_PATTERN = /^-?\d+(?:\.\d+)?$/;

/**
 * Formats a SOL amount (a network fee, a rent minimum) with locale-appropriate grouping and
 * decimal separators. Exact decimal strings keep every input digit, since these amounts sit far
 * below a hundredth; other numeric input falls back to standard number formatting. Every other
 * token amount uses `formatListTokenAmount`.
 *
 * @param value - The amount as a number or exact decimal string.
 * @param locale - Locale used for grouping and decimal separators.
 * @returns The locale-formatted amount.
 */
export function formatTokenAmount(value: number | string, locale?: string): string {
  const rawValue = String(value).trim();
  const formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 9 });
  if (TOKEN_AMOUNT_PATTERN.test(rawValue)) {
    const negative = rawValue.startsWith("-");
    const [whole, fraction] = (negative ? rawValue.slice(1) : rawValue).split(".");
    const sign = negative ? "-" : "";
    const groupedWhole = `${sign}${formatter.format(BigInt(whole))}`;
    if (fraction === undefined) {
      return groupedWhole;
    }
    const decimalPart = formatter.formatToParts(1.1).find((part) => part.type === "decimal");
    if (decimalPart === undefined) {
      throw new Error(`Locale ${locale} produced no decimal separator`);
    }
    return `${groupedWhole}${decimalPart.value}${fraction}`;
  }

  const numericValue = Number(rawValue);
  return Number.isFinite(numericValue) ? formatter.format(numericValue) : String(value);
}

export function formatLamportsAsSol(lamports: bigint, locale?: string): string {
  return `${formatTokenAmount(formatUiAmountFromRaw(lamports, SOL_DECIMALS), locale)} SOL`;
}

/**
 * Checks that a stored URL is safe to render as a link target: parseable and
 * http(s). `new URL` alone accepts `javascript:` and `data:` schemes, which
 * must never reach an href.
 *
 * @param value - The candidate URL.
 * @returns Whether the value parses as an http or https URL.
 */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export interface ResolvedTokenPresentation {
  /** Issued-token id (`tok_…`) when the mint belongs to a token issued on SDP. */
  tokenId: string | null;
  tokenName: string;
  /** Issuer-supplied metadata image, when the issued token declares one. */
  metadataImageUrl: string | null;
  mint: string;
  /** Whether the mint is in the verified well-known registry. */
  isWellKnown: boolean;
}

/**
 * Resolves a mint to the token identity the dashboard should present: the
 * well-known registry name when the mint is verified, the issued token's name,
 * id, and metadata image when it was issued on SDP, and the caller's fallback
 * name otherwise. Rendering stays with the caller.
 *
 * The literal "SOL" is accepted as the native alias: rows written by the
 * native send path record it in place of the wrapped SOL mint, and only the
 * API writes that value, so it can never be a self-reported symbol.
 *
 * @param mint - The mint address to resolve, or the native "SOL" alias.
 * @param issuedTokensByMint - The org's issued tokens keyed by mint address.
 * @param fallbackName - Name used when the mint is neither well known nor issued.
 * @returns The resolved token identity.
 */
export function resolveTokenByMint(
  mint: string,
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>,
  fallbackName?: string
): ResolvedTokenPresentation {
  const trimmed = mint.trim();
  const normalized = trimmed.toUpperCase() === "SOL" ? SOL_MINT : trimmed;
  const wellKnown = WELL_KNOWN_TOKEN_BY_MINT.get(normalized);
  const issued = issuedTokensByMint[normalized];
  return {
    tokenId: issued ? issued.id : null,
    tokenName: wellKnown?.symbol ?? issued?.symbol ?? fallbackName ?? shortenAddress(normalized),
    metadataImageUrl: issued ? issued.imageUrl : null,
    mint: normalized,
    isWellKnown: wellKnown !== undefined,
  };
}

/** A token or fiat amount by the dashboard's two-place rule, with its unit. */
export function formatDisplayAmount(value?: string, token?: string, locale?: string): string {
  if (!value) {
    return token ? `- ${token}` : "-";
  }
  const trimmed = value.trim();
  if (/^[-+]?\d+(\.\d+)?$/.test(trimmed)) return formatListTokenAmount(trimmed, locale, token);
  const numericValue = Number(trimmed);
  const formattedValue = Number.isFinite(numericValue)
    ? new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
        roundingMode: "trunc",
      }).format(numericValue)
    : value;
  return token ? `${formattedValue} ${token}` : formattedValue;
}

export function formatCurrencyAmount(value: number | string | null, locale?: string): string {
  if (value === null) {
    return "$0.00";
  }

  const numericValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numericValue)) {
    return "$0.00";
  }

  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numericValue);
}

/** A total from `resolveTotalBalance`: a dash where there is no dollar total, never a false $0.00. */
export function formatTotalBalance(total: number | null, locale?: string): string {
  return total === null ? "—" : formatCurrencyAmount(total, locale);
}

/**
 * A moment as "Aug 22, 10:18 AM" in the viewer's zone, or "Pending" before there is one.
 *
 * @param value - ISO timestamp.
 * @param t - Translator, for the pending label.
 * @param locale - Formatting locale.
 * @param timeZone - The viewer's zone, from `useTimeZone` or `getRequestTimeZone`.
 * @returns The formatted moment, or the pending label for a missing or invalid one.
 */
export function formatTimestamp(
  value: string | undefined,
  t: Translate,
  locale: string,
  timeZone: string
): string {
  if (!value) {
    return t("DashboardPayments.pending");
  }

  const timestampMs = parseStoredTimestamp(value);
  if (Number.isNaN(timestampMs)) {
    return t("DashboardPayments.pending");
  }

  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(timestampMs);
}

export function formatRampQuoteTimeRemaining(
  expiresAt: string | undefined,
  nowMs = Date.now(),
  t?: Translate
): string | null {
  if (!expiresAt) {
    return null;
  }

  const expiresAtMs = parseStoredTimestamp(expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return null;
  }

  const remainingSeconds = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000));
  if (remainingSeconds === 0) {
    return t ? t("DashboardPayments.expired") : null;
  }

  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

const STATUS_MESSAGE_KEYS = {
  pending: "DashboardPayments.transactions.pending",
  processing: "DashboardPayments.transactions.processing",
  confirmed: "DashboardPayments.transactions.confirmed",
  finalized: "DashboardPayments.transactions.statuses.succeeded",
  failed: "DashboardPayments.transactions.failed",
  awaiting_payment: "DashboardPayments.transactions.awaitingPayment",
  settling: "DashboardPayments.transactions.settling",
  completed: "DashboardPayments.transactions.completed",
  canceled: "DashboardPayments.transactions.canceled",
  expired: "DashboardPayments.transactions.expired",
} as const satisfies Record<PaymentTransferStatus, MessageKey>;

export function statusMessageKey(status: PaymentTransferStatus): MessageKey {
  return STATUS_MESSAGE_KEYS[status];
}

const BADGE_VARIANT_BY_TONE = {
  success: "success",
  pending: "warning",
  danger: "danger",
  neutral: "default",
} as const satisfies Record<PaymentTransferStatusTone, BadgeVariant>;

export function statusVariant(status: PaymentTransferStatus): BadgeVariant {
  return BADGE_VARIANT_BY_TONE[PAYMENT_TRANSFER_STATUS_TONE[status]];
}

type TransactionCounterpartyFields = Pick<
  TransferRecord,
  "counterpartyId" | "type" | "direction" | "source" | "destination"
>;

function trimmed(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const result = value.trim();
  return result === "" ? undefined : result;
}

export function resolveTransactionCounterpartyReference(
  transfer: TransactionCounterpartyFields
): string | undefined {
  const counterpartyId = trimmed(transfer.counterpartyId);
  if (counterpartyId !== undefined) return counterpartyId;

  const source = trimmed(transfer.source);
  const destination = trimmed(transfer.destination);
  if (transfer.direction === "inbound" || transfer.type === "onramp") {
    return source === undefined ? destination : source;
  }
  return destination === undefined ? source : destination;
}

export function formatPaymentTransferType(type: string | undefined, t: Translate): string {
  if (type === "onramp") {
    return t("DashboardPayments.deposit");
  }
  if (type === "offramp") {
    return t("DashboardPayments.pay");
  }
  return type ? toTitleCase(type) : t("DashboardPayments.transfer");
}

/** Source → destination amounts, Wise-style: what's sent vs. what's received. */
export function resolveTransferFlow(transfer: TransferRecord): {
  send: string | null;
  receive: string | null;
} {
  const isInbound = transfer.type === "onramp" || transfer.direction === "inbound";
  const transferTokenLabel = resolveTransferTokenLabel(transfer.token);
  const cryptoLabel =
    transfer.amount && transferTokenLabel
      ? formatDisplayAmount(transfer.amount, transferTokenLabel)
      : null;
  const fiatLabel =
    transfer.fiatAmount && transfer.fiatCurrency
      ? `${transfer.fiatAmount} ${transfer.fiatCurrency.toUpperCase()}`
      : null;
  // What the recipient got is the provider's reported payout once it pays, not the quote.
  const payoutLabel = transfer.fiatPayout
    ? formatExactAmount(
        transfer.fiatPayout.amount,
        undefined,
        transfer.fiatPayout.currency.toUpperCase()
      )
    : null;
  return isInbound
    ? { send: fiatLabel, receive: cryptoLabel }
    : { send: cryptoLabel, receive: payoutLabel ?? fiatLabel };
}

/**
 * The dollar total of what the balances hold. Null when nothing was read, or when every holding
 * lacks a price feed: no dollar total exists, and $0.00 would claim an empty wallet. Rows that
 * hold nothing are an honest $0.00. A holding with no price is left out of the sum, and
 * `countUnpricedHoldings` says how many were.
 */
export function resolveTotalBalance(balances: CustodyWalletTokenBalance[]): number | null {
  if (balances.length === 0) {
    return null;
  }

  const holdings = balances.filter(isHeldBalance);
  if (holdings.length === 0) {
    return 0;
  }

  let hasPricedHolding = false;
  const total = holdings.reduce((sum, balance) => {
    const usdValue = resolveUsdBalanceValue(balance);
    if (usdValue === null) {
      return sum;
    }

    hasPricedHolding = true;
    return sum + usdValue;
  }, 0);

  return hasPricedHolding ? total : null;
}

/** Distinct tokens held with no price feed: the holdings `resolveTotalBalance` leaves out. */
export function countUnpricedHoldings(balances: CustodyWalletTokenBalance[]): number {
  return new Set(
    balances
      .filter((balance) => isHeldBalance(balance) && resolveUsdBalanceValue(balance) === null)
      .map((balance) => balance.mint)
  ).size;
}

/**
 * The rows a balance list shows: every holding, priced or not, so the list agrees with the
 * "Tokens" count beside it. A row holding nothing (a spent token account) is dropped; a
 * holding with no price feed, such as an unknown token on devnet, stays and shows no dollar value.
 */
export function normalizeAggregateBalances(
  balances: CustodyWalletTokenBalance[]
): CustodyWalletTokenBalance[] {
  return balances.filter(isHeldBalance).sort((left, right) => {
    const leftIsUsdc = left.token.trim().toUpperCase() === "USDC";
    const rightIsUsdc = right.token.trim().toUpperCase() === "USDC";

    if (leftIsUsdc && !rightIsUsdc) {
      return -1;
    }
    if (!leftIsUsdc && rightIsUsdc) {
      return 1;
    }

    return left.token.localeCompare(right.token);
  });
}

export function resolveAggregateBalanceDisplayToken(
  balance: Pick<CustodyWalletTokenBalance, "token" | "mint">,
  issuedTokenSymbolsByMint: Record<string, string>
): string {
  const normalizedMint = balance.mint.trim();
  const issuedTokenSymbol = issuedTokenSymbolsByMint[normalizedMint]?.trim();

  if (issuedTokenSymbol) {
    return issuedTokenSymbol.toUpperCase();
  }

  const wellKnownTokenSymbol = WELL_KNOWN_TOKEN_BY_MINT.get(normalizedMint)?.symbol;
  if (wellKnownTokenSymbol) {
    return wellKnownTokenSymbol;
  }

  const rawToken = balance.token.trim();
  if (rawToken === normalizedMint) {
    return normalizedMint;
  }

  const normalizedToken = rawToken.toUpperCase();
  if (normalizedToken) {
    return normalizedToken;
  }

  return normalizedMint;
}

export function selectTopAggregateBalanceRows(
  balances: CustodyWalletTokenBalance[],
  issuedTokenSymbolsByMint: Record<string, string>,
  limit = 3
): CustodyWalletTokenBalance[] {
  if (balances.length <= limit) {
    return balances;
  }

  const sorted = [...balances].sort((left, right) => {
    const leftIsUsdc =
      resolveAggregateBalanceDisplayToken(left, issuedTokenSymbolsByMint) === "USDC";
    const rightIsUsdc =
      resolveAggregateBalanceDisplayToken(right, issuedTokenSymbolsByMint) === "USDC";

    if (leftIsUsdc && !rightIsUsdc) {
      return -1;
    }
    if (!leftIsUsdc && rightIsUsdc) {
      return 1;
    }

    const leftUsdValue = resolveUsdBalanceValue(left) ?? 0;
    const rightUsdValue = resolveUsdBalanceValue(right) ?? 0;
    if (leftUsdValue !== rightUsdValue) {
      return rightUsdValue - leftUsdValue;
    }

    return resolveAggregateBalanceDisplayToken(left, issuedTokenSymbolsByMint).localeCompare(
      resolveAggregateBalanceDisplayToken(right, issuedTokenSymbolsByMint)
    );
  });

  return sorted.slice(0, limit);
}
