"use client";

import { cn } from "@sdp/ui/cn";
import { type CSSProperties, type ReactNode, useRef } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import { useTurns } from "@/components/earn-landing/use-turns";
import styles from "./use-cases.module.css";

const TURN_MS = 6000;

type DepositStep = {
  id: string;
  /** What happens, and the rest of the sentence after it. */
  lead: string;
  rest: string;
  /** What the step says under its own panel, where there is no list beside it. */
  caption: string;
  screen: ReactNode;
};

/**
 * How a deposit works, one step after another: a list beside one panel, whose steps take turns
 * until the reader picks one. On a narrow page the panels are swiped, each with its own words.
 */
export function DepositSteps({ title, steps }: { title: string; steps: readonly DepositStep[] }) {
  const block = useRef<HTMLDivElement>(null);
  const { current, playing, pick } = useTurns(block, {
    count: steps.length,
    turnMs: TURN_MS,
    threshold: 0.5,
  });

  return (
    <div ref={block} className={styles.deposit}>
      <div>
        <h3 className={page.itemTitle}>{title}</h3>
        <ol
          className={cn(page.turns, styles.list)}
          data-playing={playing}
          // SAFETY: CSSProperties has no entry for custom properties; --turn times the filling line.
          style={{ "--turn": `${TURN_MS}ms` } as CSSProperties}
        >
          {steps.map(({ id, lead, rest }, index) => (
            <li key={id}>
              <button
                type="button"
                aria-current={index === current ? "step" : undefined}
                onClick={() => pick(index)}
              >
                <span>
                  <b>{lead}</b> <span>{rest}</span>
                </span>
              </button>
            </li>
          ))}
        </ol>
      </div>
      <div className={styles.steps}>
        {steps.map(({ id, lead, caption, screen }, index) => (
          <div key={id} className={styles.step} data-current={index === current}>
            <div className={styles.visual}>{screen}</div>
            <h4>{lead}</h4>
            <p className={page.text}>{caption}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
