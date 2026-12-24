"use client";

import { cn } from "@sdp/ui/cn";
import { useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { FlowDot } from "./flow-dot";
import styles from "./why.module.css";

/** Each dot leaves this long after the one beside it. */
const DOT_STEP_MS = 140;

/** The lines are drawn in both colors, one over the other: lighting them is a fade, not a repaint. */
const LOOKS = ["dim", "lit"] as const;

/** One line down the gap, straight out of one box and straight into the other. */
function curve(from: number, to: number, height: number): string {
  const bend = height / 2;
  return `M${from} 0C${from} ${bend} ${to} ${height - bend} ${to} ${height}`;
}

/**
 * The lines across the gap between Solana Earn and the boxes over or under it, a dot running down
 * each. They fill the gap at any size, so they are drawn once it has been measured.
 */
export function FlowLines({
  boxes,
  into,
  startMs,
  running,
  className,
}: {
  /** Where the boxes stand across the gap, as shares of its width. */
  boxes: readonly number[];
  /** What the lines run into: Solana Earn, or the boxes. */
  into: "hub" | "boxes";
  /** When the first dot leaves. */
  startMs: number;
  /** The dots may run. Under reduced motion they never do. */
  running: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const gradient = useId();

  useEffect(() => {
    const gap = ref.current;
    if (!gap) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(gap);
    return () => observer.disconnect();
  }, []);

  const lines = size?.width
    ? boxes.map((share) => {
        const box = share * size.width;
        const hub = size.width / 2;
        const path = into === "hub" ? curve(box, hub, size.height) : curve(hub, box, size.height);
        return { share, path };
      })
    : [];

  return (
    <div ref={ref} className={cn(styles.flow, className)}>
      {LOOKS.map((look) => (
        <svg key={look} className={styles[look]} aria-hidden="true">
          {/* each line fades in from the box above it and out into the one below */}
          <linearGradient
            id={`${gradient}-${look}`}
            gradientUnits="userSpaceOnUse"
            x2="0"
            y2={size?.height}
          >
            <stop offset="0" stopOpacity="0" />
            <stop offset=".22" />
            <stop offset=".78" />
            <stop offset="1" stopOpacity="0" />
          </linearGradient>
          {lines.map(({ share, path }) => (
            <path
              key={share}
              className={styles.line}
              d={path}
              stroke={`url(#${gradient}-${look})`}
            />
          ))}
        </svg>
      ))}
      {running && !reducedMotion
        ? lines.map(({ share, path }, index) => (
            <FlowDot key={share} line={path} delayMs={startMs + index * DOT_STEP_MS} />
          ))
        : null}
    </div>
  );
}
