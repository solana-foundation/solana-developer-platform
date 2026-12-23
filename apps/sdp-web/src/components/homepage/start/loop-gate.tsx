"use client";

import { type ComponentPropsWithoutRef, type RefObject, useEffect, useRef, useState } from "react";
import { watchActive } from "@/lib/use-scene-active";

/**
 * Whether the loops in a block may run: "on" while it is on screen and the tab is visible. A block
 * that loops in CSS takes the answer as its `data-loops`.
 *
 * @param ref - The block the loops are in.
 * @returns "on" or "off".
 */
export function useLoops(ref: RefObject<Element | null>): "on" | "off" {
  const [running, setRunning] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return watchActive(element, { threshold: 0 }, setRunning);
  }, [ref]);

  return running ? "on" : "off";
}

/** A section with CSS loops, such as the close's breathing pill and drifting mark. */
export function LoopGate(props: ComponentPropsWithoutRef<"section">) {
  const ref = useRef<HTMLElement>(null);
  const loops = useLoops(ref);

  return <section ref={ref} data-loops={loops} {...props} />;
}
