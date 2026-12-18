"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { assertNever, type PaymentsDashboardWallet } from "@sdp/types/payments";
import { Badge } from "@sdp/ui/badge";
import { Button } from "@sdp/ui/button";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { CoinsIcon, KeyIcon, ReceiptIcon, WalletIcon } from "lucide-react";
import Link from "next/link";
import { Fragment, useEffect, useRef } from "react";
import { useSWRConfig } from "swr";
import { DashboardQuickStart } from "@/components/dashboard-quick-start";
import {
  dashboardOverviewColumnsClassName,
  dashboardOverviewTilesClassName,
} from "@/components/dashboard-workspace-panel";
import { ReadOnlyEmptyNote } from "@/components/read-only-empty-note";
import { TokenMark } from "@/components/token-mark";
import { ActionTile } from "@/components/ui/action-tile";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { UsdTotal } from "@/components/usd-count-up";
import { useCanWrite, useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { readApiErrorMessage } from "@/lib/api-error";
import {
  DASHBOARD_PAYMENTS_SUBNAV_HREFS,
  DASHBOARD_SIDE_NAV_HREFS,
} from "@/lib/dashboard-navigation-loading";
import { useEarnReceiptTokens, useProjectValuedBalances } from "@/lib/earn-receipt-tokens";
import { formatListTokenAmount } from "@/lib/token-amount-format";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { countHeldTokens } from "./home-balance-breakdown";
import { resolveHomeHeroState } from "./home-first-run";
import {
  activityTokenNames,
  priceTodaysVolume,
  type TodaysVolume,
  type TodaysVolumeFigure,
  todaysVolumeFromSummary,
} from "./home-page.data";
import { homeQueryKeys } from "./home-query-key";
import { type HomeBalances, useHomeBalances, useTodaysVolumeSummary } from "./home-workspace.data";
import { OverviewNetwork } from "./overview-network";
import { useOverviewNetwork } from "./overview-network.data";
import { payLineKey } from "./payments/payments-command-center.utils";
import {
  balanceTokenLabel,
  formatCurrencyAmount,
  normalizeAggregateBalances,
  resolveTokenByMint,
  resolveTotalBalance,
  resolveUsdBalanceValue,
  selectTopAggregateBalanceRows,
} from "./payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "./payments/payments-page.data";
import { paymentsQueryKeys } from "./payments/payments-query-key";
import { isUpdatingDeposits, useDepositSyncSWR } from "./payments/transactions/deposit-sync-watch";
import {
  fetchTransactionsPageFromDashboard,
  type TransactionsPageResult,
} from "./payments/transactions/transactions-page.data";
import { TransactionsTable } from "./payments/transactions/transactions-results";
import type { TransactionCounterpartyOption } from "./payments/transactions/transactions-workspace";
import { UnpricedHoldingsHint } from "./payments/unpriced-holdings-hint";
import { tokenActivityHref } from "./tokens/holdings-links";

interface HomeWorkspaceProps {
  totalBalance: number | null;
  totalBalanceError: string | null;
  wallets: PaymentsDashboardWallet[];
  balances: CustodyWalletTokenBalance[];
  walletCount: number;
  issuedTokens: PaymentsIssuedTokenSymbol[];
  /** Contacts that name a row's counterparty, as on Transactions; a row without one shows its id. */
  counterparties?: readonly TransactionCounterpartyOption[];
  /** When the server read the balances; null when there is nothing to keep current. */
  balancesReadAtMs: number | null;
}

const BALANCE_ROW_COUNT = 3;

/**
 * The zero state's left column: the balance it will fill, and the one thing everything else
 * waits on. A token needs somewhere to be held and a payment somewhere to leave from; the token
 * is named only where the channel runs Issuance.
 */
function FirstWalletPrompt({
  canCreateWallet,
  issuanceEnabled,
}: {
  canCreateWallet: boolean;
  issuanceEnabled: boolean;
}) {
  const t = useTranslations();
  const canWrite = useCanWrite();
  const locale = useLocale();
  const href = useProjectHref();
  return (
    <section className="min-w-0" data-overview-section="balance">
      <h2 className="text-body text-secondary">
        {t("Shared.homeWorkspace.newDesign.totalBalance")}
      </h2>
      <p className="mt-1 text-amount font-medium text-primary tabular-nums">
        {formatCurrencyAmount(0, locale)}
      </p>
      <h3 className="mt-8 text-subheading font-medium text-primary">
        {t("Shared.homeWorkspace.newDesign.firstRunTitle")}
      </h3>
      <p className="mt-2 max-w-sm text-body text-secondary">
        {t(
          issuanceEnabled
            ? "Shared.homeWorkspace.newDesign.firstRunBody"
            : "Shared.homeWorkspace.newDesign.firstRunBodyPayments"
        )}
      </p>
      {canCreateWallet ? (
        <Button asChild variant="outline" className="mt-6 h-control-md">
          <Link href={href("/dashboard/wallets/setup")}>
            {t("Shared.homeWorkspace.createWallet")}
          </Link>
        </Button>
      ) : null}
      {/* Without this a read-only member is told to start with a wallet and offered no way. */}
      {!canCreateWallet && !canWrite ? (
        <div className="mt-6">
          <ReadOnlyEmptyNote />
        </div>
      ) : null}
    </section>
  );
}

/**
 * A census entry: its figure at 18px before its 14px word, linked to where it is counted. The
 * word is keyed by the figure, so a figure that lands or changes width replaces the word instead
 * of sliding it along: a slide counts as a layout shift, a replacement does not.
 */
function CensusLink({ href, figure, label }: { href: string; figure: string; label: string }) {
  return (
    <Link href={href} className="transition-colors hover:text-primary">
      <span className="text-subheading font-medium text-primary tabular-nums">{figure}</span>
      <Fragment key={figure}> {label}</Fragment>
    </Link>
  );
}

/**
 * The census entry for today: its volume in dollars, or how many payments it saw when one moved
 * a token with no price, marked as a floor ("20+") when the read stopped short of midnight.
 * Still loading, failed or unknown reads as a dash, never as a measured $0.00.
 */
function volumeCensusEntry(
  volume: TodaysVolumeFigure | null,
  locale: string,
  t: ReturnType<typeof useTranslations>
): { figure: string; label: string } {
  if (volume === null) {
    return { figure: "—", label: t("Shared.homeWorkspace.summary.volume") };
  }
  const floor = (figure: string, atLeast: boolean) =>
    atLeast ? t("Shared.homeWorkspace.summary.atLeast", { figure }) : figure;
  switch (volume.kind) {
    case "unknown":
      return { figure: "—", label: t("Shared.homeWorkspace.summary.volume") };
    case "usd":
      return {
        figure: floor(formatCurrencyAmount(volume.usd, locale), volume.atLeast),
        label: t("Shared.homeWorkspace.summary.volume"),
      };
    case "count":
      return {
        figure: floor(volume.count.toLocaleString(locale), volume.atLeast),
        label: t(
          volume.count === 1 && !volume.atLeast
            ? "Shared.homeWorkspace.summary.payments.one"
            : "Shared.homeWorkspace.summary.payments.other"
        ),
      };
    default:
      return assertNever(volume);
  }
}

/**
 * The top holdings' rows while their Earn positions are valued: the same 52px pitch, so the
 * census below stays put when the rows arrive, which may reorder once each one has its value.
 */
function BalanceRowsPlaceholder({ count }: { count: number }) {
  return (
    <ul aria-hidden="true" className="mt-8 space-y-2">
      {Array.from({ length: count }, (_, index) => index).map((index) => (
        <li key={index} className="flex min-w-0 items-center gap-4 py-1">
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
}

type OverviewRowsState = "valuing" | "rows" | "empty";

/** What the rows under the total show: placeholders while Earn positions value, the rows, or nothing. */
function overviewRowsState(valuing: boolean, rowCount: number): OverviewRowsState {
  if (rowCount === 0) return "empty";
  return valuing ? "valuing" : "rows";
}

function OverviewBalanceRows({
  state,
  rows: topBalances,
  issuedTokensByMint,
  receiptTokens,
}: {
  state: OverviewRowsState;
  rows: CustodyWalletTokenBalance[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  receiptTokens: ReadonlyMap<string, string>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  switch (state) {
    case "empty":
      return null;
    case "valuing":
      return <BalanceRowsPlaceholder count={topBalances.length} />;
    case "rows":
      return (
        // 52px rows: a 36px mark beside a 16px name over its 14px amount, 8px apart.
        <ul className="mt-8 space-y-2">
          {topBalances.map((balance) => {
            const resolved = resolveTokenByMint(
              balance.mint,
              issuedTokensByMint,
              receiptTokens.get(balance.mint) ?? balance.token
            );
            const label = balanceTokenLabel(resolved.tokenName);
            const usdValue = resolveUsdBalanceValue(balance);
            return (
              <li key={`${balance.token}-${balance.mint}`}>
                <Link
                  href={href(tokenActivityHref(balance.mint))}
                  className="-mx-2 flex min-w-0 items-center gap-4 rounded-control px-2 py-1 transition-colors hover:bg-fill-subtle focus-visible:outline-2 focus-visible:-outline-offset-2"
                >
                  <TokenMark
                    mint={resolved.mint}
                    symbol={resolved.tokenName}
                    logoUrl={resolved.metadataImageUrl}
                    size="lg"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-field text-primary" title={resolved.tokenName}>
                        {label}
                      </span>
                      {resolved.tokenId ? (
                        <Badge variant="outline" className="shrink-0">
                          {t("Shared.SharedComponents.sdpMintedToken")}
                        </Badge>
                      ) : null}
                      <UnknownMintBadge mint={balance.mint} issued={Boolean(resolved.tokenId)} />
                    </span>
                    <span className="block text-body text-secondary tabular-nums">
                      {formatListTokenAmount(balance.uiAmount, locale)}
                    </span>
                  </span>
                  {usdValue === null ? null : (
                    <span className="shrink-0 text-field text-primary tabular-nums">
                      {formatCurrencyAmount(usdValue, locale)}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      );
    default:
      return assertNever(state);
  }
}

/**
 * The populated left column, the same grammar as the Payments overview: the total at 40px, the
 * top holdings on 52px rows, and a census of wallets and tokens over today's volume.
 */
function BalanceSummary({
  totalBalance,
  totalBalanceError,
  stale,
  valuing,
  hasPricedValue,
  balances,
  walletCount,
  issuedTokensByMint,
  todaysVolume,
}: {
  totalBalance: number | null;
  totalBalanceError: string | null;
  /** The last re-read failed: the figures are the last good read, dimmed as on wallet cards. */
  stale: boolean;
  /** Earn positions are still being valued: the total and its rows hold until they land. */
  valuing: boolean;
  hasPricedValue: boolean;
  balances: CustodyWalletTokenBalance[];
  walletCount: number;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  /** Null while it loads or when the read failed: the census shows a dash, never $0.00. */
  todaysVolume: TodaysVolume | null;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  const issuedSymbolsByMint = Object.fromEntries(
    Object.entries(issuedTokensByMint).map(([mint, token]) => [mint, token.symbol])
  );
  const topBalances = selectTopAggregateBalanceRows(
    normalizeAggregateBalances(balances),
    issuedSymbolsByMint,
    BALANCE_ROW_COUNT
  );
  const heldTokenCount = countHeldTokens(balances);
  // A receipt token's own symbol is whatever its mint reports; Recent activity names it from Earn.
  const receiptTokens = useEarnReceiptTokens();
  const holdings = [
    {
      key: "wallets",
      href: DASHBOARD_SIDE_NAV_HREFS.wallets,
      figure: walletCount.toLocaleString(locale),
      label: t(
        walletCount === 1
          ? "Shared.homeWorkspace.summary.wallets.one"
          : "Shared.homeWorkspace.summary.wallets.other"
      ),
    },
    {
      key: "tokens",
      href: "/dashboard/tokens",
      figure: heldTokenCount.toLocaleString(locale),
      label: t(
        heldTokenCount === 1
          ? "Shared.homeWorkspace.summary.tokens.one"
          : "Shared.homeWorkspace.summary.tokens.other"
      ),
    },
  ];
  const volumeCensus = volumeCensusEntry(
    todaysVolume === null ? null : priceTodaysVolume(todaysVolume, balances),
    locale,
    t
  );

  return (
    <section className="min-w-0" data-overview-section="balance">
      <h2 className="text-body text-secondary">
        {t("Shared.homeWorkspace.newDesign.totalBalance")}
      </h2>
      {totalBalanceError ? (
        <>
          <p className="mt-1 text-amount font-medium text-primary">
            {t("Shared.homeWorkspace.unavailable")}
          </p>
          <p className="mt-2 text-body text-error">{totalBalanceError}</p>
        </>
      ) : valuing || hasPricedValue ? (
        // While positions are valued the total holds its place, even when receipt tokens are
        // the only holding and nothing is priced yet.

        <p
          className={`mt-1 flex items-center gap-2 text-amount font-medium tabular-nums ${stale ? "text-muted" : "text-primary"}`}
        >
          <UsdTotal
            value={totalBalance}
            pending={valuing}
            pendingLabel={t("Shared.SharedComponents.loading")}
          />
          {stale ? <span className="sr-only"> {t("DashboardCustody.stale")}</span> : null}
          {valuing ? null : <UnpricedHoldingsHint balances={balances} />}
        </p>
      ) : (
        // Holding only unpriced tokens (an organization's own issuance) has no dollar total;
        // $0.00 beside real holdings would read as a broken figure rather than an absent one.
        <>
          <p className="mt-1 text-subheading font-medium text-primary">
            {t("Shared.homeWorkspace.heroUnpricedTitle")}
          </p>
          <p className="mt-1 text-body text-tertiary">
            {t("Shared.homeWorkspace.heroUnpricedBody")}
          </p>
        </>
      )}
      <OverviewBalanceRows
        state={overviewRowsState(valuing, topBalances.length)}
        rows={topBalances}
        issuedTokensByMint={issuedTokensByMint}
        receiptTokens={receiptTokens}
      />
      {topBalances.length > 0 ? (
        // The list shows the largest few; every holding, with its share, is on the Holdings page.
        <Link
          href={href("/dashboard/tokens")}
          className="mt-4 inline-block text-body text-secondary underline-offset-4 hover:text-primary hover:underline"
          data-overview-view-holdings
        >
          {t("Shared.homeWorkspace.viewAllHoldings")}
        </Link>
      ) : null}
      <div className="mt-9 border-t border-border-default pt-6">
        {/*
          Wallets and tokens over today's volume at every width. No column holds all three on one
          line once the figures grow, and a line that wrapped only when the volume read landed
          would push every section below it down.
        */}
        <p className="flex flex-col items-start gap-1 text-body text-secondary">
          {/* The counts read at 18px over their 14px words, on one baseline. */}
          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            {holdings.map((item, index) => (
              <Fragment key={item.key}>
                {index > 0 ? (
                  <span aria-hidden="true" className="text-tertiary">
                    ·
                  </span>
                ) : null}
                <CensusLink href={href(item.href)} figure={item.figure} label={item.label} />
              </Fragment>
            ))}
          </span>
          <CensusLink
            href={href(DASHBOARD_PAYMENTS_SUBNAV_HREFS.transactions)}
            figure={volumeCensus.figure}
            label={volumeCensus.label}
          />
        </p>
      </div>
    </section>
  );
}

interface OverviewTile {
  key: string;
  href: string;
  icon: typeof WalletIcon;
  label: MessageKey;
  description: MessageKey;
}

/** Up to four tinted tiles that start the organization's main flows, two to a row. */
function OverviewActions({ tiles }: { tiles: readonly OverviewTile[] }) {
  const t = useTranslations();
  const href = useProjectHref();
  if (tiles.length === 0) return null;
  return (
    <section
      className={dashboardOverviewTilesClassName}
      aria-label={t("Shared.homeWorkspace.actionsLabel")}
      data-overview-section="actions"
    >
      {tiles.map((tile) => (
        <ActionTile
          key={tile.key}
          href={href(tile.href)}
          icon={tile.icon}
          label={t(tile.label)}
          description={t(tile.description)}
        />
      ))}
    </section>
  );
}

/** The newest rows of the ledger: Home lists what Transactions lists first, read the same way. */
const RECENT_TRANSACTIONS_QUERY = "limit=10";
/** Once a minute while nothing is updating, as Home read activity before. */
const RECENT_TRANSACTIONS_REFRESH_MS = 60_000;

/**
 * Recent activity: the first rows of `/v1/transactions`, drawn as Transactions draws them, under
 * the same cache entry its list would use for the same query. While SDP is still recording a
 * wallet's deposits the list says so and reads again, and never claims there is nothing.
 */
function RecentActivity({
  enabled,
  emptyMessage,
  issuedTokensByMint,
  counterpartyNames,
  showSeeAll,
}: {
  enabled: boolean;
  emptyMessage: string;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  counterpartyNames: ReadonlyMap<string, string>;
  showSeeAll: boolean;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  const { data, error } = useRecentTransactions(enabled);
  const updating = isUpdatingDeposits(data);
  const rows = data?.transactions ?? [];
  return (
    <section
      aria-labelledby="overview-activity-title"
      data-overview-section="activity"
      className="min-w-0"
    >
      <div className="flex items-center justify-between gap-4">
        <h2 id="overview-activity-title" className="text-subheading font-medium text-primary">
          {t("Shared.homeWorkspace.recentActivity")}
        </h2>
        {showSeeAll ? (
          <Button asChild variant="outline" size="sm">
            <Link href={href(DASHBOARD_PAYMENTS_SUBNAV_HREFS.transactions)}>
              {t("Shared.homeWorkspace.seeAllActivity")}
            </Link>
          </Button>
        ) : null}
      </div>
      {updating && rows.length > 0 ? (
        <p className="mt-2 text-meta text-tertiary" role="status">
          {t("DashboardPayments.transactions.updatingActivity")}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <div className="mt-3">
          <TransactionsTable
            transactions={rows}
            issuedTokensByMint={issuedTokensByMint}
            counterpartyNames={counterpartyNames}
          />
        </div>
      ) : (
        <RecentActivityNotice
          data={data}
          error={error}
          updating={updating}
          emptyMessage={emptyMessage}
        />
      )}
    </section>
  );
}

/**
 * The first rows of the ledger, read every minute, and every few seconds while SDP is still
 * recording a wallet's deposits. This read alone watches the update for Home, and re-reads
 * today's volume when it ends, so the deposits it recorded count there too.
 */
function useRecentTransactions(enabled: boolean) {
  const response = useDepositSyncSWR<TransactionsPageResult>(
    enabled ? paymentsQueryKeys.transactions({ query: RECENT_TRANSACTIONS_QUERY }) : null,
    () => fetchTransactionsPageFromDashboard(RECENT_TRANSACTIONS_QUERY),
    RECENT_TRANSACTIONS_REFRESH_MS
  );
  const { mutate } = useSWRConfig();
  const updating = isUpdatingDeposits(response.data);
  const wasUpdating = useRef(updating);
  useEffect(() => {
    if (wasUpdating.current && !updating) void mutate(homeQueryKeys.volume());
    wasUpdating.current = updating;
  }, [updating, mutate]);
  return response;
}

/** What Recent activity says when it has no rows to show: failed, loading, updating or empty. */
function RecentActivityNotice({
  data,
  error,
  updating,
  emptyMessage,
}: {
  data: TransactionsPageResult | undefined;
  error: Error | undefined;
  updating: boolean;
  emptyMessage: string;
}) {
  const t = useTranslations();
  if (error !== undefined && data === undefined) {
    return (
      <p className="mt-4 text-body text-error">
        {readApiErrorMessage(error) || t("Shared.homeWorkspace.activityUnavailable")}
      </p>
    );
  }
  if (updating) {
    return (
      <p className="mt-4 text-body text-tertiary" role="status">
        {t("DashboardPayments.transactions.updatingActivity")}
      </p>
    );
  }
  return (
    <p className="mt-4 text-body text-tertiary">
      {data === undefined ? t("Shared.homeWorkspace.loadingRecentActivity") : emptyMessage}
    </p>
  );
}

/**
 * Today's volume, totalled by the ledger: the same payments and deposits Recent activity lists.
 * Before the first wallet the census is not on screen, so `enabled` is false and nothing is read.
 */
function useTodaysVolume(enabled: boolean): TodaysVolume | null {
  const { data, error } = useTodaysVolumeSummary(enabled);
  // A failed read shows a dash, never a measured $0.00 or the last good total.
  return error || data === undefined ? null : todaysVolumeFromSummary(data);
}

/**
 * The Overview's balance column, kept current (`useHomeBalances`), with Earn receipt tokens
 * counted at their deposit-token value, as on Payments and each wallet: the API totals what it
 * priced, and `valuing` holds the column until the positions read lands, so the total appears
 * once, whole.
 */
function useOverviewBalances(
  server: HomeBalances,
  readAtMs: number | null,
  wallets: PaymentsDashboardWallet[]
): HomeBalances & { stale: boolean; valuing: boolean } {
  // A failed server read leaves the count unknown; keep reading until one lands.
  const keepCurrent = server.walletCount > 0 || server.totalBalanceError !== null;
  const read = useHomeBalances(server, keepCurrent ? readAtMs : null);
  const { balances, valuing } = useProjectValuedBalances(read.balances, wallets);
  const valued = balances.some((balance, index) => balance !== read.balances[index]);
  return {
    ...read,
    balances,
    totalBalance: valued ? resolveTotalBalance(balances) : read.totalBalance,
    valuing,
  };
}

/**
 * The Overview: setup while it is unfinished, the organization's balance beside the flows it can
 * start, approvals waiting on the viewer, Solana network context, and the latest activity.
 * Before the first wallet the balance column becomes the prompt to create one and the activity
 * list stays out, since there is nothing it could show.
 */
export function HomeWorkspace({
  wallets,
  issuedTokens,
  counterparties = [],
  balancesReadAtMs,
  ...serverBalances
}: HomeWorkspaceProps) {
  const t = useTranslations();
  const { totalBalance, totalBalanceError, balances, walletCount, stale, valuing } =
    useOverviewBalances(serverBalances, balancesReadAtMs, wallets);
  const { dashboardAccess, flags } = useDashboardWorkspace();
  const { capabilities } = dashboardAccess;
  const heroState = resolveHomeHeroState({
    walletCount,
    balances,
    totalBalance,
    balancesUnavailable: totalBalanceError !== null,
  });
  const firstRun = heroState.kind === "first_run";
  const issuedTokensByMint = Object.fromEntries(
    issuedTokens.map((token) => [token.mintAddress, token])
  );
  const network = useOverviewNetwork();
  const todaysVolume = useTodaysVolume(!firstRun);
  // Recent activity names tokens as the balances and Earn do, not only the issued ones.
  const receiptTokens = useEarnReceiptTokens();
  const activityTokens = activityTokenNames(issuedTokensByMint, balances, receiptTokens);
  const counterpartyNames = new Map(
    counterparties.map((counterparty) => [counterparty.id, counterparty.name])
  );

  const canCreateWallet = flags.custody && capabilities.canManageCustody;
  const tiles: OverviewTile[] = [
    ...(canCreateWallet && !firstRun
      ? [
          {
            key: "wallet",
            href: "/dashboard/wallets/setup",
            icon: WalletIcon,
            label: "Shared.homeWorkspace.quickActionWallets",
            description: "Shared.homeWorkspace.newDesign.quickActionWalletsBody",
          } as const,
        ]
      : []),
    ...(flags.issuance && capabilities.canManageTokenWrite
      ? [
          {
            key: "token",
            href: "/dashboard/issuance/create",
            icon: CoinsIcon,
            label: "Shared.homeWorkspace.quickActionToken",
            description: "Shared.homeWorkspace.quickActionTokenBody",
          } as const,
        ]
      : []),
    ...(flags.payments && capabilities.canWrite && !firstRun
      ? [
          {
            key: "payment",
            href: DASHBOARD_PAYMENTS_SUBNAV_HREFS.pay,
            icon: ReceiptIcon,
            label: "Shared.homeWorkspace.quickActionPayments",
            description: payLineKey(flags.ramps),
          } as const,
        ]
      : []),
    ...(capabilities.canManageApiKeys
      ? [
          {
            key: "api-key",
            href: "/dashboard/api-keys/new",
            icon: KeyIcon,
            label: "Shared.homeWorkspace.quickActionApiKeys",
            description: "Shared.homeWorkspace.newDesign.quickActionApiKeysBody",
          } as const,
        ]
      : []),
  ];

  return (
    // 64px under the last section, as the other panels leave: the shell pads nothing at the
    // foot of a page, so Recent activity would otherwise end on the window's edge.
    <div className="flex w-full min-w-0 flex-col gap-16 pb-16" data-overview>
      <DashboardQuickStart variant="overview" />
      <div className={dashboardOverviewColumnsClassName}>
        {firstRun ? (
          <FirstWalletPrompt canCreateWallet={canCreateWallet} issuanceEnabled={flags.issuance} />
        ) : (
          <BalanceSummary
            totalBalance={totalBalance}
            totalBalanceError={totalBalanceError}
            stale={stale}
            valuing={valuing}
            hasPricedValue={heroState.kind === "populated" ? heroState.hasPricedValue : true}
            balances={balances}
            walletCount={walletCount}
            issuedTokensByMint={issuedTokensByMint}
            todaysVolume={todaysVolume}
          />
        )}
        <OverviewActions tiles={tiles} />
      </div>
      <OverviewNetwork {...network} />
      {firstRun ? null : (
        <RecentActivity
          enabled={!firstRun}
          emptyMessage={t(
            wallets.length === 0
              ? "Shared.homeWorkspace.createFirstWalletActivity"
              : "Shared.homeWorkspace.noRecentActivity"
          )}
          issuedTokensByMint={activityTokens}
          counterpartyNames={counterpartyNames}
          showSeeAll={flags.payments}
        />
      )}
    </div>
  );
}
