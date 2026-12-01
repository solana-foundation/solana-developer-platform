"use client";

import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { RotateCwIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { useFullTurnSpin } from "@/lib/use-full-turn-spin";

const READ_AT_FORMAT: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/** Formats when a read last succeeded, in the viewer's locale and zone. */
function useReadAtFormat(): (readAt: number) => string {
  const locale = useLocale();
  const timeZone = useTimeZone();
  return useMemo(() => {
    const format = new Intl.DateTimeFormat(locale, { ...READ_AT_FORMAT, timeZone });
    return (readAt) => format.format(readAt);
  }, [locale, timeZone]);
}

/**
 * The one sentence for data kept through a failed refresh, for surfaces that take text rather
 * than an element; `ReadRefreshFailed` renders the same sentence.
 */
export function useRefreshFailedSentence(): (readAt: number) => string {
  const t = useTranslations();
  const formatReadAt = useReadAtFormat();
  return useCallback(
    (readAt) =>
      t("Shared.SharedComponents.refreshFailedLastUpdated", { time: formatReadAt(readAt) }),
    [t, formatReadAt]
  );
}

/**
 * Under data whose refresh failed: says so, and when the data on screen was last read. Every
 * page that keeps its last data through a failed refresh shows this one line.
 *
 * @param props.readAt - When the data still shown was last read (`DashboardRead`'s `readAt`).
 */
export function ReadRefreshFailed({ readAt }: { readAt: number }) {
  const refreshFailedSentence = useRefreshFailedSentence();
  return (
    <p className="text-meta text-tertiary" role="status">
      {refreshFailedSentence(readAt)}
    </p>
  );
}

/**
 * In place of data that has never been read: what could not be loaded, and a way to try again.
 *
 * @param props.message - The page's own sentence for what failed, from its catalog.
 * @param props.validating - Whether a read is in flight (`DashboardRead`'s `validating`).
 * @param props.onRetry - Reads again (`DashboardRead`'s `refresh`).
 */
export function ReadLoadFailed({
  message,
  validating,
  onRetry,
}: {
  message: string;
  validating: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations();
  return (
    <div className="flex flex-col items-start gap-3" role="alert">
      <p className="text-body text-tertiary">{message}</p>
      <Button type="button" variant="outline" size="sm" loading={validating} onClick={onRetry}>
        {t("Shared.SharedComponents.retry")}
      </Button>
    </div>
  );
}

/**
 * The control that re-reads a page's live data: a button whose icon turns while the read runs,
 * beside when the data was last read. Below `sm` only the button shows, so a one-row toolbar
 * keeps its width for the search field.
 *
 * @param props.validating - Whether any of the reads it refreshes is in flight.
 * @param props.readAt - When the data shown was last read, or null before a first read.
 * @param props.onRefresh - Re-reads everything the control stands for.
 */
export function ReadRefreshControl({
  validating,
  readAt,
  onRefresh,
}: {
  validating: boolean;
  readAt: number | null;
  onRefresh: () => void;
}) {
  const t = useTranslations();
  const formatReadAt = useReadAtFormat();
  const spin = useFullTurnSpin(validating);
  return (
    <span className="flex items-center gap-2 text-body text-tertiary">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={() => {
          spin.start();
          onRefresh();
        }}
        aria-label={t("Shared.SharedComponents.refresh")}
        className="-mr-1"
      >
        <RotateCwIcon
          className={cn("size-4", spin.turning && "motion-safe:animate-spin")}
          onAnimationIteration={spin.onAnimationIteration}
        />
      </Button>
      {readAt === null ? null : (
        <time dateTime={new Date(readAt).toISOString()} className="hidden sm:inline">
          {formatReadAt(readAt)}
        </time>
      )}
    </span>
  );
}
