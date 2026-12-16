"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { assertNever, type PaymentsDashboardWallet } from "@sdp/types/payments";
import { Badge } from "@sdp/ui/badge";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { BalanceTokenName } from "@/components/balance-token-name";
import { TokenMark } from "@/components/token-mark";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { UsdTotal } from "@/components/usd-count-up";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useEarnReceiptTokens, useProjectValuedBalances } from "@/lib/earn-receipt-tokens";
import { formatListTokenAmount } from "@/lib/token-amount-format";
import {
  formatCurrencyAmount,
  normalizeAggregateBalances,
  resolveTokenByMint,
  resolveTotalBalance,
  resolveUsdBalanceValue,
  selectTopAggregateBalanceRows,
} from "./payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "./payments-page.data";
import { UnpricedHoldingsHint } from "./unpriced-holdings-hint";

const BALANCE_ROW_COUNT = 3;

/**
 * The Payments overview's total and its top holdings, from the aggregate the server read. Earn
 * receipt tokens count at their deposit-token value and carry their strategy's name, as on the
 * Overview, so the two pages show one total; both hold until the positions read lands, then the
 * total counts up whole.
 *
 * @param props - The balance's props.
 * @param props.aggregateBalances - The project's balances across its wallets.
 * @param props.wallets - The project's custody wallets, whose addresses tell positions apart.
 * @param props.issuedTokensByMint - The organization's issued tokens, by mint.
 * @returns The total and its rows.
 */
export function PaymentsBalance({
  aggregateBalances,
  wallets,
  issuedTokensByMint,
}: {
  aggregateBalances: CustodyWalletTokenBalance[];
  wallets: readonly Pick<PaymentsDashboardWallet, "id" | "publicKey">[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
}) {
  const t = useTranslations();
  const { balances: valued, valuing } = useProjectValuedBalances(aggregateBalances, wallets);
  // A receipt token's own symbol is whatever its mint reports; Earn names it by its strategy.
  const receiptTokens = useEarnReceiptTokens();
  const balances = normalizeAggregateBalances(valued);
  const topBalances = selectTopAggregateBalanceRows(balances, {}).slice(0, BALANCE_ROW_COUNT);
  // The aggregate answered, so no rows at all means nothing is held: $0.00, not a missing total.
  const totalBalance = valued.length === 0 ? 0 : resolveTotalBalance(valued);
  return (
    <>
      <p className="mt-1.5 flex items-center gap-2 text-amount font-medium text-primary tabular-nums">
        <UsdTotal
          value={totalBalance}
          pending={valuing}
          pendingLabel={t("Shared.SharedComponents.loading")}
        />
        {valuing ? null : <UnpricedHoldingsHint balances={valued} />}
      </p>
      <PaymentsBalanceRows
        state={balanceRowsState(valuing, topBalances.length)}
        rows={topBalances}
        issuedTokensByMint={issuedTokensByMint}
        receiptTokens={receiptTokens}
      />
    </>
  );
}

type BalanceRowsState = "valuing" | "rows" | "empty";

/** What the rows under the total show: placeholders while Earn positions value, the rows, or nothing. */
function balanceRowsState(valuing: boolean, rowCount: number): BalanceRowsState {
  if (rowCount === 0) return "empty";
  return valuing ? "valuing" : "rows";
}

function PaymentsBalanceRows({
  state,
  rows,
  issuedTokensByMint,
  receiptTokens,
}: {
  state: BalanceRowsState;
  rows: CustodyWalletTokenBalance[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  receiptTokens: ReadonlyMap<string, string>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  switch (state) {
    case "empty":
      return null;
    case "valuing":
      return (
        <ul aria-hidden="true" className="mt-8 space-y-4">
          {rows.map((balance) => (
            <li key={balance.mint} className="flex min-w-0 items-center gap-4">
              <SkeletonBlock className="size-9 shrink-0 rounded-full" />
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <SkeletonBlock className="h-3.5 w-36 max-w-full" />
                <SkeletonBlock className="h-3 w-24 max-w-full" />
              </span>
              <SkeletonBlock className="h-3.5 w-16 shrink-0" />
            </li>
          ))}
        </ul>
      );
    case "rows":
      return (
        // 52px pitch: a 36px mark beside a 16px name over its 13px amount, 16px apart.
        <ul className="mt-8 space-y-4">
          {rows.map((balance) => {
            const resolved = resolveTokenByMint(
              balance.mint,
              issuedTokensByMint,
              receiptTokens.get(balance.mint) ?? balance.token
            );
            const usdValue = resolveUsdBalanceValue(balance);
            return (
              <li
                key={`${balance.token}-${balance.mint}`}
                className="flex min-w-0 items-center gap-4"
              >
                <TokenMark
                  mint={resolved.mint}
                  symbol={resolved.tokenName}
                  logoUrl={resolved.metadataImageUrl}
                  size="lg"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <BalanceTokenName
                      mint={resolved.mint}
                      name={resolved.tokenName}
                      named={
                        resolved.isWellKnown ||
                        Boolean(resolved.tokenId) ||
                        receiptTokens.has(balance.mint)
                      }
                      className="truncate text-field leading-5 text-primary"
                    />
                    {resolved.tokenId ? (
                      <Badge variant="outline" className="shrink-0">
                        {t("Shared.SharedComponents.sdpMintedToken")}
                      </Badge>
                    ) : null}
                    <UnknownMintBadge mint={balance.mint} issued={Boolean(resolved.tokenId)} />
                  </span>
                  <span className="block text-meta text-secondary tabular-nums">
                    {formatListTokenAmount(balance.uiAmount, locale)}
                  </span>
                </span>
                {usdValue === null ? null : (
                  <span className="shrink-0 text-body text-primary tabular-nums">
                    {formatCurrencyAmount(usdValue, locale)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      );
    default:
      return assertNever(state);
  }
}
