import { formatDecimalAmount, MAX_TOKEN_BASE_UNITS } from "@sdp/solana/amount";
import { DEPOSIT_CAP_EXCEEDED, INSUFFICIENT_WITHDRAWAL_LIQUIDITY } from "@sdp/types/earn";
import type { Address, Slot } from "@solana/kit";

/**
 * Quote arithmetic and blocking-issue rules for K-Vault deposit and exit
 * previews.
 *
 * Deliberately OUTSIDE the klend-sdk firewall (`./sdk.ts`). `sdk.ts` performs
 * the SDK calls and converts every `Decimal` it observes into integer base
 * units; this module turns those integers into the decimal strings and issues
 * the Earn contract carries. Keeping the rules here makes them unit-testable
 * without loading the SDK, which is where a wrong number would otherwise hide.
 */

function formatVaultAmount(baseUnits: bigint, decimals: number, symbol: string | null): string {
  return `${formatDecimalAmount(baseUnits, decimals)} ${symbol ?? "tokens"}`;
}

export interface KaminoQuoteIssue {
  code: string;
  message: string;
}

export interface KaminoDepositQuoteInput {
  /** The K-Vault's own account address, its `providerReference` in the catalogue. */
  vault: Address;
  /** Deposit amount in the vault token's own units, as a decimal string. */
  amount: string;
  /** Slot the estimate is priced against; the caller reads it once. */
  slot: Slot;
}

export interface KaminoDepositQuote {
  /** Estimated shares minted, canonical to the share mint's decimals. */
  sharesOut: string;
  shareDecimals: number;
  /** Crank funds included in the deposit, in deposit tokens. */
  providerFee?: string;
  issues: KaminoQuoteIssue[];
}

export interface KaminoWithdrawQuoteInput {
  vault: Address;
  /** Shares to redeem, as a decimal string. */
  shares: string;
  /** Slot the exit is priced against; the caller reads it once. */
  slot: Slot;
}

export interface KaminoWithdrawQuote {
  /** Estimated tokens returned after penalties, canonical to the token mint's decimals. */
  assetsOut: string;
  assetDecimals: number;
  /** Total penalties already deducted from the estimated payout. */
  providerFee?: string;
  /** Smallest balance that clears one redemption at the quoted rate. */
  minimumRemainingShares?: string;
  issues: KaminoQuoteIssue[];
}

/** Deposit pricing at the SDK snapshot, in token and share base units. */
export interface KaminoDepositEstimate {
  sharesOutBaseUnits: bigint;
  shareDecimals: number;
  /** Request less the vault's per-reserve charge. May be zero or negative. */
  tokensForSharesBaseUnits: bigint;
  tokenDecimals: number;
  assetSymbol: string | null;
  crankFundsBaseUnits: bigint;
  minimumDepositBaseUnits: bigint;
  /** Zero means uncapped. */
  depositCapBaseUnits: bigint;
  /** Unrounded net AUM, or null if a reward tick made the snapshot ambiguous. */
  netAumBaseUnits: { numerator: bigint; denominator: bigint } | null;
  sharesIssuedBaseUnits: bigint;
}

