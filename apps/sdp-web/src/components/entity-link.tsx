"use client";

import { cn } from "@sdp/ui/cn";
import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";
import type { HTMLAttributeAnchorTarget, MouseEventHandler, ReactNode } from "react";
import { DashboardTabLink } from "@/components/dashboard-tab-link";

/**
 * Internal link to an entity's dashboard page: a truncating label with an
 * arrow affordance so linked entity references read as navigable.
 *
 * @param props.href - The entity page path.
 * @param props.children - The entity label.
 * @param props.onClick - Optional click handler, e.g. to stop row navigation.
 * @param props.className - Extra classes merged onto the link.
 * @param props.tabDetail - Open a record in a sibling tab in place and preserve Back.
 * @param props.prefetch - Disable prefetch for repeated references in tables.
 * @param props.target - Where the link opens, e.g. `_blank` to keep the current page.
 * @returns The entity link element.
 */
export function EntityLink({
  href,
  children,
  onClick,
  className,
  target,
  prefetch,
  tabDetail = false,
}: {
  href: string;
  children: ReactNode;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  className?: string;
  target?: HTMLAttributeAnchorTarget;
  prefetch?: boolean;
  tabDetail?: boolean;
}) {
  const linkProps = {
    href,
    onClick,
    target,
    className: cn(
      "inline-flex min-w-0 max-w-full items-center gap-1 underline-offset-4 hover:underline focus-visible:underline",
      className
    ),
  };
  const label = (
    <>
      <span className="min-w-0 truncate">{children}</span>
      <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-tertiary" />
    </>
  );
  return tabDetail ? (
    <DashboardTabLink {...linkProps} pushHistory>
      {label}
    </DashboardTabLink>
  ) : (
    <Link {...linkProps} prefetch={prefetch}>
      {label}
    </Link>
  );
}
