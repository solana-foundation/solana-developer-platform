import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import {
  compareUnsignedDecimals,
  isPositiveDecimal,
  knownWireDecimal,
  sumDecimalStrings,
} from "./earn-decimal";
import type { EarnFundingWallet } from "./earn-funding-wallets";

/**
 * What one funding wallet can pay a deposit with, read from the wallet list's balances: the same
 * read the dialog shows as "available", so Max, the over-balance block and the hint never
 * disagree. Unreadable is not empty: a wallet whose balances did not read offers every funding
 * mint and gates nothing, since the API checks the transaction it builds.
 */

type WalletBalances = Pick<EarnFundingWallet, "balances">;

/**
 * The tokens a wallet may pay a deposit in: the strategy's own token first, always, then each
 * swap source the wallet holds. A balance that is not provably zero counts as held, so an
 * unparseable amount still offers its token.
 *
 * @param fundingMints - The strategy's funding mints, deposit mint first
 *   (`earnDepositFundingMints`).
 * @param wallet - The chosen wallet, undefined while none is chosen.
 * @param keep - A swap source offered whatever the wallet holds: the one a held request pays with.
 * @returns The mints to offer, in `fundingMints` order.
 */
export function walletFundingMints(
  fundingMints: readonly string[],
  wallet: WalletBalances | undefined,
  keep?: string
): readonly string[] {
  const [depositMint, ...swapSources] = fundingMints;
  if (depositMint === undefined) return [];
  const balances = wallet?.balances;
  if (balances === undefined) return fundingMints;
  const held = new Set(
    balances
      .filter((balance) => compareUnsignedDecimals(balance.uiAmount, "0") !== 0)
      .map((balance) => balance.mint)
  );
  return [depositMint, ...swapSources.filter((mint) => held.has(mint) || mint === keep)];
}

/**
 * The token a deposit pays with, and the tokens Pay with lists. While the section holds a request
 * (`inputsHeld`), that is the token its amount was entered in, still listed once the wallet stops
 * holding it, so the form shows what Submit sends until an edit lets the terms go. Otherwise it is
 * the token chosen while the wallet can pay in it, else the strategy's own.
 *
 * @param fundingMints - The strategy's funding mints, deposit mint first.
 * @param wallet - The chosen wallet, undefined while none is chosen.
 * @param entered - The token chosen under Pay with, and the one the amount was entered in.
 * @param held - Whether the section holds a request made from the amount.
 * @returns The mints to offer, deposit mint first, and the one paid with.
 */
export function depositPayment(
  fundingMints: readonly string[],
  wallet: WalletBalances | undefined,
  entered: { readonly mint: string | null; readonly amountMint: string | null },
  held: boolean
): { payableMints: readonly string[]; tokenMint: string | undefined } {
  const kept = held ? (entered.amountMint ?? undefined) : undefined;
  const payableMints = walletFundingMints(fundingMints, wallet, kept);
  if (kept !== undefined) return { payableMints, tokenMint: kept };
  const chosen = entered.mint;
  return {
    payableMints,
    tokenMint: chosen !== null && payableMints.includes(chosen) ? chosen : payableMints[0],
  };
}

/**
 * How much of one token a wallet can spend, summed across its rows for that mint.
 *
 * @param wallet - The chosen wallet.
 * @param mint - The token paid with.
 * @returns The balance as a decimal string, "0" when the wallet holds none, or undefined when
 *   its balances did not read or a row's amount does not parse.
 */
export function walletSpendable(
  wallet: WalletBalances | undefined,
  mint: string
): string | undefined {
  const balances = wallet?.balances;
  if (balances === undefined) return undefined;
  const amounts = balances.filter((balance) => balance.mint === mint).map((b) => b.uiAmount);
  if (amounts.length === 0) return "0";
  // One row stays exactly as the RPC wrote it, so Max fills in the figure the hint shows.
  if (amounts.length === 1) return knownWireDecimal(amounts[0]);
  return sumDecimalStrings(amounts);
}

/**
 * Whether an amount asks for more than the wallet holds of its token. An amount that is not yet a
 * positive decimal, or a balance that did not read, blocks nothing.
 *
 * @param amount - The amount as typed.
 * @param spendable - The wallet's balance of the token (`walletSpendable`).
 * @returns True when the amount is above the balance.
 */
export function exceedsSpendable(amount: string, spendable: string | undefined): boolean {
  return (
    spendable !== undefined &&
    isPositiveDecimal(amount) &&
    compareUnsignedDecimals(amount, spendable) === 1
  );
}

/**
 * The decimals a token takes, for the amount field: the wallet's own row, else the curated
 * catalogue. Unknown leaves typing unconstrained, and the API rejects what the mint cannot hold.
 *
 * @param wallet - The chosen wallet.
 * @param mint - The token paid with.
 * @returns The mint's decimals, when known.
 */
export function fundingMintDecimals(
  wallet: WalletBalances | undefined,
  mint: string
): number | undefined {
  return (
    wallet?.balances?.find((balance) => balance.mint === mint)?.decimals ??
    WELL_KNOWN_TOKEN_BY_MINT.get(mint)?.decimals
  );
}
