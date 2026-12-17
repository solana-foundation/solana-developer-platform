"use client";

import { CUSTODY_PROVIDER_CAPABILITIES } from "@sdp/types/custody";
import { SOL_MINT, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";
import { Suspense, use, useState } from "react";
import {
  formatCurrencyAmount,
  resolveTotalBalance,
  resolveUsdBalanceValue,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { UnpricedHoldingsHint } from "@/app/(session)/dashboard/[projectId]/payments/unpriced-holdings-hint";
import { GetTestFundsDialog } from "@/app/(session)/dashboard/[projectId]/wallets/get-test-funds-dialog";
import { useWalletActions } from "@/app/(session)/dashboard/[projectId]/wallets/use-wallet-actions";
import { WalletMetadataCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { WalletAddressQrButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-qr-button";
import { useCrossWalletQuotes } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-card-balance-value";
import {
  truncateMiddle,
  walletSignersKey,
} from "@/app/(session)/dashboard/[projectId]/wallets/wallet-format-utils";
import {
  RecordBlock,
  RecordFact,
  RecordFactGrid,
  RecordStack,
  StateBand,
} from "@/components/refresh-record";
import { TokenMark } from "@/components/token-mark";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { UsdTotal } from "@/components/usd-count-up";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDate } from "@/lib/date-format";
import {
  hasUnpricedHoldings,
  receiptHoldingValue,
  useEarnReceiptTokens,
  useEarnValuationOpen,
  useWalletEarnHoldings,
  useWalletValuedBalances,
} from "@/lib/earn-receipt-tokens";
import { formatListTokenAmount } from "@/lib/token-amount-format";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { FireblocksProposals } from "./fireblocks-proposals";
import { useWalletActivity } from "./use-wallet-activity";
import { WalletActivityTable } from "./wallet-activity-table";
import {
  type IssuedTokensByMint,
  symbolsByMint,
  type WalletBalancesResult,
  type WalletPageView,
} from "./wallet-detail.shared";

const RECENT_ACTIVITY = 5;
// Advisory buffer only. Actual network fees and rent depend on the approved instructions.
const LOW_FEE_BALANCE_LAMPORTS = 10_000_000n;

/** A part with nothing in it yet: what is missing and when it appears. */
export function EmptyNote({ title, children }: { title: string; children: string }) {
  return (
    <div className="flex flex-col gap-1 py-2">
      <p className="text-body font-medium text-primary">{title}</p>
      <p className="max-w-[40em] text-body text-secondary">{children}</p>
    </div>
  );
}

function PartSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-3" aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity.
        <div key={index} className="h-6 animate-pulse rounded-control bg-fill-subtle" />
      ))}
    </div>
  );
}

/**
 * Whether the wallet can sign, as the design heads every wallet's page; a wallet created in a
 * connection names the connection it signs through.
 */
function WalletStateBand({ wallet }: { wallet: WalletPageView }) {
  const t = useTranslations();
  const { flags } = useDashboardWorkspace();
  return wallet.isRuntimeExecutionAllowed ? (
    <StateBand tone="ok" state={t("DashboardCustody.walletStateActive")}>
      {t(walletSignersKey(flags))}
      {wallet.connection
        ? ` ${t("DashboardCustody.walletSignsThroughConnection", { connection: wallet.connection.label })}`
        : null}
    </StateBand>
  ) : (
    <StateBand tone="warn" state={t("DashboardCustody.restricted")}>
      {t("DashboardCustody.signingDisabledBody")}
    </StateBand>
  );
}

