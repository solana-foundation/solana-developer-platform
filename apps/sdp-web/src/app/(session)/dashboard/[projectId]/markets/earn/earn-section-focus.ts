/**
 * Focuses a section's heading as it opens (pass it as `headingRef`), and brings the heading into
 * view where the control that opened it sits further down the page, such as a request's Get
 * shares back, gliding there unless the viewer asks for reduced motion.
 *
 * @param heading - The section's heading, once mounted.
 */
export function focusEarnSectionHeading(heading: HTMLHeadingElement | null): void {
  if (heading === null) return;
  heading.focus({ preventScroll: true });
  // jsdom implements neither.
  if (typeof heading.scrollIntoView !== "function" || typeof window.matchMedia !== "function") {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  heading.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
}
