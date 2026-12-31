"use client";

import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * Where keyboard focus goes as an Earn section opens, reviews and closes. A control that leaves the
 * page, or is disabled, drops the focus it has to the page body, so each step says who takes it.
 */

/** Focuses a block and brings it into view, gliding there unless the viewer asks for reduced motion. */
function focusInView(block: HTMLElement): void {
  block.focus({ preventScroll: true });
  // jsdom implements neither.
  if (typeof block.scrollIntoView !== "function" || typeof window.matchMedia !== "function") {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  block.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
}

/**
 * Focuses a section's heading as it opens (pass it as `headingRef`), and brings the heading into
 * view where the control that opened it sits further down the page, such as a request's Get
 * shares back.
 *
 * @param heading - The section's heading, once mounted.
 */
export function focusEarnSectionHeading(heading: HTMLHeadingElement | null): void {
  if (heading !== null) focusInView(heading);
}

/**
 * Whether a reader waits on the terms: the control they pressed has gone, or still holds focus
 * beside them. Anywhere else, such as the heading of a section that prepares as it opens, they
 * are reading, and focus stays with them.
 */
function awaitsTerms(terms: HTMLElement): boolean {
  const { activeElement } = document;
  if (activeElement === null || activeElement === document.body) return true;
  const section = terms.closest("[data-earn-action-section]");
  return section?.contains(activeElement) === true && activeElement.matches("button, input");
}

/**
 * Moves focus to the terms a press brings, so a reader lands on what the next press agrees to. The
 * terms take no press themselves, so the same key held down, or pressed again too soon, confirms
 * nothing.
 *
 * @param arrival - Names the terms the last press brought; undefined while none are under review.
 * @returns The ref for the list of terms, itself a focus target.
 */
export function useEarnTermsFocus(arrival: string | undefined): RefObject<HTMLDListElement | null> {
  const termsRef = useRef<HTMLDListElement>(null);
  const shown = useRef(arrival);
  // Before paint, so focus never rests on the page body.
  useLayoutEffect(() => {
    if (shown.current === arrival) return;
    shown.current = arrival;
    const terms = termsRef.current;
    if (arrival !== undefined && terms !== null && awaitsTerms(terms)) focusInView(terms);
  }, [arrival]);
  return termsRef;
}

/**
 * Hands focus back as a section closes: to the control that opened it, or to a block that says
 * where the money stands when that control can't take it, held while SDP answers the press that
 * closed the section, or gone.
 *
 * @param opener - The control that opened the section, if it is still on the page.
 * @param fallback - The block that takes focus instead, itself a focus target.
 */
export function returnEarnSectionFocus(
  opener: HTMLElement | undefined,
  fallback: HTMLElement | null
): void {
  opener?.focus();
  const taken = opener !== undefined && document.activeElement === opener;
  if (!taken && fallback !== null) focusInView(fallback);
}
