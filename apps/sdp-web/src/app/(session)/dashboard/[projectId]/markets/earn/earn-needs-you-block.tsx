"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import type { StatusTone } from "@sdp/ui/status-text";
import { useMemo } from "react";
import {
  NeedsYouBlock,
  type NeedsYouHeading,
  type NeedsYouRow,
} from "@/components/needs-you-block";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import type { TranslationValues } from "@/i18n/translate";
import { formatDate } from "@/lib/date-format";
import { earnCancelHref, earnMovementHref, earnStrategyHref, earnTabHref } from "@/lib/earn-routes";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { type EarnFundingWallet, earnMovementWallet } from "./earn-funding-wallets";
import { earnMovementAmount } from "./earn-movement-amount";
import { earnActivityParams } from "./earn-movement-list";
import {
  earnMovementHolding,
  earnMovementKindKey,
  earnMovementStrategy,
  formatMovementTickerAmount,
  isEarnMovement,
} from "./earn-movement-status";
import {
  type EarnNeedsYouItem,
  type EarnNeedsYouReason,
  earnNeedsYouItems,
} from "./earn-needs-you";
import { EarnRowAmount } from "./earn-page-blocks";

/** Waits read in minutes, so the clock ticks once a minute. */
const NEEDS_YOU_TICK_MS = 60_000;

const MINUTES_PER_DAY = 1_440;

type Translate = (key: MessageKey, values?: TranslationValues) => string;

/** Each reason's kind, as the Strategies block states it beside the row's name, and its tone. */
const NEEDS_YOU_KINDS = {
  deposit_failed: { word: "DashboardEarn.needsYou.kindDepositFailed", tone: "critical" },
  deposit_expired: { word: "DashboardEarn.needsYou.kindDepositExpired", tone: "neutral" },
  withdrawal_not_paid: {
    word: "DashboardEarn.movementStatus.withdrawalExpired",
    tone: "attention",
  },
} as const satisfies Record<EarnNeedsYouReason, { word: MessageKey; tone: StatusTone }>;

/**
 * How long an item has waited, as the design writes it: 12m, 5h, 22d. Minutes and hours round,
 * so 90 minutes reads 2h; days count whole.
 */
function waitedLabel(since: string, now: number, t: Translate): string {
  const minutes = Math.round((now - Date.parse(since)) / 60_000);
  if (minutes < 60) {
    return t("DashboardEarn.needsYou.waitedMinutes", { count: Math.max(1, minutes) });
  }
  if (minutes < MINUTES_PER_DAY) {
    return t("DashboardEarn.needsYou.waitedHours", { count: Math.round(minutes / 60) });
  }
  return t("DashboardEarn.needsYou.waitedDays", {
    count: Math.floor(minutes / MINUTES_PER_DAY),
  });
}

/**
 * Why the item waits and what answers it: a failure in the API's own words, the rest in ours,
 * naming the wallet and, for an unpaid request, the day its payment window ended (`date`, the day
 * its wait began).
 */
function itemReason(
  { operation, reason }: EarnNeedsYouItem,
  values: { wallet: string; date: string },
  t: Translate
): string {
  const { wallet, date } = values;
  switch (reason) {
    case "deposit_failed":
      return operation.error?.message ?? t("DashboardEarn.needsYou.depositFailed");
    case "deposit_expired":
      return t("DashboardEarn.needsYou.depositExpired", { wallet });
    case "withdrawal_not_paid":
      return t("DashboardMarkets.strategyRecord.requestExpiredMeta", { wallet, date });
    default: {
      const exhaustive: never = reason;
      throw new Error(`Unhandled Needs action reason: ${String(exhaustive)}`);
    }
  }
}

/**
 * What waits on this member in the shared feed. Every item waits on an action, so a member who
 * cannot write gets none.
 *
 * @param operations - The shared feed's operations, or undefined before its first read.
 * @returns What waits, oldest first.
 */
export function useEarnNeedsYouItems(
  operations: readonly Operation[] | undefined
): EarnNeedsYouItem[] {
  const canWrite = useCanWrite();
  return useMemo(
    () => (operations === undefined || !canWrite ? [] : earnNeedsYouItems(operations)),
    [canWrite, operations]
  );
}

/**
 * Where a waiting item opens: an unpaid withdrawal where it is cancelled, and a deposit on its
 * strategy's record, where Deposit sends it again. A strategy no shelf lists has no record, so its
 * deposit opens its Activity row.
 */
