"use client";

import { type ReactNode, Suspense, useState } from "react";
import { EarnActionSectionSkeleton } from "./earn-action-section";
import {
  type CancelSectionProps,
  type DepositSectionProps,
  earnCancelSection,
  earnDepositSection,
  earnWithdrawSection,
  type SplitSection,
  type WithdrawSectionProps,
} from "./earn-section-preload";

/**
 * Mounts a split section (`splitSection`, `earn-section-preload.ts`). Whether it waits on its
 * code is settled as it mounts, so a section never changes shape under its own state: one already
 * loaded renders at once, else the fallback holds its place until the code arrives.
 */
export function SplitSectionMount<P extends object>({
  fallback,
  section,
  sectionProps,
}: {
  readonly fallback: ReactNode;
  readonly section: SplitSection<P>;
  readonly sectionProps: P;
}) {
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- settled once on purpose: swapping Suspense for the loaded section later would remount it and drop its form
  const [Ready] = useState(section.loaded);
  if (Ready !== undefined) return <Ready {...sectionProps} />;
  const Lazy = section.Lazy;
  return (
    <Suspense fallback={fallback}>
      <Lazy {...sectionProps} />
    </Suspense>
  );
}

/** The deposit section, split from the pages that open it (`splitSection`). */
export function LazyEarnDepositSection(props: DepositSectionProps) {
  return (
    <SplitSectionMount
      fallback={<EarnActionSectionSkeleton />}
      section={earnDepositSection}
      sectionProps={props}
    />
  );
}

/** The withdraw section, split the same way. */
export function LazyEarnWithdrawSection(props: WithdrawSectionProps) {
  return (
    <SplitSectionMount
      fallback={<EarnActionSectionSkeleton />}
      section={earnWithdrawSection}
      sectionProps={props}
    />
  );
}

/** The cancel section, split the same way. */
export function LazyEarnCancelSection(props: CancelSectionProps) {
  return (
    <SplitSectionMount
      fallback={<EarnActionSectionSkeleton />}
      section={earnCancelSection}
      sectionProps={props}
    />
  );
}
