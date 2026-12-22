import { type ComponentProps, type ComponentType, type LazyExoticComponent, lazy } from "react";
import type { EarnCancelSection } from "./earn-cancel-section";
import type { EarnDepositSection } from "./earn-deposit-section";
import type { EarnWithdrawSection } from "./earn-withdraw-section";

/**
 * A section split from the page that opens it: its code loads on the first open, at the footprint
 * the section takes (`EarnActionSectionSkeleton`), so a page that never opens one never loads it.
 * `preload` loads it ahead, after which a section opens at once, with no skeleton between the
 * press and the form. A section opens from a member's press or link, never on the server.
 * `earn-lazy-sections.tsx` mounts it.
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

/**
 * Loads the sections' code once the browser is idle, on a page where a member who can act may
 * open one.
 *
 * @returns Cancels the load if it has not started, for a page that leaves first.
 */
export function preloadEarnSectionsWhenIdle(): () => void {
  const start = () => {
    preloadEarnDepositSection();
    preloadEarnWithdrawSection();
    preloadEarnCancelSection();
  };
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(start, { timeout: 2000 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(start, 200);
  return () => window.clearTimeout(handle);
}
