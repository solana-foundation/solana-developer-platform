"use client";

import Link from "next/link";
import type { ComponentProps, MouseEvent } from "react";
import { pushDashboardSearchParams, replaceDashboardSearchParams } from "@/lib/dashboard-url-state";

/** A click the browser handles itself: another button, or a key asking for a new tab or window. */
function opensElsewhere(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/**
 * A link to another `?tab=` tab of the page it sits on, such as an empty state's way to the
 * page's setup tab. A plain click switches tabs as the header strip does: shallowly, so the page
 * keeps its state and makes no server round trip. Any other click, or a link to another page,
 * follows the href, so it stays a real link.
 *
 * @param props - Next `Link` props.
 * @param props.href - The tab's project-scoped href, its `?tab=` included.
 * @param props.pushHistory - Keep the previous view in history when opening a detail.
 * @param props.clears - Params the switch removes unless the href sets them, such as the
 *   destination tab's filters, so a link names the whole view it opens.
 * @returns The tab link.
 */
export function DashboardTabLink({
  href,
  clears = [],
  pushHistory = false,
  onClick,
  ...props
}: Omit<ComponentProps<typeof Link>, "href" | "prefetch"> & {
  href: string;
  clears?: readonly string[];
  pushHistory?: boolean;
}) {
  return (
    <Link
      {...props}
      href={href}
      // A plain click never navigates, so there is nothing to prefetch.
      prefetch={false}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || opensElsewhere(event)) return;
        const target = new URL(href, window.location.href);
        if (target.pathname !== window.location.pathname) return;
        event.preventDefault();
        // The strip's update: the href's params, the default tab as no `?tab=`, page 1.
        const update = pushHistory ? pushDashboardSearchParams : replaceDashboardSearchParams;
        update({
          ...Object.fromEntries(clears.map((key) => [key, null])),
          ...Object.fromEntries(target.searchParams),
          tab: target.searchParams.get("tab"),
          page: null,
        });
      }}
    />
  );
}
