import { cn } from "@sdp/ui/cn";
import type { ComponentProps } from "react";

// `scrollbar-gutter: stable` reserves the scrollbar track permanently on this
// scroll container. Without it, expanding content (e.g. an issuance list row)
// summons the scrollbar, the content box loses its width, and every column
// reflows mid-animation — worse on Windows/classic scrollbars where the track
// is always ~15px. The gutter makes the scrollbar appear inside already-reserved
// space, so there's no width jump to compensate for. The `html` rule in
// globals.css is inert here because the shell locks the viewport and this inner
// panel is what actually scrolls.
//
// A page already sets its content in its own column, so the panel's content shares the
// title's left and right edges. The panel itself spans the whole work area (the shell's section
// is its size container, `100cqw`) and pads back in to the column: the scrollbar sits at the
// window's edge as the design's page scroll does, not in the middle of the screen, and a table
// row's hover tint can bleed past its text without this scroll container clipping it. The 36px
// top is the design's distance from the title row (or the tabs) to the first content block
// (28px on a phone); 64px closes the page.
export const dashboardWorkspaceOverviewPanelClassName =
  "sdp-quiet-scroll h-full min-h-0 overflow-y-auto mx-[calc((100%-100cqw)/2)] w-auto px-[calc((100cqw-100%)/2)] pt-7 pb-16 [scrollbar-gutter:auto] md:px-[calc((100cqw-100%)/2)] md:pt-9 md:pb-16";

/**
 * The standard playground/chrome panel: absolutely positioned to fill the
 * shell, column flex, with no padding of its own. The panel keeps the same 36px (28 on
 * a phone) between the tabs and the playground as the overview keeps between the tabs and its content,
 * and scrolls the playground the way the overview panel scrolls: edge to edge of the work area,
 * padded back to the column (its layout has no scroll region of its own).
 */
export const dashboardWorkspacePlaygroundPanelClassName =
  "sdp-quiet-scroll absolute inset-0 flex min-h-0 flex-col mx-[calc((100%-100cqw)/2)] overflow-y-auto px-[calc((100cqw-100%)/2)] pt-7 md:pt-9";

export function DashboardWorkspaceOverviewPanel({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn(dashboardWorkspaceOverviewPanelClassName, className)} {...props} />;
}

/**
 * An overview's top band, shared by Home, Payments and Markets and their skeletons: the hero
 * beside the action tiles from a laptop up, stacked on a phone.
 */
export const dashboardOverviewColumnsClassName = "grid min-w-0 gap-10 lg:grid-cols-2 lg:gap-12";

/** An overview's action tiles, two to a row from the top of their column: 2x2 on a phone. */
export const dashboardOverviewTilesClassName = "grid min-w-0 grid-cols-2 content-start gap-2";

/**
 * Full-height bordered card that list pages render inside a
 * DashboardWorkspaceOverviewPanel: filter header, rows, and paginated footer
 * stack in a column that stretches to the panel's height when short and grows
 * past it when rows overflow, so the panel scrolls. `shrink-0 grow` (not
 * `flex-1`) is load-bearing: `overflow-hidden` zeroes a flex item's automatic
 * min-height, and a shrinkable card would clamp to the panel and clip rows.
 *
 * @param props - Standard div props; `className` is merged onto the card.
 * @param props.clamp - Clamp the card to the panel's height instead of growing
 * past it, for pages that scroll their rows in an internal overflow region
 * (the panel then carries `overflow-hidden` instead of scrolling).
 * @returns The card element.
 */
export function DashboardWorkspaceCard({
  className,
  clamp,
  ...props
}: ComponentProps<"div"> & { clamp?: boolean }) {
  return (
    <div
      className={cn(
        "flex min-w-0 shrink-0 grow flex-col overflow-hidden rounded-lg border border-border-default bg-surface-raised",
        clamp && "shrink basis-0",
        className
      )}
      {...props}
    />
  );
}
