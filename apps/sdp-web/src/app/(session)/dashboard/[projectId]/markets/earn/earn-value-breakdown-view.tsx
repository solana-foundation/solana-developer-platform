"use client";

import { cn } from "@sdp/ui/cn";
import { useMemo, useState } from "react";
import { useLocale } from "@/i18n/provider";
import { formatUsd } from "./earn-format";
import { type EarnBreakdownItem, earnValueBreakdown } from "./earn-value-breakdown";

/** The design's ring: 148px across, a 14px band on a 54px radius, 2px between slices. */
const RING_SIZE = 148;
const RING_RADIUS = 54;
const RING_STROKE = 14;
const RING_GAP = 2;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/**
 * Shared ring and legend for Earn allocations denominated in dollars. Pointing at a slice or its
 * row dims the rest and puts its value and share in the ring; the legend states both either way.
 */
export function EarnValueBreakdown({
  items,
  label,
  otherLabel,
  otherNote,
  absentLabel,
  excludesHint,
  className,
}: {
  items: readonly EarnBreakdownItem[];
  label: string;
  otherLabel: string;
  /** The Other row's line: how many items it groups. */
  otherNote: (count: number) => string;
  /** What an item without a slice reads, unless it says otherwise. */
  absentLabel: string;
  /** Said under the total when it counts USD stablecoins only. */
  excludesHint?: string;
  className?: string;
}) {
  const locale = useLocale();
  const [active, setActive] = useState<string>();
  const { leavesOut, slices, total, withoutSlice } = useMemo(
    () => earnValueBreakdown(items),
    [items]
  );
  const percent = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        style: "percent",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    [locale]
  );
  const activeSlice = slices.find((slice) => slice.key === active);

  return (
    <figure
      aria-label={label}
      className={cn("flex flex-col gap-6 @2xl:flex-row @2xl:items-center @2xl:gap-10", className)}
      onPointerLeave={() => setActive(undefined)}
    >
      {total !== undefined ? (
        <div aria-hidden="true" className="relative size-37 shrink-0 self-center">
          <svg
            aria-hidden="true"
            className="size-full -rotate-90"
            viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
          >
            {slices.map((slice) => {
              const length = (slice.end - slice.start) * RING_LENGTH;
              return (
                <circle
                  className={cn(
                    "transition-opacity motion-reduce:transition-none",
                    activeSlice && slice.key !== active && "opacity-25"
                  )}
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  fill="none"
                  key={slice.key}
                  onPointerEnter={() => setActive(slice.key)}
                  pointerEvents="stroke"
                  r={RING_RADIUS}
                  stroke={slice.color}
                  strokeDasharray={`${Math.max(length - RING_GAP, 0)} ${RING_LENGTH}`}
                  strokeDashoffset={-slice.start * RING_LENGTH}
                  strokeWidth={RING_STROKE}
                />
              );
            })}
          </svg>
          <span className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-0.5 tabular-nums">
            <span className="text-body font-medium text-primary">
              {formatUsd(activeSlice?.value ?? total, locale)}
            </span>
            {activeSlice ? (
              <span className="text-xs text-tertiary">
                {percent.format(activeSlice.tenths / 1000)}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}
      <ul className="flex min-w-0 flex-1 flex-col">
        {slices.map((slice) => (
          <li
            className={cn(
              "flex items-center gap-3 border-b border-border-subtle py-3 text-body transition-opacity last:border-b-0 motion-reduce:transition-none",
              activeSlice && slice.key !== active && "opacity-50"
            )}
            key={slice.key}
            onPointerEnter={() => setActive(slice.key)}
          >
            <span
              aria-hidden="true"
              className="size-2.5 shrink-0 rounded-sm"
              style={{ backgroundColor: slice.color }}
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate font-medium text-primary">
                {slice.grouped > 0 ? otherLabel : slice.name}
              </span>
              {slice.grouped > 0 || slice.note ? (
                <span className="truncate text-xs text-tertiary">
                  {slice.grouped > 0 ? otherNote(slice.grouped) : slice.note}
                </span>
              ) : null}
            </span>
            <span className="whitespace-nowrap text-primary tabular-nums">
              {formatUsd(slice.value, locale)}
            </span>
            <span className="w-14 shrink-0 text-right text-secondary tabular-nums">
              {percent.format(slice.tenths / 1000)}
            </span>
          </li>
        ))}
        {withoutSlice.map((item) => (
          <li
            className="flex items-center gap-3 border-b border-border-subtle py-3 text-body last:border-b-0"
            key={item.id}
          >
            {/* Its name lines up with the slices' names; with no slice drawn there is no swatch to clear. */}
            {slices.length > 0 ? <span aria-hidden="true" className="size-2.5 shrink-0" /> : null}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate font-medium text-primary">{item.name}</span>
              {item.note ? (
                <span className="truncate text-xs text-tertiary">{item.note}</span>
              ) : null}
            </span>
            {/* An amount it states reads as a figure; only the word for unread is quiet. */}
            <span
              className={cn(
                "whitespace-nowrap tabular-nums",
                item.absent === undefined ? "text-tertiary" : "text-primary"
              )}
            >
              {item.absent ?? absentLabel}
            </span>
          </li>
        ))}
      </ul>
      {total !== undefined && leavesOut && excludesHint ? (
        // Full width so the @2xl row wraps it under the ring and legend rather than beside them.
        <figcaption className="w-full text-meta text-secondary">{excludesHint}</figcaption>
      ) : null}
    </figure>
  );
}
