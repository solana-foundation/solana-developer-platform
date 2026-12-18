import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { useMemo } from "react";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import {
  useEarnReceiptTokens,
  useWalletEarnHoldings,
  withWalletReceiptTokenNames,
} from "@/lib/earn-receipt-tokens";
import { type IssuedTokensByMint, symbolsByMint } from "./wallet-detail.shared";

/** A wallet page names no contacts; a row's contact falls back to its shortened id. */
export const NO_COUNTERPARTY_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * The ledger query for one wallet's newest rows.
 *
 * @param custodyWalletId - The custody wallet (`cwlt_…`).
 * @param limit - How many rows.
 * @returns The `/v1/transactions` query string.
 */
export function walletLedgerQuery(custodyWalletId: string, limit: number): string {
  return new URLSearchParams({ custodyWalletId, limit: String(limit) }).toString();
}

/**
 * The names the ledger table gives each mint on a wallet page: what the wallet holds, an Earn
 * receipt token's strategy, and an issued token's own symbol. A name from a balance is the
 * token's own metadata, so the table still marks a mint that is neither well known, issued by
 * the project, nor one of the wallet's Earn receipt tokens (`receiptTokenMints`).
 *
 * @param custodyWalletId - The custody wallet, whose Earn holdings name its receipt tokens.
 * @param balances - The wallet's token balances.
 * @param issued - The project's issued tokens by mint.
 * @returns Token names by mint, as the ledger table reads them, and the wallet's receipt mints.
 */
export function useWalletTokenNames(
  custodyWalletId: string,
  balances: readonly CustodyWalletTokenBalance[],
  issued: IssuedTokensByMint
): {
  tokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  receiptTokenMints: ReadonlySet<string>;
} {
  const holdings = useWalletEarnHoldings(custodyWalletId);
  const names = withWalletReceiptTokenNames(
    symbolsByMint(balances, issued),
    useEarnReceiptTokens(),
    holdings
  );
  const receiptTokenMints = useMemo(() => new Set(holdings.keys()), [holdings]);
  return {
    tokensByMint: Object.fromEntries(
      Object.entries(names).map(([mintAddress, symbol]) => [
        mintAddress,
        { id: issued[mintAddress]?.id ?? null, mintAddress, symbol, imageUrl: null },
      ])
    ),
    receiptTokenMints,
  };
}
