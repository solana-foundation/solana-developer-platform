import { vi } from "vitest";
import * as fundingWallets from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";

type WalletBalances = NonNullable<fundingWallets.EarnFundingWallet["balances"]>;

/**
 * One token row as the wallet list reads it.
 *
 * @param mint - The token's mint.
 * @param uiAmount - The balance in whole tokens, as a decimal string.
 * @param decimals - The mint's decimals; `amount` is written in its base units.
 * @returns The row.
 */
export function testTokenBalance(
  mint: string,
  uiAmount: string,
  decimals = 6
): WalletBalances[number] {
  const [whole = "0", fraction = ""] = uiAmount.split(".");
  return {
    token: mint,
    mint,
    amount: BigInt(`${whole}${fraction.padEnd(decimals, "0")}`).toString(),
    uiAmount,
    decimals,
  };
}

/**
 * A schema-complete funding wallet that may sign a deposit.
 *
 * @param id - The SDP wallet id; the provider id and address derive from it.
 * @param label - The wallet's name.
 * @param balances - Its token rows; undefined reads as a balance that did not load.
 * @returns The wallet.
 */
export function testFundingWallet(
  id: string,
  label: string,
  balances: fundingWallets.EarnFundingWallet["balances"]
): fundingWallets.EarnFundingWallet {
  return {
    id,
    walletId: `provider-${id}`,
    publicKey: `Pubkey${id.toUpperCase()}1111111111111111111111111111111111`,
    label,
    purpose: null,
    status: "active",
    isRuntimeExecutionAllowed: true,
    balances,
  };
}

/**
 * Spies on the deposit section's wallet list (`useEarnFundingWallets`) to answer with these
 * wallets, read. `vi.restoreAllMocks` undoes it.
 *
 * @param wallets - The project's wallets.
 */
export function stubFundingWallets(...wallets: fundingWallets.EarnFundingWallet[]): void {
  vi.spyOn(fundingWallets, "useEarnFundingWallets").mockReturnValue({
    wallets,
    error: undefined,
    isLoading: false,
    refresh: () => undefined,
    refreshBalances: async () => undefined,
  });
}
