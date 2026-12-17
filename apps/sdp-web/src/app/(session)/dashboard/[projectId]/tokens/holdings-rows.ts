import { decimalStringFromNumber, sumDecimalAmounts } from "@sdp/payments/decimal";
import { isDecimalString } from "@sdp/solana/amount";
import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { resolveUsdBalanceValue } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";

export interface HoldingRow {
  /** Mint address — the stable identity, and the React key. */
  mint: string;
  /** Raw token field from the aggregate; the renderer resolves the display symbol. */
  token: string;
  uiAmount: string;
  /** Null when nothing prices this holding. */
  usdValue: number | null;
  /** Share of the priced total, 0-100. Null for unpriced holdings, which are not part of one. */
  sharePercent: number | null;
}

/**
 * Whether a balance counts as a holding.
 *
 * Same rule the home allocation card applies to this same data: a spent token
 * account keeps its aggregate row at zero, and listing those pads the page with
 * rows an organization no longer holds.
 */
function isHeld(balance: CustodyWalletTokenBalance): boolean {
  const amount = Number(balance.uiAmount);
  return isDecimalString(balance.uiAmount) && Number.isFinite(amount) && amount > 0;
}

/** A held balance as a row reads it: what the table shows, and nothing else. */
interface Holding {
  mint: string;
  token: string;
  uiAmount: string;
  usdValue: number | null;
}

/**
 * One holding per mint. The mint is the row's identity and its React key, so two balances of
 * one mint (two token accounts, or one labeled twice) would draw two rows under one key, and
 * React would keep the second row's stale render. Amounts add exactly; the value adds only
 * while every part is priced, so a half-priced holding never reads as fully priced.
 */
function holdingsByMint(balances: CustodyWalletTokenBalance[]): Holding[] {
  const byMint = new Map<string, Holding>();
  for (const balance of balances) {
    const part: Holding = {
      mint: balance.mint,
      token: balance.token,
      uiAmount: balance.uiAmount,
      usdValue: usdValueOf(balance),
    };
    const held = byMint.get(balance.mint);
    byMint.set(balance.mint, held ? mergeHoldings(held, part) : part);
  }
  return [...byMint.values()];
}

function mergeHoldings(left: Holding, right: Holding): Holding {
  return {
    mint: left.mint,
    // A label other than the mint names the token; the mint itself names nothing.
    token: left.token === left.mint ? right.token : left.token,
    // `isHeld` admitted only decimal strings, so the exact sum cannot fail.
    uiAmount: sumDecimalAmounts([left.uiAmount, right.uiAmount]),
    usdValue:
      left.usdValue === null || right.usdValue === null
        ? null
        : Number(
            sumDecimalAmounts([
              decimalStringFromNumber(left.usdValue),
              decimalStringFromNumber(right.usdValue),
            ])
          ),
  };
}

/**
 * A balance's dollar value: the API's, else its quote times the amount, else the Overview's rule
 * (`resolveUsdBalanceValue`), which counts a well-known USD stablecoin at a dollar by its mint.
 * A mint that is not well known stays unpriced whatever its symbol, so a self-styled "USDC" is
 * never counted.
 */
function usdValueOf(balance: CustodyWalletTokenBalance): number | null {
  if (typeof balance.usdValue === "number" && Number.isFinite(balance.usdValue)) {
    return balance.usdValue;
  }
  if (typeof balance.usdPrice === "number" && Number.isFinite(balance.usdPrice)) {
    const amount = Number(balance.uiAmount);
    if (Number.isFinite(amount)) {
      return amount * balance.usdPrice;
    }
  }
  return resolveUsdBalanceValue(balance);
}

/**
 * Every holding an organization has, ranked.
 *
 * The home page deliberately caps at four priced and four unpriced holdings so the
 * card stays a summary — which left an organization holding a dozen tokens with a
 * count it could not open. This is the surface that count leads to, so it caps
 * nothing.
 *
 * Priced holdings rank above unpriced ones because a dollar figure is the stronger
 * signal, and unpriced holdings carry a null share rather than zero: they are not
 * part of the priced total, and rendering them as 0% reads as "worthless" instead
 * of "not measured here".
 */
export function buildHoldingsRows(balances: CustodyWalletTokenBalance[]): HoldingRow[] {
  const priced: HoldingRow[] = [];
  const unpriced: HoldingRow[] = [];

  for (const holding of holdingsByMint(balances.filter(isHeld))) {
    const row: HoldingRow = { ...holding, sharePercent: null };
    if (row.usdValue === null) {
      unpriced.push(row);
    } else {
      priced.push(row);
    }
  }

  priced.sort((a, b) => (b.usdValue ?? 0) - (a.usdValue ?? 0));
  unpriced.sort((a, b) => Number(b.uiAmount) - Number(a.uiAmount));

  const total = priced.reduce((sum, row) => sum + (row.usdValue ?? 0), 0);
  for (const row of priced) {
    row.sharePercent = total > 0 ? ((row.usdValue ?? 0) / total) * 100 : 0;
  }

  return [...priced, ...unpriced];
}

/** Rows on one page of the Holdings table. */
export const HOLDINGS_PAGE_SIZE = 20;
