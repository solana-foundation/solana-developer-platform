/**
 * The summary type Earn's pages and the Markets overview's hero share, so the overview's "In
 * strategies" reads as Strategies' "Deposited" does. No "use client" directive: the shell's
 * loading boundary renders the hero's frame.
 */

/** The 13px label on its 16px line, an (i) after it when the figure is withheld. */
export const EARN_SUMMARY_LABEL = "flex h-4 items-center gap-1.5 text-meta text-secondary";

/** The 40px figure on its 44px line, 6px under the label. One in several currencies may wrap. */
export const EARN_SUMMARY_FIGURE =
  "mt-1.5 flex min-h-11 items-center text-amount font-medium text-primary tabular-nums";
