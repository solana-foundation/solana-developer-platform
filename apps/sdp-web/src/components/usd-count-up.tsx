"use client";

import { decimalStringFromNumber } from "@sdp/payments/decimal";
import { isDecimalString, scaleDecimalAmountByBps } from "@sdp/solana/amount";
import { useReducedMotion } from "motion/react";
import { useLayoutEffect, useState } from "react";
import { formatUsd } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import {
  formatCurrencyAmount,
  formatTotalBalance,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { useLocale } from "@/i18n/provider";
import { easeOutCubic } from "@/lib/easing";

/** What the placeholder is as wide as: a typical total, drawn invisibly in the figure's font. */
const PLACEHOLDER_DIGITS = "$000.00";

/** How long the count runs. */
const COUNT_UP_MS = 800;

type UsdFigure = string | number | null | undefined;

/** Whether the figure has digits to count: a decimal string, or a finite display total. */
function isCountable(value: UsdFigure): value is string | number {
  return typeof value === "number" ? Number.isFinite(value) : isDecimalString(value ?? "");
}

/**
 * The figure as its rows show it. A display total (`resolveTotalBalance`, a number) formats
 * through `formatTotalBalance`, the locale's currency style and rounding its rows use, so a total
 * of one row reads exactly as that row; a decimal string (Earn's figures) through `formatUsd`.
 * A missing figure reads "—".
 */
function formatFigure(value: UsdFigure, locale: string): string {
  if (typeof value === "number") return formatTotalBalance(value, locale);
  if (value === null) return formatTotalBalance(null, locale);
  return formatUsd(value, locale);
}

/**
 * A share of the figure, rounded down to its own scale (`scaleDecimalAmountByBps`), never past it.
 * A display total converts once to its decimal string, so both kinds scale through the shared
 * decimal helper; the frame formats as the figure does, a total through the rows' formatter.
 */
function formatShareOf(value: string | number, bps: number, locale: string): string {
  if (typeof value === "string") return formatUsd(scaleDecimalAmountByBps(value, bps), locale);
  return formatCurrencyAmount(scaleDecimalAmountByBps(decimalStringFromNumber(value), bps), locale);
}

/**
 * A dollar figure that counts up from zero once, when it mounts with a figure to show, then
 * stands: a later figure, a refresh's included, replaces it at once. Keep it mounted while the
 * figure refreshes (hide it rather than swap it out) and it never counts again. Each frame shows
 * an exact share of the figure, rounded down to its own scale (`scaleDecimalAmountByBps`), so
 * the count never passes it and ends on the figure itself. Under
 * reduced motion the figure shows at once. Assistive tech reads the figure once; the moving
 * digits are hidden from it.
 *
 * Every dollar total the dashboard shows (Overview, Payments, Wallets, Markets) is one of these,
 * so they all enter the same way.
 *
 * @param props - The figure's props.
 * @param props.value - The figure in dollars: a decimal string, or a display total; undefined or
 * null reads "—".
 * @returns The figure.
 */
export function UsdCountUp({ value }: { value: UsdFigure }) {
  const locale = useLocale();
  const reducedMotion = useReducedMotion();
  // How far through the count it has run (0 to 1), or null once the figure stands. Decided at
  // mount: the count is the figure's entrance, so a figure that arrives later just shows.
  const [counting] = useState(() => isCountable(value));
  const [progress, setProgress] = useState<number | null>(counting ? 0 : null);
  // A layout effect, so under reduced motion the figure replaces the zero before the first paint
  // (the server cannot know the preference, so the first render always starts at zero).
  useLayoutEffect(() => {
    if (!counting) return;
    if (reducedMotion) {
      setProgress(null);
      return;
    }
    let frame = 0;
    let start: number | undefined;
    const step = (now: number) => {
      start ??= now;
      const elapsed = (now - start) / COUNT_UP_MS;
      if (elapsed >= 1) {
        setProgress(null);
        return;
      }
      setProgress(easeOutCubic(elapsed));
      frame = window.requestAnimationFrame(step);
    };
    frame = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(frame);
      // An interrupted count stands at the figure rather than freezing partway.
      setProgress(null);
    };
  }, [counting, reducedMotion]);

  const figure = formatFigure(value, locale);
  if (progress === null || !isCountable(value)) return figure;
  return (
    <>
      <span aria-hidden="true">{formatShareOf(value, Math.floor(progress * 10_000), locale)}</span>
      <span className="sr-only">{figure}</span>
    </>
  );
}

/**
 * A dollar total that holds its place while a part of it is still reading, then counts up whole:
 * a total shown before its last part lands would jump when that part arrives. The placeholder
 * is invisible sample digits in the figure's own font, so it sits in any line (a `<p>`, a table cell)
 * without moving what follows when the figure replaces it.
 *
 * @param props - The total's props.
 * @param props.value - As {@link UsdCountUp}'s.
 * @param props.pending - A part of the total is still reading.
 * @param props.pendingLabel - What assistive tech reads while it holds.
 * @returns The placeholder, or the counting figure.
 */
export function UsdTotal({
  value,
  pending,
  pendingLabel,
}: {
  value: UsdFigure;
  pending: boolean;
  pendingLabel: string;
}) {
  if (!pending) return <UsdCountUp value={value} />;
  return (
    <>
      {/* Transparent sample digits size the block in the figure's own font, with no lengths. */}
      <span
        aria-hidden="true"
        className="animate-pulse rounded-md bg-fill-strong text-transparent select-none motion-reduce:animate-none"
        data-usd-total="pending"
      >
        {PLACEHOLDER_DIGITS}
      </span>
      <span className="sr-only">{pendingLabel}</span>
    </>
  );
}
