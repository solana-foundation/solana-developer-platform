"use client";

import type { DvpLegOutcome, DvpLegTransferKind, DvpTradeSide } from "@sdp/types/dvp";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { HeightReveal } from "@sdp/ui/height-reveal";
import { TableCell } from "@sdp/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@sdp/ui/tooltip";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import {
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  ClockIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  type LucideIcon,
  SnowflakeIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import { Fragment, type ReactNode, useState } from "react";
import { formatRelativeTime } from "@/app/(session)/dashboard/[projectId]/activity-format-utils";
import { formatTimestamp } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { EntityLink } from "@/components/entity-link";
import { TokenMark } from "@/components/token-mark";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import { useCopy } from "@/lib/use-copy";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { DvpCloseActions } from "./dvp-close-actions";
import { DvpNextStep } from "./dvp-next-step";
import { DvpStatusBadge } from "./dvp-status";
import {
  type DvpLegTransfer,
  type DvpPartyRef,
  type DvpTrade,
  type DvpTradeKind,
  type DvpTradeLeg,
  dvpTimestampToIso,
  formatLegAmount,
  formatLegAmountWithSymbol,
  frozenLegs,
  isDvpPartyView,
  isDvpTradeClosed,
  isDvpTradeOpen,
  legFundingRatio,
  legTransfers,
  overFundedLegs,
  u64WireAmount,
} from "./dvp-trade";
import { useDvpTradeActions } from "./use-dvp-trade-actions";

/**
 * An address with a copy affordance.
 *
 * Escrow addresses are the product: a counterparty funds a leg by sending an
 * ordinary transfer to one, so it has to leave this page intact. The full value
 * goes on the clipboard while the display stays shortened — copying a truncated
 * address would send tokens nowhere.
 */
function CopyableAddress({
  address,
  display,
  label,
  className,
}: {
  address: string;
  /** Text shown in place of the full value; the copy still takes the full value. */
  display?: string;
  label: string;
  className?: string;
}) {
  // 1500ms to match this page's other transient confirmations; the shared hook
  // is what the rest of the dashboard copies with.
  const { copied, copy } = useCopy(1500);

  return (
    <button
      className={cn(
        "inline-flex max-w-full items-start gap-1.5 rounded-md px-1.5 py-1 text-left font-mono text-secondary text-xs transition-colors hover:bg-fill-subtle hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong",
        className
      )}
      onClick={() => {
        // A clipboard the browser refuses is not worth an error state; the
        // address is still selectable in the title attribute.
        copy(address).catch(() => {});
      }}
      title={address}
      type="button"
    >
      {/* In full. These are the addresses a counterparty pays into and the
          accounts a trade is verified against — a shortened one cannot be
          checked against anything, and reading half of it is how somebody
          confirms the wrong account. `break-all` because base58 has no spaces
          to wrap at. */}
      <span className="break-all">{display === undefined ? address : display}</span>
      {copied ? (
        <CheckIcon aria-hidden className="h-3 w-3 shrink-0 text-success" />
      ) : (
        <CopyIcon aria-hidden className="h-3 w-3 shrink-0" />
      )}
      <span className="sr-only">{label}</span>
    </button>
  );
}

/**
 * The one thing true of this leg right now, as an icon and a label.
 *
 * Derived from the condition that actually fired rather than from a single
 * flag: an icon's accessible name is the whole of what a screen reader gets
 * from it, and a warning triangle captioned for the wrong reason is worse than
 * no icon at all.
 */
function legStatus(leg: DvpTradeLeg): {
  Icon: LucideIcon;
  tone: string;
  bar: string;
  key: MessageKey;
} {
  switch (leg.outcome) {
    case "delivered":
      return {
        Icon: CircleCheckIcon,
        tone: "text-success",
        bar: "bg-success",
        key: "DashboardMarkets.dvp.legDelivered",
      };
    case "refunded":
      return {
        Icon: CircleCheckIcon,
        tone: "text-tertiary",
        bar: "bg-fill-strong",
        key: "DashboardMarkets.dvp.legRefunded",
      };
    case "closed":
      return {
        Icon: CircleCheckIcon,
        tone: "text-tertiary",
        bar: "bg-fill-strong",
        key: "DashboardMarkets.dvp.legClosed",
      };
    case "expired":
      return {
        Icon: ClockIcon,
        tone: "text-warning",
        bar: "bg-warning",
        key: "DashboardMarkets.dvp.legExpired",
      };
    case "frozen":
      return {
        Icon: SnowflakeIcon,
        tone: "text-warning",
        bar: "bg-warning",
        key: "DashboardMarkets.dvp.legFrozen",
      };
    case "overfunded":
      return {
        Icon: TriangleAlertIcon,
        tone: "text-warning",
        bar: "bg-warning",
        key: "DashboardMarkets.dvp.legOverFunded",
      };
    case "funded":
      return {
        Icon: CircleCheckIcon,
        tone: "text-success",
        bar: "bg-success",
        key: "DashboardMarkets.dvp.legFunded",
      };
    case "reclaimed":
      return {
        Icon: ClockIcon,
        tone: "text-warning",
        bar: "bg-warning",
        key: "DashboardMarkets.dvp.legReclaimed",
      };
    case "recoverable":
      return {
        Icon: TriangleAlertIcon,
        tone: "text-warning",
        bar: "bg-warning",
        key: "DashboardMarkets.dvp.legRecoverable",
      };
    case "awaiting":
    case "partial":
      return {
        Icon: ClockIcon,
        tone: "text-tertiary",
        bar: "bg-info",
        key: "DashboardMarkets.dvp.legAwaiting",
      };
    default: {
      const unreachable: never = leg.outcome;
      throw new Error(`Unhandled DvP leg outcome ${String(unreachable)}`);
    }
  }
}

/**
 * The caption for a leg held by a bare external address: a party of the trade,
 * named by its slot. Wallets and registered counterparties are linked instead
 * ({@link PartyLink}).
 */
function holderLabel(t: ReturnType<typeof useTranslations>, side: DvpTradeSide): string {
  return t(side === "a" ? "DashboardMarkets.dvp.legPartyA" : "DashboardMarkets.dvp.legPartyB");
}

/**
 * Which words the exchange summary uses for each side.
 *
 * Past tense once the trade settled; a cancelled trade delivered nothing. A
 * bilateral trade is two of the caller's
 * own legs going the other way, so "you deliver" / "you receive" has no single
 * referent — the party words are the honest ones there, and for an agent too.
 */
function exchangeLabelKeys(
  kind: DvpTradeKind,
  settled: boolean
): { given: MessageKey; taken: MessageKey } {
  if (kind === "principal") {
    return settled
      ? { given: "DashboardMarkets.dvp.youDelivered", taken: "DashboardMarkets.dvp.youReceived" }
      : { given: "DashboardMarkets.dvp.youDeliver", taken: "DashboardMarkets.dvp.youReceive" };
  }
  return settled
    ? {
        given: "DashboardMarkets.dvp.summaryPartyADelivered",
        taken: "DashboardMarkets.dvp.summaryPartyBDelivered",
      }
    : {
        given: "DashboardMarkets.dvp.summaryPartyADelivers",
        taken: "DashboardMarkets.dvp.summaryPartyBDelivers",
      };
}

/** "You deliver 100 UDVP · you receive 100 USDC", from the caller's side. */
function ExchangeSummary({ trade }: { trade: DvpTrade }) {
  const t = useTranslations();
  const labels = exchangeLabelKeys(trade.kind, trade.status === "settled");
  // On a principal trade the caller's leg is "given"; the party words are
  // fixed to A then B and need no swap.
  const [given, taken] =
    trade.kind === "principal" && trade.legs.b.party.wallet !== null
      ? [trade.legs.b, trade.legs.a]
      : [trade.legs.a, trade.legs.b];
  return (
    <span className="text-secondary text-sm">
      {t(labels.given)} {formatLegAmountWithSymbol(given.amount, given.decimals, given.symbol)} ·{" "}
      {t(labels.taken)} {formatLegAmountWithSymbol(taken.amount, taken.decimals, taken.symbol)}
    </span>
  );
}

/** The line under the amount: progress while open, the outcome once closed. */
function legProgressCaption(
  t: ReturnType<typeof useTranslations>,
  outcome: DvpLegOutcome,
  held: string,
  target: string
): string {
  switch (outcome) {
    case "delivered":
      return t("DashboardMarkets.dvp.deliveredLabel");
    case "refunded":
      return t("DashboardMarkets.dvp.refundedLabel");
    case "closed":
      return t("DashboardMarkets.dvp.closedLabel");
    case "awaiting":
    case "partial":
    case "funded":
    case "overfunded":
    case "frozen":
    case "reclaimed":
    case "recoverable":
    case "expired":
      return `${held} / ${target}`;
  }
}

/**
 * Where this party pays in, as a permanent footer under the progress it feeds,
 * so both legs keep the same shape. Once the leg can no longer receive (funded,
 * frozen, or the trade closed) the address goes, since it would only invite
 * tokens somewhere they bounce, and the transfer this organization sent takes
 * its place.
 */
/**
 * The footer's tinted box: a caption line that carries the leg's one quiet
 * action at its right, then the value at full width, so an address never has to
 * share its line with a button and both legs keep the same height.
 */
function LegFooterFrame({
  caption,
  children,
  trailing,
}: {
  caption: string;
  children: ReactNode;
  trailing: ReactNode | undefined;
}) {
  return (
    <div className="mt-4 flex flex-col gap-1 rounded-lg bg-fill-subtle px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[11px] text-tertiary">{caption}</span>
        {trailing}
      </div>
      {children}
    </div>
  );
}

/** Each movement's label, by what the trade can tell it was. */
const TRANSFER_KIND_KEYS = {
  deposit: "DashboardMarkets.dvp.transferDeposit",
  reclaim: "DashboardMarkets.dvp.transferReclaim",
  delivery: "DashboardMarkets.dvp.transferDelivery",
  refund: "DashboardMarkets.dvp.transferRefund",
  recovery: "DashboardMarkets.dvp.transferRecovery",
  withdrawal: "DashboardMarkets.dvp.transferWithdrawal",
} as const satisfies Record<DvpLegTransferKind, MessageKey>;

/** One movement: what it was, how much, when, and its transaction. */
function LegTransferRow({
  cluster,
  leg,
  transfer,
}: {
  cluster: SolanaCluster;
  leg: DvpTradeLeg;
  transfer: DvpLegTransfer;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const DirectionIcon = transfer.direction === "in" ? ArrowDownLeftIcon : ArrowUpRightIcon;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-1 text-xs">
      {/* What and how much wrap as two whole units on a phone, never mid-amount,
          and the time keeps its own column. */}
      <span className="flex flex-wrap items-center gap-x-3">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-primary">
          <DirectionIcon aria-hidden className="h-3 w-3 shrink-0 text-tertiary" />
          {t(TRANSFER_KIND_KEYS[transfer.kind])}
        </span>
        <span className="whitespace-nowrap text-secondary tabular-nums">
          {formatLegAmountWithSymbol(transfer.amount, leg.decimals, leg.symbol)}
        </span>
      </span>
      <span className="inline-flex items-center gap-1.5 text-tertiary tabular-nums">
        {transfer.blockTime === null ? null : (
          <span>{formatTimestamp(transfer.blockTime, t, locale, timeZone)}</span>
        )}
        <a
          aria-label={t("DashboardMarkets.dvp.viewTransaction")}
          className="text-secondary hover:text-primary"
          href={explorerTxUrl(transfer.signature, cluster)}
          rel="noreferrer noopener"
          target="_blank"
        >
          <ExternalLinkIcon aria-hidden className="h-3 w-3 shrink-0" />
        </a>
      </span>
    </li>
  );
}

/**
 * Every movement in and out of the escrow, oldest first: each deposit, whoever
 * sent it, and what a reclaim, the settlement or the cancellation took out.
 */
function LegTransferList({
  cluster,
  leg,
  transfers,
}: {
  cluster: SolanaCluster;
  leg: DvpTradeLeg;
  transfers: readonly DvpLegTransfer[];
}) {
  const t = useTranslations();
  const [visibleCount, setVisibleCount] = useState(5);
  const earlierCount = Math.max(0, transfers.length - visibleCount);
  return (
    <div className="space-y-2">
      {earlierCount > 0 ? (
        <Button variant="ghost" size="sm" onClick={() => setVisibleCount((count) => count + 5)}>
          {t("DashboardMarkets.dvp.showEarlierTransfers", { count: earlierCount })}
        </Button>
      ) : null}
      <ul className="flex flex-col">
        {transfers.slice(-visibleCount).map((transfer) => (
          <LegTransferRow
            cluster={cluster}
            key={transfer.signature}
            leg={leg}
            transfer={transfer}
          />
        ))}
      </ul>
    </div>
  );
}

function LegFundingFooter({
  cluster,
  leg,
  receiving,
  reclaim,
}: {
  cluster: SolanaCluster;
  leg: DvpTradeLeg;
  receiving: boolean;
  /** Pull the deposit back, when the caller holds this leg and its escrow holds something. */
  reclaim: ReactNode | undefined;
}) {
  const t = useTranslations();
  const transfers = legTransfers(leg);
  const history =
    transfers !== null && transfers.length > 0 ? (
      <LegTransferList cluster={cluster} leg={leg} transfers={transfers} />
    ) : null;

  if (receiving) {
    return (
      <LegFooterFrame caption={t("DashboardMarkets.dvp.escrowLabel")} trailing={reclaim}>
        <span className="inline-flex items-center gap-1.5">
          <CopyableAddress
            address={leg.escrow}
            className="px-0 hover:bg-transparent"
            label={t("DashboardMarkets.dvp.escrowLabel")}
          />
          <a
            aria-label={t("DashboardMarkets.dvp.escrowLabel")}
            className="text-secondary hover:text-primary"
            href={explorerAddressUrl(leg.escrow, cluster)}
            rel="noreferrer noopener"
            target="_blank"
          >
            <ExternalLinkIcon aria-hidden className="h-3 w-3 shrink-0" />
          </a>
        </span>
        {history}
      </LegFooterFrame>
    );
  }

  if (history !== null) {
    return (
      <LegFooterFrame caption={t("DashboardMarkets.dvp.transfersLabel")} trailing={reclaim}>
        {history}
      </LegFooterFrame>
    );
  }

  return (
    <LegFooterFrame caption={t("DashboardMarkets.dvp.txFunding")} trailing={reclaim}>
      <span className="py-1 text-secondary text-xs">
        {leg.funding !== null && (u64WireAmount(leg.funding.observedAmount) ?? 0n) > 0n
          ? t("DashboardMarkets.dvp.txFundingExternal")
          : t("DashboardMarkets.dvp.txFundingNone")}
      </span>
    </LegFooterFrame>
  );
}

/**
 * The numbers and flags a leg card renders, decided outside the component so the
 * card itself only lays them out.
 *
 * The chip flags the exceptional: an ordinary open or funded leg already says
 * so through its progress bar. A delivered leg reads full and a refunded or
 * closed one empty, whatever its escrow last held.
 */
function legCardFigures(leg: DvpTradeLeg): {
  chip: boolean;
  held: string;
  percent: number;
  receiving: boolean;
  target: string;
} {
  const outcome = leg.outcome;
  let ratio: number | null;
  if (outcome === "delivered") {
    ratio = 1;
  } else if (outcome === "refunded" || outcome === "closed") {
    ratio = 0;
  } else {
    ratio = legFundingRatio(leg);
  }
  const receiving = outcome === "awaiting" || outcome === "partial";
  return {
    chip: !receiving && outcome !== "funded",
    held: leg.funding ? formatLegAmount(leg.funding.observedAmount, leg.decimals) : "0",
    percent: ratio === null ? 0 : Math.round(Math.min(ratio, 1) * 100),
    receiving,
    target: formatLegAmount(leg.amount, leg.decimals),
  };
}

/**
 * One leg as a fund manager reads it: what it is, who holds it, whether it has
 * arrived, and the transaction that brought it. No addresses; those live in the
 * on-chain details at the foot of the page.
 */
function LegCard({
  action,
  reclaim,
  cluster,
  leg,
  side,
}: {
  action: ReactNode | undefined;
  reclaim: ReactNode | undefined;
  cluster: SolanaCluster;
  leg: DvpTradeLeg;
  side: DvpTradeSide;
}) {
  const t = useTranslations();
  const outcome = leg.outcome;
  const status = legStatus(leg);
  const { chip, held, percent, receiving, target } = legCardFigures(leg);

  return (
    // Side by side, the two cards share row tracks (subgrid), so a taller row in
    // one — the signing hint, a token name, an escrow box — never shifts the
    // other. Spacing stays on the rows' own margins; the parent's row gap is
    // zeroed at md so the shared tracks add none of their own.
    <section className="flex flex-col rounded-2xl border border-border-default bg-surface-raised p-5 md:row-span-5 md:grid md:grid-rows-subgrid">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 className="flex flex-wrap items-center gap-x-2 font-medium text-base text-primary leading-6">
          {t(side === "a" ? "DashboardMarkets.dvp.legA" : "DashboardMarkets.dvp.legB")}
          {chip ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 font-normal text-xs leading-6",
                status.tone
              )}
            >
              <status.Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
              {t(status.key)}
            </span>
          ) : null}
        </h3>
        <span className="flex flex-col items-end text-sm text-tertiary">
          {leg.party.wallet || leg.party.counterparty ? (
            <PartyLink party={leg.party} />
          ) : (
            holderLabel(t, side)
          )}
          {/* Next to the party, not the button: the restriction belongs to the
              wallet, and the disabled button already says the action is off. */}
          {(action !== undefined || reclaim !== undefined) &&
          leg.party.actionWallet?.isRuntimeExecutionAllowed !== true ? (
            <span className="text-warning text-xs">
              {t("DashboardCustody.signingDisabledTitle")}
            </span>
          ) : null}
        </span>
      </div>

      {/* min-h-10 is the button's height, so a card without one keeps its
          progress bar level with a card that has one. */}
      <div className="mt-5 flex min-h-10 items-center gap-3">
        <TokenMark logoUrl={leg.imageUrl} mint={leg.mint} size="md" symbol={leg.symbol} />
        <div>
          <p className="font-semibold text-3xl text-primary tracking-tight tabular-nums">
            {target}
            {leg.symbol ? (
              <span className="ml-2 font-medium text-secondary text-xl">{leg.symbol}</span>
            ) : null}
          </p>
          {leg.name !== null && leg.name !== leg.symbol ? (
            <p className="mt-1 text-secondary text-sm">{leg.name}</p>
          ) : null}
        </div>
        {/* On the amount row, not under the progress bar: a card with an
            action stays the same height as one without, so the two legs
            line up. */}
        {action ? <div className="ml-auto shrink-0">{action}</div> : null}
      </div>

      <div className="mt-5 flex items-center justify-between text-secondary text-xs tabular-nums">
        <span>{legProgressCaption(t, outcome, held, target)}</span>
        <span>{percent}%</span>
      </div>
      <div
        aria-label={t("DashboardMarkets.dvp.fundedLabel")}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-fill-subtle"
        role="progressbar"
      >
        <div className={cn("h-full rounded-full", status.bar)} style={{ width: `${percent}%` }} />
      </div>

      <LegFundingFooter cluster={cluster} leg={leg} receiving={receiving} reclaim={reclaim} />
    </section>
  );
}

