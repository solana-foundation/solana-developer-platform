"use client";

import { useInView } from "motion/react";
import { type PointerEvent, type ReactNode, useRef } from "react";
import styles from "./benefits.module.css";

/** Hands the grid and each of its cells the pointer's place in it, which their light follows. */
function trackPointer(event: PointerEvent<HTMLUListElement>) {
  if (event.pointerType === "touch") return;
  const grid = event.currentTarget;
  const lit = [grid, ...grid.children]
    .filter((element) => element instanceof HTMLElement)
    .map((element) => ({ element, box: element.getBoundingClientRect() }));
  for (const { element, box } of lit) {
    element.style.setProperty("--x", `${event.clientX - box.left}px`);
    element.style.setProperty("--y", `${event.clientY - box.top}px`);
  }
}

/** The benefits' grid: its hairlines and cells light up under the pointer, its figures draw once. */
export function BenefitsGrid({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLUListElement>(null);
  const shown = useInView(ref, { once: true, amount: 0.3 });

  return (
    <ul ref={ref} className={styles.grid} data-shown={shown} onPointerMove={trackPointer}>
      {children}
    </ul>
  );
}
