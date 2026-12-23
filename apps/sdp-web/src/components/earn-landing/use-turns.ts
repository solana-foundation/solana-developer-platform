import { useReducedMotion } from "motion/react";
import { type RefObject, useEffect, useState } from "react";
import { watchActive } from "@/lib/use-scene-active";

type Turns = {
  /** The item whose turn it is. */
  current: number;
  /** The turn is running out: the item on it may draw how much is left. */
  playing: boolean;
  /** Shows one item and keeps it: the turns stop for good. */
  pick: (index: number) => void;
};

/**
 * Items that take turns while their block is on screen, until the reader picks one. Under reduced
 * motion the first one stays until then.
 *
 * @param ref - The block whose visibility runs the turns.
 * @param options.count - How many items there are.
 * @param options.turnMs - How long each one stays.
 * @param options.threshold - The part of the block that must show for the turns to run.
 * @returns The item on now, whether its turn is running, and the way to pick one.
 */
export function useTurns(
  ref: RefObject<Element | null>,
  { count, turnMs, threshold }: { count: number; turnMs: number; threshold: number }
): Turns {
  const reducedMotion = useReducedMotion();
  const [current, setCurrent] = useState(0);
  const [picked, setPicked] = useState(false);
  const [onScreen, setOnScreen] = useState(false);
  const playing = onScreen && !picked && !reducedMotion;

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return watchActive(element, { threshold }, setOnScreen);
  }, [ref, threshold]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => setCurrent((current + 1) % count), turnMs);
    return () => window.clearTimeout(timer);
  }, [playing, current, count, turnMs]);

  const pick = (index: number) => {
    setPicked(true);
    setCurrent(index);
  };

  return { current, playing, pick };
}