/**
 * A table cell for an on-chain value: the full address or signature with copy,
 * and a way out to the explorer. Full, not shortened — in a column of values a
 * reader compares against a wallet or an explorer, half of one is no use.
 */
function ChainValueCell({ value, href }: { value: string; href: string }) {
  const t = useTranslations();
  return (
    <span className="flex flex-wrap items-center gap-x-2">
      <CopyableAddress
        address={value}
        className="px-0 hover:bg-transparent"
        label={t("DashboardMarkets.dvp.detailsAddress")}
      />
      <a
        aria-label={t("DashboardMarkets.dvp.viewOnExplorer")}
        className="text-tertiary hover:text-primary"
        href={href}
        rel="noreferrer noopener"
        target="_blank"
      >
        <ExternalLinkIcon aria-hidden className="h-3 w-3" />
      </a>
    </span>
  );
}

/** The link to a party's own page, when it is a wallet or a registered counterparty. */
function PartyLink({ party }: { party: DvpPartyRef }) {
  const t = useTranslations();
  const href = useProjectHref();
  const wallet = party.actionWallet ?? party.wallet;
  if (wallet) {
    return (
      <EntityLink href={href(`/dashboard/wallets/${encodeURIComponent(wallet.id)}`)}>
        {wallet.name === null ? t("DashboardMarkets.dvp.partySdpWallet") : wallet.name}
      </EntityLink>
    );
  }
  if (party.counterparty) {
    return (
      <EntityLink
        href={href(`/dashboard/payments/counterparty/${encodeURIComponent(party.counterparty.id)}`)}
      >
        {party.counterparty.label}
      </EntityLink>
    );
  }
  return null;
}

