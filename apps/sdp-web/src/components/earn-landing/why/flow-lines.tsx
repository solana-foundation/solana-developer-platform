"use client";

import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import styles from "./why.module.css";

/** Each dot leaves this long after the one beside it. */
const DOT_STEP_MS = 140;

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
  className,
}: {
  /** Where the boxes stand across the gap, as shares of its width. */
  boxes: readonly number[];
  /** What the lines run into: Solana Earn, or the boxes. */
  into: "hub" | "boxes";
  /** When the first dot leaves. */
  startMs: number;
  className?: string;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const gradient = useId();

  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  const lines = size
    ? boxes.map((share) => {
        const box = share * size.width;
        const hub = size.width / 2;
        const path = into === "hub" ? curve(box, hub, size.height) : curve(hub, box, size.height);
        return { share, path };
      })
    : [];

  return (
    <svg ref={ref} className={className} aria-hidden="true">
      {/* each line fades in from the box above it and out into the one below */}
      <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x2="0" y2={size?.height}>
        <stop offset="0" stopOpacity="0" />
        <stop offset=".22" />
        <stop offset=".78" />
        <stop offset="1" stopOpacity="0" />
      </linearGradient>
      {lines.map(({ share, path }, index) => (
        <g key={share}>
          <path className={styles.line} d={path} stroke={`url(#${gradient})`} />
          <circle
            className={styles.dot}
            r="3.5"
            style={
              {
                offsetPath: `path("${path}")`,
                animationDelay: `${startMs + index * DOT_STEP_MS}ms`,
              } satisfies CSSProperties
            }
          />
        </g>
      ))}
    </svg>
  );
}
