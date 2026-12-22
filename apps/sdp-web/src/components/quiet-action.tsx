import { cn } from "@sdp/ui/cn";
import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { DashboardTabLink } from "@/components/dashboard-tab-link";

/** The design's quiet action: secondary ink that turns primary on hover, beside its arrow. */
const QUIET_ACTION =
  "group/action inline-flex min-h-6 items-center gap-1 rounded-sm font-medium text-secondary outline-none transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-[var(--button-focus-ring)]";

/** The design's arrow, which leans toward where its action goes on hover. */
function QuietActionArrow() {
  return (
    <ArrowUpRightIcon
      aria-hidden="true"
      className="size-3.5 shrink-0 text-tertiary transition-[translate,color] group-hover/action:translate-x-0.75 group-hover/action:-translate-y-0.75 group-hover/action:text-primary motion-reduce:transition-none"
    />
  );
}

/**
 * A quiet text action with the design's arrow, at the size of the text around it.
 *
 * @param props - Button props; it is always `type="button"`.
 * @returns The action.
 */
export function QuietAction({ children, className, ...props }: ComponentProps<"button">) {
  return (
    <button className={cn(QUIET_ACTION, className)} type="button" {...props}>
      {children}
      <QuietActionArrow />
    </button>
  );
}

/**
 * A quiet text link with the design's arrow, to another page.
 *
 * @param props - The link's props.
 * @param props.children - Its words.
 * @param props.href - The project-scoped href.
 * @returns The link.
 */
export function QuietLink({ children, href }: { children: ReactNode; href: string }) {
  return (
    <Link className={QUIET_ACTION} href={href}>
      {children}
      <QuietActionArrow />
    </Link>
  );
}

/**
 * A quiet text link with the design's arrow that switches to another `?tab=` tab of its page in
 * place (`DashboardTabLink`), and follows its href to any other page.
 *
 * @param props - The link's props.
 * @param props.children - Its words.
 * @param props.href - The project-scoped href, its `?tab=` included.
 * @param props.clears - Filters to reset when switching tabs.
 * @returns The link.
 */
export function QuietTabLink({
  children,
  href,
  clears,
}: {
  children: ReactNode;
  href: string;
  clears?: readonly string[];
}) {
  return (
    <DashboardTabLink className={QUIET_ACTION} href={href} clears={clears}>
      {children}
      <QuietActionArrow />
    </DashboardTabLink>
  );
}
