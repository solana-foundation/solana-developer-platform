"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { NeedsYouBlock, type NeedsYouRow } from "@/components/needs-you-block";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import type { TranslationValues } from "@/i18n/translate";
import { EARN_MOVEMENT_PARAM, earnTabHref } from "@/lib/earn-routes";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { formatIntentAmount } from "./earn-format";
import type { EarnNeedsYouItem } from "./earn-needs-you";
import { earnWithdrawalPositionIds } from "./earn-withdrawal-recovery";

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
 * Earn's Needs action block: each waiting item named by its strategy or position, why it waits, its
 * amount and how long, opening its Movements row, where its failure or review lives. Waits are
 * counted from a clock kept out of render, so the block draws once mounted.
 *
 * @param props - The block's props.
 * @param props.items - What waits, oldest first (`earnNeedsYouItems`).
 * @param props.positions - The holdings, to name a withdrawal by its position.
 * @param props.strategies - The shelf, to name a deposit by its strategy.
 * @returns The block, or nothing while nothing waits.
 */
export function EarnNeedsYouBlock({
  items,
  positions,
  strategies,
}: {
  items: readonly EarnNeedsYouItem[];
  positions: readonly Pick<EarnVaultPosition, "id" | "label">[] | undefined;
  strategies: readonly Pick<EarnStrategy, "id" | "name">[] | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  const now = useClientNow(NEEDS_YOU_TICK_MS);
  if (now === null) return null;
  const rows = items.map((item): NeedsYouRow => {
    const { operation } = item;
    const { intent } = operation;
    let name: string;
    switch (intent.kind) {
      case "earn.deposit":
        name =
          strategies?.find(({ id }) => id === intent.strategyId)?.name ??
          t("DashboardEarn.core.deposit");
        break;
      case "earn.withdraw": {
        const positionIds = new Set(earnWithdrawalPositionIds(operation));
        name =
          positions?.find(({ id }) => positionIds.has(id))?.label ??
          t("DashboardEarn.core.withdraw");
        break;
      }
      default: {
        const exhaustive: never = intent;
        throw new Error(`Unhandled Earn intent: ${JSON.stringify(exhaustive)}`);
      }
    }
    return {
      id: operation.id,
      name,
      reason: itemReason(item, t),
      amount: formatIntentAmount(intent, locale, t),
      waited: waitedLabel(item.since, now, t),
      since: item.since,
      href: href(earnTabHref("movements", { [EARN_MOVEMENT_PARAM]: operation.id })),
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
