"use client";

import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { joinSkeletonPulse } from "@/lib/skeleton-pulse";

const FACT_IDS = ["earned", "apy", "deposited", "shares"] as const;
const DETAIL_COLUMNS = [
  ["transaction", "source", "curator", "liquidity", "terms"],
  ["deployed", "share-token", "fees", "audit"],
] as const;
const QUESTION_IDS = ["timing", "stablecoins", "shares", "empty"] as const;

/** The state band while it reads: its glyph, the state and the line under it, at its height. */
export function StrategyRecordBandSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="flex items-start gap-3 rounded-card bg-surface-tile px-5 py-3"
    >
      <div className="flex h-5 shrink-0 items-center">
        <SkeletonBlock className="size-4 rounded-full" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex h-5 items-center">
          <SkeletonBlock className="h-3.5 w-24" />
        </div>
        <div className="flex h-5 items-center">
          <SkeletonBlock className="h-3.5 w-80 max-w-full" />
        </div>
      </div>
    </div>
  );
}

/**
 * The Position block while the holdings read: its label, hero and four facts, at the held
 * layout's footprint, so a holding lands without moving the page.
 */
export function StrategyRecordPositionSkeleton() {
  return (
    <section
      aria-hidden="true"
      className="flex flex-col gap-4"
      data-strategy-record-position-loading
    >
      <div className="flex min-h-6 items-center">
        <SkeletonBlock className="h-3 w-16" />
      </div>
      <div>
        <div className="flex h-11 items-center">
          <SkeletonBlock className="h-9 w-56 max-w-full" />
        </div>
        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-5 @2xl:grid-cols-4">
          {FACT_IDS.map((id) => (
            <div className="flex flex-col gap-1.5 py-0.5" key={id}>
              <SkeletonBlock className="h-3 w-16" />
              <SkeletonBlock className="h-3.5 w-24" />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/**
 * A strategy's record while it reads, at the held layout's footprint: the state band, the
 * position's label, hero and four facts, Details in two columns and the Questions. The route
 * draws it while the page loads, and the record keeps it until everything its first view states
 * has read, so the page shows one skeleton, then the record. Its pulse joins the one on screen,
 * so the route's skeleton giving way to the page's never blinks.
 */
export function StrategyRecordSkeletonContent() {
  return (
    <div
      className="-mt-1 flex min-w-0 flex-col gap-8 md:gap-16"
      data-strategy-record-loading
      ref={joinSkeletonPulse}
    >
      <StrategyRecordBandSkeleton />

      <StrategyRecordPositionSkeleton />

      <section className="flex flex-col gap-4">
        <div className="flex min-h-6 items-center">
          <SkeletonBlock className="h-4 w-20" />
        </div>
        <div className="grid min-w-0 gap-x-12 md:grid-cols-2">
          {DETAIL_COLUMNS.map((column) => (
            <div key={column.join("-")}>
              {column.map((id) => (
                <div
                  className="flex items-center gap-3 border-b border-border-subtle py-3.5 md:last:border-b-0"
                  key={id}
                >
                  <SkeletonBlock className="h-3 w-24 shrink-0" />
                  <SkeletonBlock className="h-3.5 w-32" />
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-4">
        <div className="flex min-h-6 items-center">
          <SkeletonBlock className="h-4 w-24" />
        </div>
        <div className="flex flex-col">
          {QUESTION_IDS.map((id) => (
            <div
              className="flex min-h-11 items-center border-b border-border-subtle py-3 last:border-b-0"
              key={id}
            >
              <SkeletonBlock className="h-3.5 w-72 max-w-full" />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

/** The record route's loading screen: the record's skeleton in the page's panel. */
export function EarnStrategyRecordSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel aria-busy="true" data-loading-layout="earn-strategy-record">
      <StrategyRecordSkeletonContent />
    </DashboardWorkspaceOverviewPanel>
  );
}
