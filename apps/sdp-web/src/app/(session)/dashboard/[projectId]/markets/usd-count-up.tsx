"use client";

import { isDecimalString, scaleDecimalAmountByBps } from "@sdp/solana/amount";
import { useReducedMotion } from "motion/react";
import { useLayoutEffect, useState } from "react";
import { useLocale } from "@/i18n/provider";
import { easeOutCubic } from "@/lib/easing";
import { formatUsd } from "./earn/earn-format";

/** How long the count runs. */
const COUNT_UP_MS = 800;

/**
 * A dollar figure that counts up from zero once, when it mounts with a figure to show, then
 * stands: a later figure, a refresh's included, replaces it at once. Keep it mounted while the
 * figure refreshes (hide it rather than swap it out) and it never counts again. Each frame shows
 * an exact share of the figure, rounded down to its own scale (`scaleDecimalAmountByBps`), so
 * the count never passes it, never goes through `Number`, and ends on the figure itself. Under
 * reduced motion the figure shows at once. Assistive tech reads the figure once; the moving
 * digits are hidden from it.
 *
 * @param props - The figure's props.
 * @param props.value - The figure, a decimal string of dollars; undefined reads "—".
 * @returns The figure.
 */
export function UsdCountUp({ value }: { value: string | undefined }) {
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
