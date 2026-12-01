"use client";

import { useState } from "react";

/**
 * Keeps a spinning icon turning until it finishes the turn it is on. `active` starts it, and so
 * does `start()`, for a press whose work can end before one turn does. It stops at the first
 * completed turn once `active` is false, so the icon never snaps back mid-turn. Put
 * `onAnimationIteration` on the element that carries the spin.
 */
export function useFullTurnSpin(active: boolean) {
  const [turning, setTurning] = useState(active);
  if (active && !turning) setTurning(true);
  return {
    turning,
    start: () => setTurning(true),
    onAnimationIteration: () => {
      if (!active) setTurning(false);
    },
  };
}
