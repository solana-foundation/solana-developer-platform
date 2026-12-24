import { type ComponentProps, type ComponentType, type LazyExoticComponent, lazy } from "react";
import type { EarnCancelSection } from "./earn-cancel-section";
import type { EarnDepositSection } from "./earn-deposit-section";
import type { EarnOperationReviewModal } from "./earn-operation-review";
import type { EarnWithdrawSection } from "./earn-withdraw-section";

/**
 * A section, or Activity's review, split from the page that opens it: its code loads on the first
 * open, at the footprint it takes, so a page that never opens one never loads it. `preload` loads
 * it ahead, after which it opens at once, with no placeholder between the press and the form. It
 * opens from a member's press or link, never on the server. `SplitSectionMount` mounts it.
 */
export interface SplitSection<P extends object> {
  /** The section once its code has loaded, else undefined. */
  readonly loaded: () => ComponentType<P> | undefined;
  readonly preload: () => Promise<ComponentType<P>>;
  readonly Lazy: LazyExoticComponent<ComponentType<P>>;
}

/**
 * Splits a section from the pages that open it (`SplitSection`). Its code loads once for the
 * page and stays loaded.
 *
 * @param load - Loads the section's code.
 * @returns The split section.
 */
export function splitSection<P extends object>(
  load: () => Promise<ComponentType<P>>
): SplitSection<P> {
  let loaded: ComponentType<P> | undefined;
  let loading: Promise<ComponentType<P>> | undefined;
  const preload = (): Promise<ComponentType<P>> => {
    loading ??= load().then(
      (component) => {
        loaded = component;
        return component;
      },
      (error: unknown) => {
        // A failed fetch can be tried again by the next open or preload.
        loading = undefined;
        throw error;
      }
    );
    return loading;
  };
  return {
    loaded: () => loaded,
    preload,
    Lazy: lazy(async () => ({ default: await preload() })),
  };
}

export type DepositSectionProps = ComponentProps<typeof EarnDepositSection>;
export type WithdrawSectionProps = ComponentProps<typeof EarnWithdrawSection>;
export type CancelSectionProps = ComponentProps<typeof EarnCancelSection>;
type ReviewModalProps = ComponentProps<typeof EarnOperationReviewModal>;

/** The deposit section, split from the pages that open it. */
export const earnDepositSection = splitSection<DepositSectionProps>(() =>
  import("./earn-deposit-section").then((module) => module.EarnDepositSection)
);

/** The withdraw section, split the same way. */
export const earnWithdrawSection = splitSection<WithdrawSectionProps>(() =>
  import("./earn-withdraw-section").then((module) => module.EarnWithdrawSection)
);

/** The cancel section, split the same way. */
export const earnCancelSection = splitSection<CancelSectionProps>(() =>
  import("./earn-cancel-section").then((module) => module.EarnCancelSection)
);

/** Activity's review dialog, split the same way. */
export const earnReviewModal = splitSection<ReviewModalProps>(() =>
  import("./earn-operation-review").then((module) => module.EarnOperationReviewModal)
);

/**
 * Loads the deposit section's code ahead of its first open, as a member who can act points at
 * Deposit. Loading again costs nothing: the first load is kept.
 */
export function preloadEarnDepositSection(): void {
  earnDepositSection.preload().catch(() => undefined);
}

/** Loads the withdraw section's code ahead of its first open (`preloadEarnDepositSection`). */
export function preloadEarnWithdrawSection(): void {
  earnWithdrawSection.preload().catch(() => undefined);
}

/** Loads the cancel section's code ahead of its first open (`preloadEarnDepositSection`). */
export function preloadEarnCancelSection(): void {
  earnCancelSection.preload().catch(() => undefined);
}

/** Starts a load once the browser is idle, and returns what cancels it before then. */
function whenIdle(start: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(start, { timeout: 2000 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(start, 200);
  return () => window.clearTimeout(handle);
}

/**
 * Loads the sections' code once the browser is idle, on a page where a member who can act may
 * open one.
 *
 * @returns Cancels the load if it has not started, for a page that leaves first.
 */
export function preloadEarnSectionsWhenIdle(): () => void {
  return whenIdle(() => {
    preloadEarnDepositSection();
    preloadEarnWithdrawSection();
    preloadEarnCancelSection();
  });
}

/** Loads the review's code once Activity is idle (`preloadEarnSectionsWhenIdle`). */
export function preloadEarnReviewWhenIdle(): () => void {
  return whenIdle(() => void earnReviewModal.preload().catch(() => undefined));
}