function ceilRatio(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/** Bounds on the amount left after crank funds, using kvault's deposit rounding. */
function depositLimits(estimate: KaminoDepositEstimate) {
  const {
    netAumBaseUnits: aum,
    sharesIssuedBaseUnits: supply,
    tokensForSharesBaseUnits: tokens,
    minimumDepositBaseUnits: minimum,
  } = estimate;
  if (aum === null || (supply > 0n && aum.numerator === 0n)) return null;

  const roundedAum = ceilRatio(aum.numerator, aum.denominator);
  const cap =
    estimate.depositCapBaseUnits === 0n ? MAX_TOKEN_BASE_UNITS : estimate.depositCapBaseUnits;
  const remaining = cap > roundedAum ? cap - roundedAum : 0n;
  // Verify the snapshot against the SDK before quoting a limit. A cap can
  // reduce the deposit even when both amounts mint the same whole shares.
  // biome-ignore lint/complexity/useMathMinMax: Math.min rejects bigint operands.
  const capped = tokens > remaining ? remaining : tokens;
  const priced = capped > 0n ? capped : 0n;
  const minted = supply === 0n ? priced : (priced * supply) / roundedAum;
  if (minted !== estimate.sharesOutBaseUnits) return null;

  // kvault checks ceil(AUM * minted / supply) against the minimum. Invert
  // this check, then invert floor(tokens * supply / ceil(AUM)) to find the
  // first request that buys enough shares. The first mint is 1:1.
  const required = minimum > 0n ? minimum : 1n;
  if (supply === 0n) return { minimum: required, remaining };
  const shares = ((required - 1n) * supply * aum.denominator) / aum.numerator + 1n;
  return { minimum: ceilRatio(shares * roundedAum, supply), remaining };
}

function depositIssue(estimate: KaminoDepositEstimate): KaminoQuoteIssue | null {
  const { tokensForSharesBaseUnits: tokens, crankFundsBaseUnits: fee } = estimate;
  const limits = depositLimits(estimate);
  if (limits === null) {
    // Even without a reliable price we can still reject a known shortfall.
    if (tokens < estimate.minimumDepositBaseUnits && estimate.minimumDepositBaseUnits > 0n) {
      return { code: "DEPOSIT_BELOW_MINIMUM", message: "This deposit is below the vault minimum." };
    }
    return estimate.sharesOutBaseUnits === 0n
      ? {
          code: "ZERO_SHARES_OUT",
          message: "This deposit would give you no shares.",
        }
      : null;
  }
  const format = (amount: bigint) =>
    formatVaultAmount(amount + fee, estimate.tokenDecimals, estimate.assetSymbol);
  if (limits.remaining < limits.minimum || limits.minimum + fee > MAX_TOKEN_BASE_UNITS) {
    return {
      code: DEPOSIT_CAP_EXCEEDED,
      message: "Deposits are unavailable. Try again later.",
    };
  }
  if (tokens > limits.remaining) {
    return {
      code: DEPOSIT_CAP_EXCEEDED,
      message: `Deposit up to ${format(limits.remaining)} right now.`,
    };
  }
  if (tokens < limits.minimum) {
    return {
      code: estimate.minimumDepositBaseUnits > 0n ? "DEPOSIT_BELOW_MINIMUM" : "ZERO_SHARES_OUT",
      message: `Deposit at least ${format(limits.minimum)}.`,
    };
  }
  return null;
}

/** Report one reason, even when a full vault would also mint zero shares. */
export function deriveKaminoDepositQuote(estimate: KaminoDepositEstimate): KaminoDepositQuote {
  const issue = depositIssue(estimate);
  const quote: KaminoDepositQuote = {
    sharesOut: formatDecimalAmount(estimate.sharesOutBaseUnits, estimate.shareDecimals),
    shareDecimals: estimate.shareDecimals,
    issues: issue === null ? [] : [issue],
  };
  if (issue === null) {
    quote.providerFee = formatDecimalAmount(estimate.crankFundsBaseUnits, estimate.tokenDecimals);
  }
  return quote;
}

/** Net proceeds of each withdrawal instruction, or the liquidity shortfall. */
export interface KaminoExitPlanObservation {
  instructionNets: readonly bigint[];
  totalPenaltyBaseUnits: bigint;
  remainingBaseUnits: bigint;
  minimumWithdrawalBaseUnits: bigint;
  flatPenaltyBaseUnits: bigint;
  penaltyBps: bigint;
  tokensPerShare: { numerator: bigint; denominator: bigint };
  shareDecimals: number;
  assetDecimals: number;
  assetSymbol: string | null;
}

/**
 * A single future redemption must pay strictly more than the minimum.
 * Subtracting a rounded-up percentage leaves the rounded-down complement.
 * Invert both fee rules before converting the larger gross amount to shares.
 */
function minimumRemainingShares(observation: KaminoExitPlanObservation): string | undefined {
  const { penaltyBps, tokensPerShare, assetDecimals, shareDecimals } = observation;
  if (penaltyBps >= 10_000n || tokensPerShare.numerator === 0n) return undefined;
  const required = observation.minimumWithdrawalBaseUnits + 1n;
  const flat = required + observation.flatPenaltyBaseUnits;
  const proportional = ceilRatio(required * 10_000n, 10_000n - penaltyBps);
  // biome-ignore lint/complexity/useMathMinMax: Math.max rejects bigint operands.
  const gross = flat > proportional ? flat : proportional;
  if (gross > MAX_TOKEN_BASE_UNITS) return undefined;
  const shares = ceilRatio(
    gross * tokensPerShare.denominator * 10n ** BigInt(shareDecimals),
    tokensPerShare.numerator * 10n ** BigInt(assetDecimals)
  );
  return shares <= MAX_TOKEN_BASE_UNITS ? formatDecimalAmount(shares, shareDecimals) : undefined;
}

/** A split can fail on just one part, even when the total is large. */
function withdrawalMinimumMessage(scope: "single" | "split", minimum: string | undefined): string {
  switch (scope) {
    case "single":
      return minimum === undefined
        ? "Nothing remains after fees. Try a larger amount."
        : `Withdraw more than ${minimum} after fees.`;
    case "split":
      return minimum === undefined
        ? "One part would pay nothing. Try a different amount."
        : `Each part must exceed ${minimum} after fees. Try a different amount.`;
    default: {
      const exhaustive: never = scope;
      throw new Error(`Unknown withdrawal scope: ${String(exhaustive)}`);
    }
  }
}

/** Validate the payout of each instruction after its own fee and rounding. */
export function deriveKaminoWithdrawQuote(
  observation: KaminoExitPlanObservation
): KaminoWithdrawQuote {
  const {
    assetDecimals,
    assetSymbol,
    instructionNets,
    minimumWithdrawalBaseUnits: minimum,
  } = observation;
  const amount = (baseUnits: bigint) => formatVaultAmount(baseUnits, assetDecimals, assetSymbol);
  const issues: KaminoQuoteIssue[] = [];
  const net = instructionNets.reduce((total, payout) => total + payout, 0n);

  if (observation.remainingBaseUnits > 0n) {
    const available = net - observation.remainingBaseUnits;
    issues.push({
      code: INSUFFICIENT_WITHDRAWAL_LIQUIDITY,
      message:
        available > minimum
          ? `Only ${amount(available)} is available. Try a smaller amount.`
          : "Too little is available to withdraw. Try again later.",
    });
  } else if (net === 0n || instructionNets.some((payout) => payout <= minimum)) {
    issues.push({
      code: net === 0n ? "ZERO_ASSETS_OUT" : "BELOW_MINIMUM_WITHDRAWAL",
      message: withdrawalMinimumMessage(
        instructionNets.length > 1 ? "split" : "single",
        minimum === 0n ? undefined : amount(minimum)
      ),
    });
  }
  const quote: KaminoWithdrawQuote = {
    assetsOut: formatDecimalAmount(net, assetDecimals),
    assetDecimals,
    issues,
  };
  if (issues.length > 0) return quote;
  quote.providerFee = formatDecimalAmount(observation.totalPenaltyBaseUnits, assetDecimals);
  const threshold = minimumRemainingShares(observation);
  if (threshold !== undefined) quote.minimumRemainingShares = threshold;
  return quote;
}
