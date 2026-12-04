"use client";

import { Button } from "@sdp/ui/button";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { RotateCwIcon } from "lucide-react";
import { useState } from "react";
import { DashboardHeaderTabsTrailing } from "@/components/dashboard-header-tabs";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import type { TranslationValues } from "@/i18n/translate";
import { useNow } from "@/lib/use-now";

const STAMP_TICK_MS = 30_000;

/** A read's age as the stamp words it: "Just now", "4 min ago", "2 h ago". */
function readAge(
  ageMs: number,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return t("Shared.readStamp.justNow");
  if (minutes < 60) return t("Shared.readStamp.minutesAgo", { count: minutes });
  return t("Shared.readStamp.hoursAgo", { count: Math.floor(minutes / 60) });
}

/** The stamp's footprint in a route skeleton, portalled into the header's tab row. */
export function ReadStampHold() {
  return (
    <DashboardHeaderTabsTrailing>
      <SkeletonBlock className="h-7 w-24" />
    </DashboardHeaderTabsTrailing>
  );
}

/**
 * When the page last read its data, at the end of the header's tab row, beside the one control
 * that reads it again: the Wallets row's refresh, with the read's age ("Just now", "4 min ago")
 * in place of its time. The age ticks while the page stays open.
 *
 * @param props - The stamp's props.
 * @param props.action - What a press reads again, as the button's name ("Refresh positions and
 *   balances").
 * @param props.onRefresh - Reads it again; the button spins until it settles.
 * @param props.readAt - When the last read landed, in epoch milliseconds; undefined before one has.
 * @returns The stamp, portalled into the header's tab row.
 */
export function ReadStamp({
  action,
  onRefresh,
  readAt,
}: {
  action: string;
  onRefresh: () => Promise<unknown>;
  readAt: number | undefined;
}) {
  const t = useTranslations();
  const now = useNow(STAMP_TICK_MS);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    void onRefresh().finally(() => setRefreshing(false));
  };
  return (
    <DashboardHeaderTabsTrailing>
      <span className="flex items-center gap-2 text-body text-tertiary">
        <Button
          aria-label={action}
          className="-mr-1"
          loading={refreshing}
          onClick={refresh}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <RotateCwIcon aria-hidden="true" className="size-4" />
        </Button>
        {readAt === undefined || now === null ? null : (
          <time dateTime={new Date(readAt).toISOString()}>
            {readAge(Math.max(0, now - readAt), t)}
          </time>
        )}
      </span>
    </DashboardHeaderTabsTrailing>
  );
}