function itemHref(
  { operation, reason }: EarnNeedsYouItem,
  strategy: Pick<EarnStrategy, "id"> | undefined
): string {
  if (reason === "withdrawal_not_paid") return earnCancelHref(operation.id, strategy?.id);
  return strategy ? earnStrategyHref(strategy.id) : earnMovementHref(operation.id, "organization");
}

/**
 * Earn's Needs action block: each waiting item named by its strategy, else its position, why it
 * waits, its amount with its ticker and how long, opening where it is answered (`itemHref`). On
 * Strategies (`actions`) the heading counts the actions and each row names its kind; the Markets
 * overview reads "Needs action" and its count. Waits are counted from a clock kept out of render
 * and lines name wallets, so the block draws once mounted and the wallet list has answered.
 *
 * @param props - The block's props.
 * @param props.items - What waits, oldest first (`useEarnNeedsYouItems`).
 * @param props.positions - The holdings, to name a withdrawal by its position and its wallet.
 * @param props.strategies - The shelf, to name an item by its strategy and open its record.
 * @param props.variant - Strategies' `actions` block, or the Markets `overview`.
 * @param props.wallets - The custody wallets, to name the one a line mentions; undefined until
 *   the list has read.
 * @param props.walletsFailed - Whether the wallet list failed to read, so lines name no custody
 *   wallet (Unnamed wallet) rather than wait for it.
 * @returns The block, or nothing while nothing waits.
 */
export function EarnNeedsYouBlock({
  items,
  positions,
  strategies,
  variant,
  wallets,
  walletsFailed,
}: {
  items: readonly EarnNeedsYouItem[];
  positions:
    | readonly Pick<
        EarnVaultPosition,
        "id" | "label" | "provider" | "providerReference" | "custodyWalletId"
      >[]
    | undefined;
  strategies:
    | readonly Pick<EarnStrategy, "id" | "name" | "provider" | "providerReference">[]
    | undefined;
  variant: NeedsYouHeading["kind"];
  wallets: readonly EarnFundingWallet[] | undefined;
  walletsFailed: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const href = useProjectHref();
  const now = useClientNow(NEEDS_YOU_TICK_MS);
  const walletById = useMemo(
    () => new Map((wallets ?? []).map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  if (now === null || (wallets === undefined && !walletsFailed)) return null;
  const rows = items.map((item): NeedsYouRow => {
    const { operation, reason } = item;
    const holding = earnMovementHolding(operation, strategies, positions);
    const strategy = earnMovementStrategy(operation, strategies, positions);
    const kind = NEEDS_YOU_KINDS[reason];
    const wallet = earnMovementWallet(
      operation,
      holding.position,
      walletById,
      t("DashboardMarkets.treasury.unnamedWallet")
    );
    // An unpaid request waits from the end of its payment window, the day its reason names.
    const date = formatDate(locale, timeZone, item.since) ?? item.since;
    return {
      id: operation.id,
      name: strategy?.name ?? holding.name ?? t(earnMovementKindKey(operation)),
      kind: { word: t(kind.word), tone: kind.tone },
      reason: itemReason(item, { wallet, date }, t),
      amount:
        variant === "actions" && isEarnMovement(operation) ? (
          <EarnRowAmount
            amount={earnMovementAmount(operation, { locale, markMint: undefined, t })}
          />
        ) : (
          formatMovementTickerAmount(operation, locale, t)
        ),
      waited: waitedLabel(item.since, now, t),
      since: item.since,
      href: href(itemHref(item, strategy)),
    };
  });
  const heading: NeedsYouHeading =
    variant === "actions"
      ? {
          kind: "actions",
          heading: t(
            rows.length === 1
              ? "DashboardEarn.needsYou.actionsRequiredOne"
              : "DashboardEarn.needsYou.actionsRequired",
            { count: rows.length }
          ),
        }
      : {
          kind: "overview",
          title: t("DashboardEarn.needsYou.title"),
          waiting: t("DashboardEarn.needsYou.waiting"),
        };
  return (
    <NeedsYouBlock
      heading={heading}
      more={{
        // Activity has no Needs action filter, so the link names where it goes, not a count.
        label: t("DashboardEarn.needsYou.showAll"),
        href: href(earnTabHref("movements", { scope: "organization" })),
        clears: Object.keys(earnActivityParams({})),
      }}
      rows={rows}
    />
  );
}
