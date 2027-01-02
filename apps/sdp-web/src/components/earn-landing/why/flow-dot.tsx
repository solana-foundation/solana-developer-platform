import { easeIn, easeOut } from "motion/react";
import { useEffect, useRef } from "react";
import styles from "./why.module.css";

/** One dot's turn: its run down the line, then the wait for the others'. */
const TURN_MS = 4400;

/**
 * The run's legs, each a span of the turn, of the line and of the dot's light: it leaves one box
 * gathering speed, crosses at one speed and slows into the next.
 */
const LEGS = [
  { turn: [0, 0.09], line: [0.1, 0.24], light: [0, 1], pace: easeIn },
  { turn: [0.09, 0.31], line: [0.24, 0.76], light: [1, 1], pace: (time: number) => time },
  { turn: [0.31, 0.37], line: [0.76, 0.9], light: [1, 0], pace: easeOut },
] as const;

/** Keyframes along each leg, near enough to each other to hold the curve. */
const STEPS = 32;

/** The point a share of the way along a span. */
function within([from, to]: readonly [number, number], share: number): number {
  return from + (to - from) * share;
}

/** One turn down `line`, in transform and opacity alone, which the browser moves without painting. */
function turnDown(line: string): Keyframe[] {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", line);
  const length = path.getTotalLength();
  const run = LEGS.flatMap((leg) =>
    Array.from({ length: STEPS + 1 }, (_, step) => {
      const time = step / STEPS;
      const share = leg.pace(time);
      const { x, y } = path.getPointAtLength(length * within(leg.line, share));
      return {
        offset: within(leg.turn, time),
        opacity: within(leg.light, share),
        transform: `translate(${x}px, ${y}px)`,
      };
    })
  );
  return [...run, { ...run.at(-1), offset: 1 }];
}

/** A dot running down a line, over and over, while it is mounted. */
export function FlowDot({ line, delayMs }: { line: string; delayMs: number }) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const run = ref.current?.animate(turnDown(line), {
      duration: TURN_MS,
      delay: delayMs,
      iterations: Number.POSITIVE_INFINITY,
    });
    return () => run?.cancel();
  }, [line, delayMs]);

  return <i ref={ref} className={styles.dot} />;
}