/**
 * Every account and transaction behind the trade, folded away.
 *
 * The page above answers a fund manager's questions without an address in
 * sight. The escrow addresses still have to be reachable, because paying into
 * one is how a counterparty funds a leg, and everything else here is what an
 * ops person or an on-chain enthusiast checks the trade against. Closed by
 * default; the table mounts on open and slides in, so nothing below it jumps.
 */
function OnChainDetails({ cluster, trade }: { cluster: SolanaCluster; trade: DvpTrade }) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const accounts: { role: ReactNode; address: string }[] = [
    { role: t("DashboardMarkets.dvp.onChainAddress"), address: trade.swapDvp },
    {
      role: (
        <span className="flex items-center gap-2">
          {t("DashboardMarkets.dvp.legPartyA")}
          <PartyLink party={trade.legs.a.party} />
        </span>
      ),
      address: trade.legs.a.party.address,
    },
    {
      role: (
        <span className="flex items-center gap-2">
          {t("DashboardMarkets.dvp.legPartyB")}
          <PartyLink party={trade.legs.b.party} />
        </span>
      ),
      address: trade.legs.b.party.address,
    },
    { role: t("DashboardMarkets.dvp.escrowA"), address: trade.legs.a.escrow },
    { role: t("DashboardMarkets.dvp.escrowB"), address: trade.legs.b.escrow },
    // Where each party's proceeds land at settlement. Usually the party itself;
    // an execution desk may name another account, and a forged trade will.
    { role: t("DashboardMarkets.dvp.receivesAtA"), address: trade.legs.a.settlementDestination },
    { role: t("DashboardMarkets.dvp.receivesAtB"), address: trade.legs.b.settlementDestination },
  ];
  const transactions = [
    { role: t("DashboardMarkets.dvp.txCreate"), signature: trade.createSignature },
    { role: t("DashboardMarkets.dvp.txClose"), signature: trade.closeSignature },
  ].flatMap((row) => (row.signature ? [{ role: row.role, signature: row.signature }] : []));

  return (
    <section>
      <button
        aria-expanded={open}
        className="flex items-center gap-1.5 font-medium text-primary text-sm"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("h-4 w-4 text-tertiary transition-transform", open && "rotate-90")}
        />
        {t("DashboardMarkets.dvp.onChainDetails")}
      </button>
      <AnimatePresence initial={false}>
        {open ? (
          <HeightReveal key="on-chain-details">
            {/* Padding, not margin: the reveal measures its child's offsetHeight,
                and a top margin collapses out of that, clipping the table's
                last row by the same amount. */}
            <div className="overflow-x-auto pt-4">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[30%]">
                      {t("DashboardMarkets.dvp.detailsRole")}
                    </TableHead>
                    <TableHead>{t("DashboardMarkets.dvp.detailsAddress")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {accounts.map((row) => (
                    <TableRow key={row.address + String(row.role)}>
                      <TableCell className="text-secondary text-sm">{row.role}</TableCell>
                      <TableCell>
                        <ChainValueCell
                          href={explorerAddressUrl(row.address, cluster)}
                          value={row.address}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                  {transactions.map((row) => (
                    <TableRow key={row.signature}>
                      <TableCell className="text-secondary text-sm">{row.role}</TableCell>
                      <TableCell>
                        <ChainValueCell
                          href={explorerTxUrl(row.signature, cluster)}
                          value={row.signature}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                  {trade.refString ? (
                    <TableRow>
                      <TableCell className="text-secondary text-sm">
                        {t("DashboardMarkets.dvp.fieldRef")}
                      </TableCell>
                      <TableCell className="text-primary text-sm">{trade.refString}</TableCell>
                    </TableRow>
                  ) : null}
                </TableBody>
              </Table>
            </div>
          </HeightReveal>
        ) : null}
      </AnimatePresence>
    </section>
  );
}

/**
 * A moment written out in full for one zone, with the zone's name split off so
 * two zones can be laid out as aligned columns.
 */
function formatZoned(date: Date, timeZone: string | undefined): { when: string; zone: string } {
  const parts = new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    timeZoneName: "short",
  }).formatToParts(date);
  const zone = parts.find((part) => part.type === "timeZoneName");
  const when = parts
    .filter((part) => part.type !== "timeZoneName")
    .map((part) => part.value)
    .join("")
    .trim()
    .replace(/,$/, "");
  return { when, zone: zone ? zone.value : "" };
}

/**
 * One dated fact about the trade: a label, the time in the reader's zone
 * (`useTimeZone`, so the server render and hydration agree), and an info mark
 * whose tooltip spells the exact moment out in the reader's zone and in UTC.
 */
function TimestampFact({
  label,
  iso,
  children,
}: {
  label: string;
  iso: string;
  /** Anything to say after the time, such as a countdown. */
  children?: ReactNode;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const date = new Date(iso);
  return (
    <span className="flex items-center gap-1.5">
      <span>{label}</span>
      <span className="text-secondary">{formatTimestamp(iso, t, locale, timeZone)}</span>
      {children}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            aria-label={t("DashboardMarkets.dvp.exactTime")}
            className="text-tertiary hover:text-primary"
            type="button"
          >
            <InfoIcon aria-hidden className="h-3.5 w-3.5" />
          </button>
        </TooltipTrigger>
        <TooltipContent className="text-xs tabular-nums" side="bottom">
          <span className="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5">
            {[formatZoned(date, undefined), formatZoned(date, "UTC")].map((zoned) => (
              <Fragment key={zoned.zone}>
                <span>{zoned.when}</span>
                <span className="text-right text-tertiary">{zoned.zone}</span>
              </Fragment>
            ))}
          </span>
        </TooltipContent>
      </Tooltip>
    </span>
  );
}

/** A warning callout's title line: the mark beside the words, the explanation beneath. */
function WarningTitle({ Icon, label }: { Icon: LucideIcon; label: string }) {
  // flex, not inline-flex: an inline box sits on the text baseline and grows
  // the title line by its descender, which pushed the title 3px lower than
  // the body's bottom padding.
  return (
    <span className="flex items-center gap-1.5">
      <Icon aria-hidden className="h-4 w-4 shrink-0" />
      {label}
    </span>
  );
}

/**
 * Everything wrong with a trade that is worth saying before somebody acts.
 *
 * Its own component because these are three independent conditions that share
 * only a position on the page, and holding them inline meant the workspace's
 * control flow was mostly this. Each decides for itself whether it applies.
 */
function TradeWarnings({ trade }: { trade: DvpTrade }) {
  const t = useTranslations();
  const frozen = frozenLegs(trade);
  const overFunded = overFundedLegs(trade);
  // A leg paying out somewhere other than the address that funds it.
  // Legitimate and ordinary for an execution desk, and simultaneously the
  // exact shape of a forged trade: create is permissionless and the economic
  // terms are not bound by the trade's address, so anyone can publish a trade
  // naming you with the proceeds pointed at themselves. Rendering the redirect
  // silently is what would make that work.
  const redirected = [trade.legs.a, trade.legs.b].filter(
    (leg) => leg.settlementDestination !== leg.party.address
  );

  return (
    <>
      {redirected.length > 0 ? (
        <Callout
          title={
            <WarningTitle
              Icon={TriangleAlertIcon}
              label={t("DashboardMarkets.dvp.destinationDiffersTitle")}
            />
          }
          variant="warning"
        >
          {t("DashboardMarkets.dvp.destinationDiffersBody")}
          <span className="mt-2 block">
            {redirected.map((leg) => (
              <span className="block text-xs" key={leg.settlementDestination}>
                {t("DashboardMarkets.dvp.destinationDiffersLeg", {
                  address: leg.settlementDestination,
                })}
              </span>
            ))}
          </span>
        </Callout>
      ) : null}

      {frozen.length > 0 ? (
        <Callout
          title={
            <WarningTitle Icon={SnowflakeIcon} label={t("DashboardMarkets.dvp.frozenTitle")} />
          }
          variant="warning"
        >
          {t("DashboardMarkets.dvp.frozenDescription")}
        </Callout>
      ) : null}

      {overFunded.length > 0 ? (
        <Callout
          title={
            <WarningTitle Icon={TriangleAlertIcon} label={t("DashboardMarkets.dvp.surplusTitle")} />
          }
          variant="warning"
        >
          {t("DashboardMarkets.dvp.surplusDescription")}
        </Callout>
      ) : null}
    </>
  );
}

/**
 * Whether the caller may pull a leg's deposit back right now.
 *
 * Only the leg's own party can sign a reclaim, so it is offered on a leg the
 * caller custodies, while the trade's escrows still exist and hold something.
 * No expiry check: reclaim has none on chain, and an expired trade is where it
 * matters most. An amount that cannot be read is not evidence of an empty
 * escrow, so it hides the button and leaves the API's own answer to a press
 * that never comes.
 */
function canReclaimLeg(leg: DvpTradeLeg, status: DvpTrade["status"]): boolean {
  const observed = leg.funding === null ? null : u64WireAmount(leg.funding.observedAmount);
  return (
    leg.party.wallet !== null && isDvpTradeOpen({ status }) && observed !== null && observed > 0n
  );
}

/**
 * Whether the caller may fund a leg right now.
 *
 * The API says which sides are the caller's via `party.wallet`; beyond that the
 * escrow has to still be payable: the trade must not be over, the leg must not
 * already hold its target, and a frozen escrow bounces transfers.
 */
function canFundLeg(leg: DvpTradeLeg, status: DvpTrade["status"]): boolean {
  const fundableStatus = status === "created" || status === "partially_funded";
  return (
    leg.party.wallet !== null && fundableStatus && !leg.funding?.funded && !leg.funding?.frozen
  );
}

type CloseFooterKind = "partyHoldsLeg" | "closeActions" | "none";

function closeFooterKind(partyView: boolean, canWrite: boolean): CloseFooterKind {
  if (partyView) return "partyHoldsLeg";
  if (canWrite) return "closeActions";
  return "none";
}

export function DvpTradeDetailWorkspace({
  trade,
  cluster,
  canWrite,
}: {
  trade: DvpTrade;
  /**
   * False for a read-only member (`viewer`): fund, reclaim, settle and cancel are hidden.
   * A prop for the same reason as `cluster`.
   */
  canWrite: boolean;
  /**
   * Passed in rather than read from context, so this stays a pure function of
   * its props — the same split `dvp-create-client.tsx` already makes, and what
   * keeps the workspace renderable in a test without a provider around it.
   */
  cluster: SolanaCluster;
}) {
  const tradeClosed = isDvpTradeClosed(trade);
  const t = useTranslations();
  const { act, pending } = useDvpTradeActions(trade.id, cluster);
  const partyView = isDvpPartyView(trade);
  const expiry = dvpTimestampToIso(trade.expiryTimestamp);

  // One fund action per custodied side: a bilateral trade funds both legs,
  // each from the wallet that holds its party address, through the unified
  // fund endpoint naming the side.
  const fundActionFor = (side: DvpTradeSide): ReactNode => {
    if (!canWrite || !canFundLeg(trade.legs[side], trade.status)) {
      return undefined;
    }
    const wallet = trade.legs[side].party.actionWallet;
    const funding = pending.has(`fund:${side}`);
    /* Clicked, not held. Funding moves your leg into the trade's own escrow,
       which is a step forward rather than something to walk back; hold is
       reserved for destroying something (HOO-1230). */
    return (
      <Button
        disabled={wallet?.isRuntimeExecutionAllowed !== true}
        loading={funding}
        onClick={() => {
          if (wallet?.isRuntimeExecutionAllowed === true) {
            void act("fund", { side, walletId: wallet.id, symbol: trade.legs[side].symbol });
          }
        }}
        type="button"
      >
        {t("DashboardMarkets.dvp.actionFund")}
      </Button>
    );
  };

  // Small and in the footer, not beside Fund: it walks a deposit back rather
  // than moving the trade forward, and a funded trade reads as ready to settle.
  const reclaimActionFor = (side: DvpTradeSide): ReactNode => {
    const wallet = trade.legs[side].party.actionWallet;
    return canWrite && canReclaimLeg(trade.legs[side], trade.status) ? (
      <button
        className="text-[11px] text-secondary leading-4 underline-offset-2 hover:text-primary hover:underline disabled:pointer-events-none disabled:opacity-40"
        // A text link, not the design-system button, so it has no spinner: it
        // keeps its word and dims while its reclaim is out.
        aria-busy={pending.has(`reclaim:${side}`)}
        // Any action in flight, not only this leg's: a reclaim racing a settle
        // or cancel can only make one of them fail.
        disabled={pending.size > 0 || wallet?.isRuntimeExecutionAllowed !== true}
        onClick={() => {
          if (wallet?.isRuntimeExecutionAllowed === true) {
            void act("reclaim", { side, walletId: wallet.id, symbol: trade.legs[side].symbol });
          }
        }}
        type="button"
      >
        {t("DashboardMarkets.dvp.actionReclaim")}
      </button>
    ) : undefined;
  };

  // A party reading somebody else's trade is told why it cannot close it; a read-only member
  // gets no footer; the settlement authority gets settle and cancel.
  const footerKind = closeFooterKind(partyView, canWrite);
  let closeFooter: ReactNode;
  switch (footerKind) {
    case "partyHoldsLeg":
      closeFooter = (
        <p className="text-tertiary text-xs leading-relaxed">
          {t("DashboardMarkets.dvp.partyHoldsLeg")}
        </p>
      );
      break;
    case "closeActions":
      closeFooter = <DvpCloseActions onAct={act} pending={pending} trade={trade} />;
      break;
    case "none":
      closeFooter = null;
      break;
    default: {
      const exhaustive: never = footerKind;
      throw new Error(`Unhandled trade footer: ${JSON.stringify(exhaustive)}`);
    }
  }

  // Your leg first, whichever it is. With no custodied leg (agent) or both
  // custodied (bilateral) the trade's own asset-then-cash order stays.
  const custodiedA = trade.legs.a.party.wallet !== null;
  const custodiedB = trade.legs.b.party.wallet !== null;
  const sides: DvpTradeSide[] = custodiedB && !custodiedA ? ["b", "a"] : ["a", "b"];

  return (
    <DashboardWorkspaceOverviewPanel className="px-4 pt-6 pb-8 md:px-8 xl:px-16">
      <div className="mx-auto flex w-full max-w-[63rem] flex-col gap-8">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <DvpStatusBadge
              settlementAvailability={trade.settlementAvailability}
              status={trade.status}
            />
            <TooltipProvider>
              <div className="flex flex-wrap items-center gap-3 text-tertiary text-xs">
                <TimestampFact
                  iso={trade.createdAt}
                  label={t("DashboardMarkets.dvp.columnCreated")}
                />
                {tradeClosed ? null : (
                  <>
                    <span aria-hidden className="h-4 w-px bg-border-default" />
                    <TimestampFact iso={expiry} label={t("DashboardMarkets.dvp.fieldExpiry")}>
                      <span suppressHydrationWarning>({formatRelativeTime(expiry)})</span>
                    </TimestampFact>
                  </>
                )}
              </div>
            </TooltipProvider>
          </div>
          <DvpNextStep trade={trade} />
        </div>

        <section>
          <div className="flex flex-wrap items-center gap-4">
            <h2 className="font-medium text-lg text-primary tracking-tight">
              {t("DashboardMarkets.dvp.legsHeading")}
            </h2>
            <span aria-hidden className="hidden h-px flex-1 bg-border-subtle sm:block" />
            <ExchangeSummary trade={trade} />
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2 md:gap-y-0">
            {sides.map((side) => (
              <LegCard
                action={fundActionFor(side)}
                reclaim={reclaimActionFor(side)}
                cluster={cluster}
                key={side}
                leg={trade.legs[side]}
                side={side}
              />
            ))}
          </div>
        </section>

        <TradeWarnings trade={trade} />

        {/* Only the settlement authority can settle or cancel, and a party
            reading somebody else's trade is not it. Offering the buttons put
            two irreversible-looking actions in front of somebody whose click
            could only ever come back "trade not found". */}
        {closeFooter}

        <OnChainDetails cluster={cluster} trade={trade} />
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}
