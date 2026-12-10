"use client";

import {
  type ComponentProps,
  type ComponentType,
  type LazyExoticComponent,
  lazy,
  Suspense,
  useState,
} from "react";
import { EarnActionSectionSkeleton } from "./earn-action-section";
import type { EarnDepositSection } from "./earn-deposit-section";
import type { EarnWithdrawSection } from "./earn-withdraw-section";

/**
 * A section split from the page that opens it: its code loads on the first open, at the footprint
 * the section takes (`EarnActionSectionSkeleton`), so a page that never opens one never loads it.
 * `preload` loads it ahead, after which a section opens at once, with no skeleton between the
 * press and the form. A section opens from a member's press or link, never on the server.
 */
interface SplitSection<P extends object> {
  /** The section once its code has loaded, else undefined. */
  readonly loaded: () => ComponentType<P> | undefined;
  readonly preload: () => Promise<ComponentType<P>>;
  readonly Lazy: LazyExoticComponent<ComponentType<P>>;
}

function splitSection<P extends object>(load: () => Promise<ComponentType<P>>): SplitSection<P> {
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

/**
 * Mounts a split section. Whether it waits on its code is settled as it mounts, so a section never
 * changes shape under its own state: one already loaded renders at once, else the skeleton holds
 * its place until the code arrives.
 */
function SplitSectionMount<P extends object>({
  section,
  sectionProps,
}: {
  readonly section: SplitSection<P>;
  readonly sectionProps: P;
}) {
  const [Ready] = useState(section.loaded);
  if (Ready !== undefined) return <Ready {...sectionProps} />;
  const Lazy = section.Lazy;
  return (
    <Suspense fallback={<EarnActionSectionSkeleton />}>
      <Lazy {...sectionProps} />
    </Suspense>
  );
}

type DepositSectionProps = ComponentProps<typeof EarnDepositSection>;
type WithdrawSectionProps = ComponentProps<typeof EarnWithdrawSection>;

const deposit = splitSection<DepositSectionProps>(() =>
  import("./earn-deposit-section").then((module) => module.EarnDepositSection)
);

const withdraw = splitSection<WithdrawSectionProps>(() =>
  import("./earn-withdraw-section").then((module) => module.EarnWithdrawSection)
);

/** The deposit section, split from the pages that open it (`splitSection`). */
export function LazyEarnDepositSection(props: DepositSectionProps) {
  return <SplitSectionMount section={deposit} sectionProps={props} />;
}

/** The withdraw section, split the same way. */
export function LazyEarnWithdrawSection(props: WithdrawSectionProps) {
  return <SplitSectionMount section={withdraw} sectionProps={props} />;
}

/**
 * Loads the deposit section's code ahead of its first open, as a member who can act points at
 * Deposit. Loading again costs nothing: the first load is kept.
 */
export function preloadEarnDepositSection(): void {
  deposit.preload().catch(() => undefined);
}

/** Loads the withdraw section's code ahead of its first open (`preloadEarnDepositSection`). */
export function preloadEarnWithdrawSection(): void {
  withdraw.preload().catch(() => undefined);
}

/**
 * Loads both sections' code once the browser is idle, on a page where a member who can act may
 * open one.
 *
 * @returns Cancels the load if it has not started, for a page that leaves first.
 */
export function preloadEarnSectionsWhenIdle(): () => void {
  const start = () => {
    preloadEarnDepositSection();
    preloadEarnWithdrawSection();
  };
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(start, { timeout: 2000 });
    return () => window.cancelIdleCallback(handle);
  }
  const handle = window.setTimeout(start, 200);
  return () => window.clearTimeout(handle);
}
