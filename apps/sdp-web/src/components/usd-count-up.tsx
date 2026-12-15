"use client";

import { isDecimalString, scaleDecimalAmountByBps } from "@sdp/solana/amount";
import { useReducedMotion } from "motion/react";
import { useLayoutEffect, useState } from "react";
import { formatUsd } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import { useLocale } from "@/i18n/provider";
import { easeOutCubic } from "@/lib/easing";

/** How long the count runs. */
const COUNT_UP_MS = 800;

/**
 * A dollar total as a decimal string. A display total (`resolveTotalBalance`) is a sum of
 * numbers, rounded to the cent as `formatCurrencyAmount` rounds its rows, so the total and the
 * rows under it agree; a missing one (null, or a non-finite sum) reads "—".
 */
function usdFigure(value: string | number | null | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value.toFixed(2);
}

/**
 * A dollar figure that counts up from zero once, when it mounts with a figure to show, then
 * stands: a later figure, a refresh's included, replaces it at once. Keep it mounted while the
 * figure refreshes (hide it rather than swap it out) and it never counts again. Each frame shows
 * an exact share of the figure, rounded down to its own scale (`scaleDecimalAmountByBps`), so
 * the count never passes it, never goes through `Number`, and ends on the figure itself. Under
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
export function UsdCountUp({ value: figureValue }: { value: string | number | null | undefined }) {
  const value = usdFigure(figureValue);
  const locale = useLocale();
  const reducedMotion = useReducedMotion();
  // How far through the count it has run (0 to 1), or null once the figure stands. Decided at
  // mount: the count is the figure's entrance, so a figure that arrives later just shows.
  const [counting] = useState(() => value !== undefined && isDecimalString(value));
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

  const figure = formatUsd(value, locale);
  if (progress === null || value === undefined || !isDecimalString(value)) return figure;
  return (
    <>
      <span aria-hidden="true">
        {formatUsd(scaleDecimalAmountByBps(value, Math.floor(progress * 10_000)), locale)}
      </span>
      <span className="sr-only">{figure}</span>
    </>
  );
}

/**
 * A dollar total that holds its place while a part of it is still reading, then counts up whole:
 * a total shown before its last part lands would jump when that part arrives. The placeholder
 * is a span sized in the figure's own font, so it sits in any line (a `<p>`, a table cell)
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
  value: string | number | null | undefined;
  pending: boolean;
  pendingLabel: string;
}) {
  if (!pending) return <UsdCountUp value={value} />;
  return (
    <>
      <span
        aria-hidden="true"
        className="inline-block h-[0.9em] w-[4.5em] animate-pulse rounded-md bg-fill-strong align-[-0.1em] motion-reduce:animate-none"
        data-usd-total="pending"
      />
      <span className="sr-only">{pendingLabel}</span>
    </>
  );
}
