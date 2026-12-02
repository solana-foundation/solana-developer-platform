"use client";

import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { REVEAL_TRANSITION } from "./motion";

interface HeightRevealProps {
  children: ReactNode;
  durationSeconds?: number;
}

// Accordion-style reveal tuned for 60fps. Two things keep it off the main-thread
// layout treadmill:
//   1. We animate an explicit pixel height (measured via ResizeObserver) instead
//      of `height: "auto"`, and scope the reflow to this subtree with CSS
//      containment, so expanding a row doesn't re-lay-out the whole list.
//   2. The actual content fades/slides in on its own layer via `transform`
//      + `opacity` — both compositor-only properties — so the visible motion is
//      GPU-driven rather than riding the height interpolation.
export function HeightReveal({
  children,
  durationSeconds = REVEAL_TRANSITION.duration,
}: HeightRevealProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [contentHeight, setContentHeight] = useState(0);
  // AnimatePresence keeps closing content mounted through its exit, so `inert` keeps focus and
  // assistive technology out of controls that are about to unmount.
  const isPresent = useIsPresent();
  // Under reduced motion the panel opens and closes at once.
  const transition = useReducedMotion()
    ? { duration: 0 }
    : { duration: durationSeconds, ease: REVEAL_TRANSITION.ease };

  // Measure before paint (not `useEffect`) so the first open commits the real
  // target height in one render, instead of painting a clipped height-0 frame
  // and then re-rendering to start the animation — which is what makes the
  // first expand of a freshly-mounted panel stutter.
  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) {
      return;
    }
    setContentHeight(el.offsetHeight);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setContentHeight(entry.contentRect.height);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <motion.div
      initial={{ height: 0 }}
      animate={{ height: contentHeight }}
      exit={{ height: 0 }}
      inert={!isPresent}
      transition={transition}
      // `contain` keeps the height change from reflowing siblings' internals;
      // `willChange` promotes the box so the browser can composite it.
      style={{ overflow: "hidden", contain: "layout paint", willChange: "height" }}
    >
      <motion.div
        ref={contentRef}
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        transition={transition}
        style={{ willChange: "transform, opacity" }}
      >
        {children}
      </motion.div>
    </motion.div>
  );
}

/**
 * Turns its child, a disclosure's chevron, a quarter turn as the panel opens, on the panel's own
 * transition, so the two move as one. It stays still under reduced motion, as `HeightReveal` does.
 */
export function RevealTurn({ open, children }: { open: boolean; children: ReactNode }) {
  const reduceMotion = useReducedMotion();
  return (
    <motion.span
      aria-hidden="true"
      className="flex"
      initial={false}
      animate={{ rotate: open ? 90 : 0 }}
      transition={reduceMotion ? { duration: 0 } : REVEAL_TRANSITION}
    >
      {children}
    </motion.span>
  );
}