function BalanceFigure({
  wallet,
  balancesPromise,
}: {
  wallet: WalletPageView;
  balancesPromise: Promise<WalletBalancesResult>;
}) {
  const locale = useLocale();
  const t = useTranslations();
  const { balances: read, error } = use(balancesPromise);
  // Earn receipt tokens count at their deposit-token value, as their rows below show it; the
  // figure holds until they are valued, so it never shows a short total first.
  // Priced at the same cross-wallet quotes as the wallet's card, so the two agree when another
  // wallet holds the deposit token; that read is made only where Earn runs and something here
  // is unpriced, since the quotes value nothing else.
  const earnOpen = useEarnValuationOpen();
  const crossWallet = useCrossWalletQuotes(earnOpen && hasUnpricedHoldings(read));
  const valued = useWalletValuedBalances(wallet.custodyWalletId, read, crossWallet.quotes);
  const balances = valued.balances;
  const valuing = valued.valuing || crossWallet.pending;
  if (error) {
    return (
      <div className="flex flex-col gap-1">
        <p className="text-amount font-medium text-tertiary">—</p>
        <p className="text-body text-tertiary">{error}</p>
      </div>
    );
  }
  // The balances API puts the native account first, even when it holds zero.
  // Wrapped SOL and similarly named tokens cannot pay the transaction fee.
  const [native] = read;
  const lowFeeBalance =
    wallet.provider !== null &&
    CUSTODY_PROVIDER_CAPABILITIES[wallet.provider].supportsAsyncTransactions &&
    native?.mint === SOL_MINT &&
    native.token === "SOL" &&
    /^\d+$/.test(native.amount) &&
    BigInt(native.amount) < LOW_FEE_BALANCE_LAMPORTS;
  return (
    <>
      <p
        className="flex items-center gap-2 text-amount font-medium text-primary tabular-nums"
        data-wallet-balance
      >
        <UsdTotal
          value={resolveTotalBalance(balances)}
          pending={valuing}
          pendingLabel={t("Shared.SharedComponents.loading")}
        />
        {valuing ? null : <UnpricedHoldingsHint balances={balances} />}
      </p>
      {lowFeeBalance ? (
        <p role="status" className="mt-1 text-body text-warning">
          {t("DashboardCustody.lowFeeBalance", {
            balance: formatListTokenAmount(native.uiAmount, locale),
          })}
        </p>
      ) : null}
    </>
  );
}

