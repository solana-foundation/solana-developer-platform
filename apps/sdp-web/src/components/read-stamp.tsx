"use client";

import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { RotateCwIcon } from "lucide-react";
import { useState } from "react";
import { DashboardHeaderTabsTrailing } from "@/components/dashboard-header-tabs";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import type { TranslationValues } from "@/i18n/translate";
import { useClientNow } from "@/lib/use-client-now";

const STAMP_TICK_MS = 30_000;

/**
 * A tab row's refresh, as Wallets and Earn draw it: an icon button named by what it reads again,
 * its arrow turning while a read runs, and beside it when the data on screen was read.
 *
 * @param props - The stamp's props.
 * @param props.label - The button's name: what a press reads again.
 * @param props.onRefresh - Reads it again.
 * @param props.readAt - When the data on screen was read, as the words shown and the instant
 *   behind them; omitted before the first read.
 * @param props.refreshing - Whether a read is running.
 * @returns The stamp.
 */
export function ReadStamp({
  label,
  onRefresh,
  readAt,
  refreshing,
}: {
  label: string;
  onRefresh: () => void;
  readAt?: { text: string; dateTime: string };
  refreshing: boolean;
}) {
  return (
    <span className="flex items-center gap-2 text-body text-tertiary">
      <Button
        aria-busy={refreshing || undefined}
        aria-label={label}
        className="-mr-1"
        onClick={onRefresh}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <RotateCwIcon
          aria-hidden="true"
          className={cn("size-4", refreshing && "animate-spin motion-reduce:animate-none")}
        />
      </Button>
      {readAt ? <time dateTime={readAt.dateTime}>{readAt.text}</time> : null}
    </span>
  );
}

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

/**
 * When the page last read its data, at the end of the header's tab row: a `ReadStamp` that
 * keeps its own refreshing state and words the read as its age ("Just now", "4 min ago"). The
 * age ticks while the page stays open, and a press while a refresh runs is dropped, not queued.
 *
 * @param props - The stamp's props.
 * @param props.label - What a press reads again, as the button's name ("Refresh positions,
 *   balances and activity").
 * @param props.onRefresh - Reads it again; the arrow turns until it settles.
 * @param props.readAt - When the last read landed, in epoch milliseconds; undefined before one has.
 * @returns The stamp, portalled into the header's tab row.
 */
export function TabRowReadStamp({
  label,
  onRefresh,
  readAt,
}: {
  label: string;
  onRefresh: () => Promise<void>;
  readAt: number | undefined;
}) {
  const t = useTranslations();
  const now = useClientNow(STAMP_TICK_MS);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void onRefresh().finally(() => setRefreshing(false));
  };
  return (
    <DashboardHeaderTabsTrailing>
      <ReadStamp
        label={label}
        onRefresh={refresh}
        readAt={
          readAt === undefined || now === null
            ? undefined
            : {
                text: readAge(Math.max(0, now - readAt), t),
                dateTime: new Date(readAt).toISOString(),
              }
        }
        refreshing={refreshing}
      />
    </DashboardHeaderTabsTrailing>
  );
}

/** `TabRowReadStamp`'s footprint in a route skeleton, portalled into the header's tab row. */
export function TabRowReadStampHold() {
  return (
    <DashboardHeaderTabsTrailing>
      <SkeletonBlock className="h-7 w-24" />
    </DashboardHeaderTabsTrailing>
  );
}
