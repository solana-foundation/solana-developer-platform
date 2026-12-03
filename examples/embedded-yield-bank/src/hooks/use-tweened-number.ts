"use client";

import { useEffect, useRef, useState } from "react";

const TWEEN_MS = 600;

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * A number that eases to each new value, so a balance glides to its new
 * total instead of snapping. It jumps when the reader prefers reduced motion
 * and always lands exactly on the target.
 *
 * @param target - The value to show.
 * @returns The value to render this frame.
 */
export function useTweenedNumber(target: number): number {
  const [shown, setShown] = useState(target);
  const current = useRef(target);
  useEffect(() => {
    const from = current.current;
    if (from === target) return;
    if (!Number.isFinite(from) || prefersReducedMotion()) {
      current.current = target;
      setShown(target);
      return;
    }
    const started = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const progress = Math.min(1, (now - started) / TWEEN_MS);
      const value =
        progress === 1
          ? target
          : from + (target - from) * (1 - (1 - progress) ** 3);
      current.current = value;
      setShown(value);
      if (progress < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return shown;
}
