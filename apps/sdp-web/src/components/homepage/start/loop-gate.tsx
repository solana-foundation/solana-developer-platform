"use client";

import { type ComponentPropsWithoutRef, type RefObject, useRef } from "react";
import { useActive } from "@/lib/use-scene-active";

/**
 * Whether the loops in a block may run: "on" while it is on screen and the tab is visible. A block
 * that loops in CSS takes the answer as its `data-loops`.
 *
 * @param ref - The block the loops are in.
 * @returns "on" or "off".
 */
export function useLoops(ref: RefObject<Element | null>): "on" | "off" {
  return useActive(ref) ? "on" : "off";
}

/** A section with CSS loops, such as the close's breathing pill and drifting mark. */
export function LoopGate(props: ComponentPropsWithoutRef<"section">) {
  const ref = useRef<HTMLElement>(null);
  const loops = useLoops(ref);

  return <section ref={ref} data-loops={loops} {...props} />;
}
