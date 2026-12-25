"use client";

import { cn } from "@sdp/ui/cn";
import { useInView, useReducedMotion } from "motion/react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import styles from "./form-headline.module.css";
import { useRiseArrived } from "./rise";

/** A run of headline text, optionally wrapped in its own span (a highlighted phrase), or a line break. */
export type HeadlinePart = string | { text: string; className?: string } | { lineBreak: true };

/**
 * "paint": the stages run on a CSS clock from first paint (`formAt`), never set by script.
 * "bloom": the other motion's one stage before "solid".
 */
type FormState = "hidden" | "outline" | "mat" | "solid" | "paint" | "bloom";

/** One letter's bloom, as form-headline.module.css times it. */
const BLOOM_MS = 1000;

type Word = { key: string; letters: { key: string; index: number; letter: string }[] };
/** `last`: the index of the run's last letter, which sets the moment its phrase is set. */
type Run = { key: string; className?: string; last: number; items: (Word | " ")[] };
type Piece = Run | { key: string; lineBreak: true };

// Custom property names, kept out of the JSX so they read as style, not copy.
const LETTER_INDEX = "--letter-index";
const LETTER_STAGGER = "--letter-stagger";
const FORM_START = "--form-start";
const FORM_SPREAD = "--form-spread";
const LETTER_LAST = "--letter-last";
const RUN_END = "--run-end";

function partText(part: HeadlinePart): string {
  if (typeof part === "string") return part;
  return "text" in part ? part.text : " ";
}

/**
 * Splits the parts into runs of whole words of letters, numbering the letters across the whole
 * headline so they form one after another. Whitespace stays a plain space so lines can wrap.
 */
export function splitHeadline(parts: readonly HeadlinePart[]): {
  pieces: Piece[];
  letterCount: number;
} {
  let index = 0;
  const pieces = parts.map((part, partIndex): Piece => {
    const key = `p${partIndex}`;
    if (typeof part !== "string" && "lineBreak" in part) return { key, lineBreak: true };
    const items: (Word | " ")[] = [];
    for (const chunk of partText(part).split(/(\s+)/)) {
      if (!chunk) continue;
      if (/^\s+$/.test(chunk)) {
        items.push(" ");
        continue;
      }
      const letters = Array.from(chunk).map((letter) => {
        const letterIndex = index;
        index += 1;
        return { key: `l${letterIndex}`, index: letterIndex, letter };
      });
      items.push({ key: `w${letters[0]?.index}`, letters });
    }
    return {
      key,
      className: typeof part === "string" ? undefined : part.className,
      last: index - 1,
      items,
    };
  });
  return { pieces, letterCount: index };
}

type FormHeadlineProps = {
  as?: "h1" | "h2" | "h3";
  parts: readonly HeadlinePart[];
  className?: string;
  /** Milliseconds between letters. */
  stagger?: number;
  /**
   * How the letters form: "outline" (the default) draws them, blurs them magenta and sets the ink;
   * "bloom" raises each one out of a violet blur.
   */
  motion?: "outline" | "bloom";
  /**
   * Starts the headline from outside (the hero times its own). When omitted, the headline forms
   * 160ms after its `Rise` block arrives, or when it reaches the screen outside any block.
   */
  start?: boolean;
  /**
   * Forms this many milliseconds after first paint, on a CSS clock alone, so the headline never
   * waits on hydration (the hero's). `start` is then ignored.
   */
  formAt?: number;
};

/**
 * A headline whose letters form in (`motion`). Screen readers get the sentence once, as plain
 * text; the animated letters are hidden from them. Under reduced motion the CSS shows
 * the text at once; without script, the page's noscript style does (`data-form-letter`,
 * `data-form-phrase`). A highlighted phrase carries its last letter's index (--run-end) and the
 * headline its own last letter's (--letter-last), so a phrase's CSS can bring its bubble up as
 * its letters set as ink, not before the words are there and not seconds after.
 */
export function FormHeadline({
  as: Tag = "h2",
  parts,
  className,
  stagger = 22,
  motion = "outline",
  start,
  formAt,
}: FormHeadlineProps) {
  const ref = useRef<HTMLHeadingElement>(null);
  const riseArrived = useRiseArrived();
  const inView = useInView(ref, { once: true, margin: "0px 0px -10% 0px", amount: 0.2 });
  const reducedMotion = useReducedMotion();
  const paint = formAt !== undefined;
  const [state, setState] = useState<FormState>(paint ? "paint" : "hidden");

  const shouldStart = start ?? (riseArrived === null ? inView : riseArrived);
  const startDelay = start === undefined && riseArrived !== null ? 160 : 0;
  const { pieces, letterCount } = splitHeadline(parts);
  /* the later stages wait on the whole line a little: half its letters' stagger */
  const spread = letterCount * stagger * 0.5;

  useEffect(() => {
    if (paint || !shouldStart) return;
    if (reducedMotion) {
      setState("solid");
      return;
    }
    const stages: readonly (readonly [FormState, number])[] =
      motion === "bloom"
        ? [
            ["bloom", 0],
            ["solid", (letterCount - 1) * stagger + BLOOM_MS],
          ]
        : [
            ["outline", 0],
            ["mat", 380 + spread * 0.4],
            ["solid", 980 + spread * 0.6],
          ];
    const timers = stages.map(([stage, at]) =>
      window.setTimeout(() => setState(stage), startDelay + at)
    );
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [paint, shouldStart, reducedMotion, motion, letterCount, stagger, spread, startDelay]);

  const spoken = parts.map(partText).join("").replace(/\s+/g, " ").trim();

  return (
    <Tag
      ref={ref}
      className={cn(styles.headline, className)}
      data-state={state}
      style={
        // SAFETY: CSSProperties has no entry for custom properties; these are the --* names the
        // module CSS reads.
        {
          [LETTER_STAGGER]: stagger,
          [LETTER_LAST]: letterCount - 1,
          [FORM_START]: paint ? `${formAt}ms` : undefined,
          [FORM_SPREAD]: paint ? spread : undefined,
        } as CSSProperties
      }
    >
      <span aria-hidden="true">
        {pieces.map((piece) =>
          "lineBreak" in piece ? (
            <br key={piece.key} />
          ) : (
            <span
              key={piece.key}
              className={piece.className}
              data-form-phrase={piece.className ? "" : undefined}
              style={
                // SAFETY: CSSProperties has no entry for custom properties; --run-end is read by
                // the phrase's own CSS.
                piece.className ? ({ [RUN_END]: piece.last } as CSSProperties) : undefined
              }
            >
              {piece.items.map((item) =>
                item === " " ? (
                  " "
                ) : (
                  <span key={item.key} className={styles.word}>
                    {item.letters.map((letter) => (
                      <span
                        key={letter.key}
                        className={styles.letter}
                        data-form-letter
                        style={
                          // SAFETY: CSSProperties has no entry for custom properties;
                          // --letter-index is read by the module CSS.
                          { [LETTER_INDEX]: letter.index } as CSSProperties
                        }
                      >
                        {letter.letter}
                      </span>
                    ))}
                  </span>
                )
              )}
            </span>
          )
        )}
      </span>
      <span className="sr-only">{spoken}</span>
    </Tag>
  );
}
