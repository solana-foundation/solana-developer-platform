"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { useMemo } from "react";
import { NeedsYouBlock, type NeedsYouRow } from "@/components/needs-you-block";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import type { TranslationValues } from "@/i18n/translate";
import { earnMovementHref, earnStrategyHref, earnTabHref } from "@/lib/earn-routes";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { formatIntentAmount } from "./earn-format";
import {
  earnMovementHolding,
  earnMovementKindKey,
  earnMovementStrategy,
} from "./earn-movement-status";
import { type EarnNeedsYouItem, earnNeedsYouItems } from "./earn-needs-you";

/** Waits read in minutes, so the clock ticks once a minute. */
const NEEDS_YOU_TICK_MS = 60_000;

type Translate = (key: MessageKey, values?: TranslationValues) => string;

/** How long an item has waited, as the design writes it: 12m, 5h, 22d. */
function waitedLabel(since: string, now: number, t: Translate): string {
  const minutes = Math.max(1, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return t("DashboardEarn.needsYou.waitedMinutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("DashboardEarn.needsYou.waitedHours", { count: hours });
  return t("DashboardEarn.needsYou.waitedDays", { count: Math.floor(hours / 24) });
}

/** Why the item waits: a failure in the API's own words, otherwise what to do next. */
function itemReason({ operation, reason }: EarnNeedsYouItem, t: Translate): string {
  switch (reason) {
    case "deposit_failed":
      return operation.error?.message ?? t("DashboardEarn.needsYou.depositFailed");
    case "choose_route":
      return t("DashboardEarn.needsYou.chooseRoute");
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
 * Where a waiting item opens: a failed deposit its strategy's record, where Deposit sends it
 * again, and a route to choose its review, the one place that offers the choice. A deposit into
 * a strategy no shelf lists has no record, so it opens its Activity row.
 */
function itemHref(
  { operation, reason }: EarnNeedsYouItem,
  strategies: readonly Pick<EarnStrategy, "id" | "provider" | "providerReference">[] | undefined,
  positions: readonly Pick<EarnVaultPosition, "id" | "provider" | "providerReference">[] | undefined
): string {
  const strategy =
    reason === "deposit_failed"
      ? earnMovementStrategy(operation, strategies, positions)
      : undefined;
  return strategy ? earnStrategyHref(strategy.id) : earnMovementHref(operation.id);
}

/**
 * Earn's Needs action block: each waiting item named by its strategy or position, why it waits, its
 * amount and how long, opening where it is answered (`itemHref`). Waits are counted from a clock
 * kept out of render, so the block draws once mounted.
 *
 * @param props - The block's props.
 * @param props.items - What waits, oldest first (`useEarnNeedsYouItems`).
 * @param props.positions - The holdings, to name a withdrawal by its position.
 * @param props.strategies - The shelf, to name a deposit, or a withdrawal whose position is gone,
 *   by its strategy (`earnMovementHolding`), and to open a failed deposit's record.
 * @returns The block, or nothing while nothing waits.
 */
export function EarnNeedsYouBlock({
  items,
  positions,
  strategies,
}: {
  items: readonly EarnNeedsYouItem[];
  positions:
    | readonly Pick<EarnVaultPosition, "id" | "label" | "provider" | "providerReference">[]
    | undefined;
  strategies:
    | readonly Pick<EarnStrategy, "id" | "name" | "provider" | "providerReference">[]
    | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  const now = useClientNow(NEEDS_YOU_TICK_MS);
  if (now === null) return null;
  const rows = items.map((item): NeedsYouRow => {
    const { operation } = item;
    return {
      id: operation.id,
      name:
        earnMovementHolding(operation, strategies, positions).name ??
        t(earnMovementKindKey(operation)),
      reason: itemReason(item, t),
      amount: formatIntentAmount(operation.intent, locale, t),
      waited: waitedLabel(item.since, now, t),
      since: item.since,
      href: href(itemHref(item, strategies, positions)),
    };
  });
  return (
    <NeedsYouBlock
      more={{
        label: t("DashboardEarn.needsYou.showAll"),
        href: href(earnTabHref("movements")),
      }}
      rows={rows}
      title={t("DashboardEarn.needsYou.title")}
      waiting={t("DashboardEarn.needsYou.waiting")}
    />
  );
}