function BalanceBlock({
  wallet,
  balancesPromise,
  refreshFailed,
}: {
  wallet: WalletPageView;
  balancesPromise: Promise<WalletBalancesResult>;
  refreshFailed: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const { flags } = useDashboardWorkspace();
  return (
    <RecordBlock title={t("DashboardCustody.balance")} quiet>
      <Suspense
        fallback={<div className="h-11 w-48 animate-pulse rounded-control bg-fill-subtle" />}
      >
        <BalanceFigure wallet={wallet} balancesPromise={balancesPromise} />
      </Suspense>
      {refreshFailed ? (
        <p className="mt-1 text-body text-tertiary" role="status">
          {t("DashboardCustody.balanceRefreshFailed")}
        </p>
      ) : null}
      {/* The design's facts under the figure: three to a row, four when a connection joins
          them, two on a phone, where Created moves to the end. */}
      <div className="mt-4">
        <RecordFactGrid columns={wallet.connection ? 4 : 3}>
          <RecordFact label={t("DashboardCustody.provider")}>
            <span className="truncate">{wallet.providerName}</span>
          </RecordFact>
          {wallet.connection ? (
            <RecordFact
              label={t("DashboardCustody.connection")}
              hint={t("DashboardCustody.walletConnectionInfo", { provider: wallet.providerName })}
            >
              {wallet.connection.href ? (
                <Link
                  href={wallet.connection.href}
                  className="inline-flex min-w-0 items-center gap-1 underline decoration-border-strong underline-offset-4 hover:decoration-current"
                >
                  <span className="truncate">{wallet.connection.label}</span>
                  <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
                </Link>
              ) : (
                <span className="truncate">{wallet.connection.label}</span>
              )}
            </RecordFact>
          ) : null}
          <RecordFact
            label={t("DashboardCustody.purpose")}
            hint={t(
              flags.issuance
                ? "DashboardCustody.walletPurposeInfo"
                : "DashboardCustody.walletPurposeInfoPayments"
            )}
          >
            {wallet.purposeLabel ? (
              <span className="truncate">{wallet.purposeLabel}</span>
            ) : (
              <span className="text-tertiary">{t("DashboardCustody.unknown")}</span>
            )}
          </RecordFact>
          {wallet.signingMode && (
            <RecordFact label={t("DashboardCustody.signingMode")}>
              {wallet.signingMode === "approval_required"
                ? t("DashboardCustody.signingApproval")
                : t("DashboardCustody.signingAutomated")}
            </RecordFact>
          )}
          <RecordFact label={t("DashboardCustody.created")} last>
            {formatDate(locale, timeZone, wallet.createdAt) ?? "—"}
          </RecordFact>
          <RecordFact label={t("DashboardCustody.address")}>
            <span className="truncate tabular-nums" title={wallet.publicKey}>
              {truncateMiddle(wallet.publicKey, 5, 6)}
            </span>
            <WalletMetadataCopyButton
              value={wallet.publicKey}
              label={t("DashboardCustody.walletAddress")}
            />
            <WalletAddressQrButton
              address={wallet.publicKey}
              walletName={wallet.name}
              size="icon-xs"
            />
          </RecordFact>
          <RecordFact
            label={t("DashboardCustody.walletId")}
            hint={t("DashboardCustody.walletIdInfo")}
          >
            <span className="truncate tabular-nums" title={wallet.walletId}>
              {truncateMiddle(wallet.walletId, 9, 6)}
            </span>
            <WalletMetadataCopyButton
              value={wallet.walletId}
              label={t("DashboardCustody.walletId")}
            />
          </RecordFact>
        </RecordFactGrid>
      </div>
    </RecordBlock>
  );
}

/** A mint is shown under its token when it is an address; a native balance may carry none. */
function isMintAddress(mint: string | undefined): mint is string {
  return typeof mint === "string" && mint.trim().length >= 32;
}

/** A deposit token's symbol, or its shortened mint when it is not a well-known token. */
function depositTokenSymbol(mint: string): string {
  return WELL_KNOWN_TOKEN_BY_MINT.get(mint)?.symbol ?? truncateMiddle(mint, 4, 4);
}

/**
 * A balance row's value: its dollar value when the API priced it, else a receipt token's value in
 * its deposit token, else "No price".
 */
function TokenValue({
  usdValue,
  depositValue,
}: {
  usdValue: number | null;
  depositValue: { amount: string; tokenMint: string } | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (usdValue !== null) return formatCurrencyAmount(usdValue, locale);
  if (depositValue) {
    return (
      <span data-wallet-token-deposit-value>
        {formatListTokenAmount(
          depositValue.amount,
          locale,
          depositTokenSymbol(depositValue.tokenMint)
        )}
      </span>
    );
  }
  return <span className="text-tertiary">{t("DashboardCustody.walletNoPrice")}</span>;
}

function TokensTable({
  custodyWalletId,
  balancesPromise,
  issuedTokensPromise,
  issuanceEnabled,
}: {
  custodyWalletId: string;
  balancesPromise: Promise<WalletBalancesResult>;
  issuedTokensPromise: Promise<IssuedTokensByMint>;
  issuanceEnabled: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const projectHref = useProjectHref();
  const { balances, error } = use(balancesPromise);
  const issued = use(issuedTokensPromise);
  const receiptTokens = useEarnReceiptTokens();
  const holdings = useWalletEarnHoldings(custodyWalletId);
  if (error) return <p className="text-body text-tertiary">{error}</p>;
  if (balances.length === 0) {
    return (
      <EmptyNote title={t("DashboardCustody.walletNoTokensTitle")}>
        {t("DashboardCustody.walletNoTokensBody")}
      </EmptyNote>
    );
  }
  return (
    <div className="overflow-x-auto -mx-3">
      <Table
        className="min-w-[35rem] rounded-none border-0 [&_table]:table-fixed"
        data-wallet-tokens
      >
        <TableHeader>
          <TableRow>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[36%]")}>
              {t("DashboardCustody.walletToken")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[34%] text-right")}>
              {t("DashboardCustody.walletAmount")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "w-[30%] text-right")}>
              {t("DashboardCustody.walletValue")}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {balances.map((balance) => {
            const issuedToken = balance.token === "SOL" ? undefined : issued[balance.mint];
            const holding = issuedToken ? undefined : holdings.get(balance.mint);
            const receiptName = holding?.label ?? receiptTokens.get(balance.mint);
            const name = issuedToken?.name ?? receiptName ?? balance.token;
            // An unnamed token's label is its mint, which the name column already shows; a
            // receipt token counts vault shares, never units of the token it is named after.
            let amountUnit: string | undefined = balance.token;
            if (issuedToken === undefined && receiptName !== undefined) {
              amountUnit = t("DashboardCustody.walletShares");
            } else if (balance.token === balance.mint) {
              amountUnit = undefined;
            }
            // The same valuation as the total above, so a row and the total never disagree.
            const usdValue = resolveUsdBalanceValue(balance);
            const depositValue =
              usdValue === null ? receiptHoldingValue(holding, balance.uiAmount) : undefined;
            return (
              <TableRow key={`${balance.mint}-${balance.token}`}>
                <TableCell className={PAYMENTS_TABLE_CELL}>
                  <span className="flex min-w-0 items-center gap-2">
                    <TokenMark mint={balance.mint} symbol={balance.token} size="sm" />
                    {/* The name over its mint, which copies from a 42rem container. */}
                    <span className="flex min-w-0 flex-col gap-0.5">
                      {issuanceEnabled && issuedToken ? (
                        <Link
                          href={projectHref(`/dashboard/issuance/${issuedToken.id}`)}
                          className="inline-flex min-w-0 items-center gap-1 font-medium text-primary hover:underline"
                        >
                          <span className="truncate">{name}</span>
                          <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        </Link>
                      ) : (
                        <span className="truncate font-medium text-primary" title={balance.mint}>
                          {name}
                        </span>
                      )}
                      {isMintAddress(balance.mint) ? (
                        <span
                          className="flex min-w-0 items-center gap-1 text-meta text-tertiary tabular-nums"
                          title={balance.mint}
                          data-wallet-token-mint
                        >
                          <span className="truncate">{truncateMiddle(balance.mint, 4, 4)}</span>
                          <UnknownMintBadge
                            mint={balance.mint}
                            issued={issuedToken !== undefined}
                            receiptToken={holding !== undefined}
                          />
                          <span className="hidden @2xl:contents">
                            <WalletMetadataCopyButton
                              value={balance.mint}
                              label={t("DashboardCustody.walletTokenMint", { token: name })}
                            />
                          </span>
                        </span>
                      ) : null}
                    </span>
                  </span>
                </TableCell>
                <TableCell
                  className={cn(PAYMENTS_TABLE_CELL, "text-right text-primary tabular-nums")}
                >
                  {formatListTokenAmount(balance.uiAmount, locale, amountUnit)}
                </TableCell>
                <TableCell
                  className={cn(PAYMENTS_TABLE_CELL, "text-right text-primary tabular-nums")}
                >
                  <TokenValue
                    usdValue={usdValue}
                    depositValue={
                      depositValue !== undefined && holding
                        ? { amount: depositValue, tokenMint: holding.tokenMint }
                        : undefined
                    }
                  />
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function TokensBlock({
  wallet,
  balancesPromise,
  issuedTokensPromise,
  issuanceEnabled,
}: {
  wallet: WalletPageView;
  balancesPromise: Promise<WalletBalancesResult>;
  issuedTokensPromise: Promise<IssuedTokensByMint>;
  issuanceEnabled: boolean;
}) {
  const t = useTranslations();
  const { offersTestFunds, canRequestTestFunds } = useWalletActions({
    walletId: wallet.walletId,
    isRuntimeExecutionAllowed: wallet.isRuntimeExecutionAllowed,
  });
  const [isTestFundsOpen, setTestFundsOpen] = useState(false);
  // Offered to an admin (funding is wallets.execute); the hook already excludes restricted wallets.
  const offersFaucet = offersTestFunds && canRequestTestFunds;
  return (
    <RecordBlock
      title={t("DashboardCustody.walletTokens")}
      aside={
        offersFaucet ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-test-funds-trigger={wallet.walletId}
              onClick={() => setTestFundsOpen(true)}
            >
              {t("DashboardCustody.testFunds.open")}
            </Button>
            <GetTestFundsDialog
              isOpen={isTestFundsOpen}
              onClose={() => setTestFundsOpen(false)}
              walletId={wallet.walletId}
              walletAddress={wallet.publicKey}
            />
          </>
        ) : undefined
      }
    >
      <Suspense fallback={<PartSkeleton />}>
        <TokensTable
          custodyWalletId={wallet.custodyWalletId}
          balancesPromise={balancesPromise}
          issuedTokensPromise={issuedTokensPromise}
          issuanceEnabled={issuanceEnabled}
        />
      </Suspense>
    </RecordBlock>
  );
}

function RecentActivityRows({
  walletId,
  custodyWalletId,
  balancesPromise,
  issuedTokensPromise,
}: {
  walletId: string;
  custodyWalletId: string;
  balancesPromise: Promise<WalletBalancesResult>;
  issuedTokensPromise: Promise<IssuedTokensByMint>;
}) {
  const t = useTranslations();
  const { balances } = use(balancesPromise);
  const issued = use(issuedTokensPromise);
  const { data, error } = useWalletActivity(walletId);
  if (!data && !error) return <PartSkeleton />;
  if (!data || data.activityError) {
    return (
      <p className="text-body text-tertiary">
        {data?.activityError ?? t("DashboardCustody.walletActivityUnavailable")}
      </p>
    );
  }
  // A refresh that fails after the rows loaded keeps them, with a note, as the Activity tab does
  // (the block lays its children out in a column).
  const refreshFailed = error ? (
    <p className="text-meta text-tertiary">{t("DashboardCustody.walletActivityUnavailable")}</p>
  ) : null;
  const rows = data.activityRows;
  if (rows.length === 0) {
    return (
      <>
        {refreshFailed}
        <EmptyNote title={t("DashboardCustody.walletNoActivityTitle")}>
          {t("DashboardCustody.walletNoActivityBody")}
        </EmptyNote>
      </>
    );
  }
  return (
    <>
      {refreshFailed}
      <WalletActivityTable
        custodyWalletId={custodyWalletId}
        rows={rows.slice(0, RECENT_ACTIVITY)}
        symbols={symbolsByMint(balances, issued)}
        issued={issued}
      />
    </>
  );
}

/**
 * The wallet at a glance: whether it can sign, its balance and identity, what it holds, what
 * it did last.
 */
export function WalletOverviewTab({
  wallet,
  balancesPromise,
  balanceRefreshFailed = false,
  issuedTokensPromise,
  issuanceEnabled,
  onViewAllActivity,
}: {
  wallet: WalletPageView;
  balancesPromise: Promise<WalletBalancesResult>;
  /** The page's last balance refresh failed; it keeps showing the previous read. */
  balanceRefreshFailed?: boolean;
  issuedTokensPromise: Promise<IssuedTokensByMint>;
  issuanceEnabled: boolean;
  onViewAllActivity: () => void;
}) {
  const t = useTranslations();
  return (
    <RecordStack>
      <WalletStateBand wallet={wallet} />
      <BalanceBlock
        wallet={wallet}
        balancesPromise={balancesPromise}
        refreshFailed={balanceRefreshFailed}
      />
      {wallet.provider === "fireblocks" && wallet.connection && wallet.canManageCustody ? (
        <FireblocksProposals custodyWalletId={wallet.custodyWalletId} />
      ) : null}
      <TokensBlock
        wallet={wallet}
        balancesPromise={balancesPromise}
        issuedTokensPromise={issuedTokensPromise}
        issuanceEnabled={issuanceEnabled}
      />
      <RecordBlock
        title={t("DashboardCustody.recentActivity")}
        aside={
          <Button type="button" variant="outline" size="sm" onClick={onViewAllActivity}>
            {t("DashboardCustody.walletViewAllActivity")}
          </Button>
        }
      >
        <Suspense fallback={<PartSkeleton />}>
          <RecentActivityRows
            walletId={wallet.walletId}
            custodyWalletId={wallet.custodyWalletId}
            balancesPromise={balancesPromise}
            issuedTokensPromise={issuedTokensPromise}
          />
        </Suspense>
      </RecordBlock>
    </RecordStack>
  );
}
