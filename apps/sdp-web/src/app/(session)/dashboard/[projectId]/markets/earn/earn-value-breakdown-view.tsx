"use client";

import { cn } from "@sdp/ui/cn";
import { StatusText } from "@sdp/ui/status-text";
import { useMemo, useState } from "react";
import { useLocale } from "@/i18n/provider";
import { compareUnsignedDecimals } from "./earn-decimal";
import { formatUsd } from "./earn-format";
import { type EarnBreakdownItem, earnValueBreakdown } from "./earn-value-breakdown";

/** Shared ring and legend for Earn allocations denominated in dollars. */
export function EarnValueBreakdown({
  items,
  label,
  otherLabel,
  unavailableLabel,
}: {
  items: readonly EarnBreakdownItem[];
  label: string;
  otherLabel: string;
  unavailableLabel: string;
}) {
  const locale = useLocale();
  const [hovered, setHovered] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const { slices, withoutSlice } = useMemo(() => earnValueBreakdown(items), [items]);
  const percent = useMemo(
    () => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }),
    [locale]
  );
  const active = focused ?? hovered ?? selected;
  const activeSlice = slices.find((slice) => slice.key === active);
  const gradient = slices
    .map(({ key, color, start, end }) => {
      const fill = activeSlice && key !== active ? "var(--border-l)" : color;
      return `${fill} ${start}turn ${end}turn`;
    })
    .join(", ");

  return (
    <figure
      aria-label={label}
      className="flex flex-col items-center gap-6 rounded-card border border-border-default p-4 @lg:flex-row @lg:gap-8 @lg:p-6"
    >
      {slices.length > 0 ? (
        <div
          aria-hidden="true"
          className="grid size-36 shrink-0 place-items-center rounded-full"
          style={{ backgroundImage: `conic-gradient(${gradient})` }}
        >
          <div className="grid size-28 place-items-center rounded-full bg-surface text-lg tabular-nums">
            {percent.format((activeSlice?.tenths ?? 1000) / 1000)}
          </div>
        </div>
      ) : null}
      <ul className="w-full min-w-0 divide-y divide-border-subtle text-meta">
        {slices.map((slice) => (
          <li key={slice.key}>
            <button
              aria-pressed={selected === slice.key}
              className={cn(
                "flex w-full items-center gap-2 rounded-control-inner px-1 py-2 text-left focus-visible:outline-2 focus-visible:outline-border-strong",
                slice.key === active && "bg-fill-subtle"
              )}
              onBlur={() => setFocused(undefined)}
              onClick={() => setSelected((value) => (value === slice.key ? undefined : slice.key))}
              onFocus={() => setFocused(slice.key)}
              onMouseEnter={() => setHovered(slice.key)}
              onMouseLeave={() => setHovered(undefined)}
              type="button"
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: slice.color }}
              />
              <span className="min-w-0 flex-1 break-words">
                {slice.other ? otherLabel : slice.name}
              </span>
              <span className="whitespace-nowrap tabular-nums">
                {formatUsd(slice.value, locale)}
              </span>
              <span className="w-12 shrink-0 text-right text-secondary tabular-nums">
                {percent.format(slice.tenths / 1000)}
              </span>
            </button>
          </li>
        ))}
        {withoutSlice.map((item) => (
          <li className="flex items-center justify-between gap-3 px-1 py-2" key={item.id}>
            <span className="min-w-0 break-words">{item.name}</span>
            {item.value !== undefined && compareUnsignedDecimals(item.value, "0") === 0 ? (
              <span className="whitespace-nowrap tabular-nums">
                {formatUsd(item.value, locale)}
              </span>
            ) : (
              <StatusText tone="attention">{unavailableLabel}</StatusText>
            )}
          </li>
        ))}
      </ul>
    </figure>
  );
}
