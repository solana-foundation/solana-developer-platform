import type { LucideIcon } from "lucide-react";
import type { ElementType, ReactNode } from "react";
import { cn } from "./cn";

/** What the tile renders its link with: an anchor, or the host's router link (sdp-web's next/link). */
export type ActionTileLinkComponent = ElementType<{
  href: string;
  className?: string;
  children?: ReactNode;
}>;

/**
 * A tinted, borderless tile that starts a flow: icon at the top, name and a one-line promise
 * at the bottom. Flat by design; hover deepens the tint. 120px tall in a 16px inset, a 20px
 * icon, then a 15px name over a 13px line, as the design draws it.
 */
export function ActionTile({
  linkComponent: Link = "a",
  href,
  icon: Icon,
  label,
  description,
  className,
}: {
  href?: string;
  icon: LucideIcon;
  label: string;
  description: string;
  className?: string;
  linkComponent?: ActionTileLinkComponent;
}) {
  const content = (
    <>
      <Icon className="size-5 text-secondary" strokeWidth={1.5} aria-hidden="true" />
      <span className="min-w-0">
        <span
          className={cn("block text-nav font-medium", href ? "text-primary" : "text-secondary")}
        >
          {label}
        </span>
        <span className="block text-meta text-secondary">{description}</span>
      </span>
    </>
  );
  const frame =
    "flex min-h-[120px] min-w-0 flex-col justify-between gap-5 rounded-control bg-fill-subtle p-4";
  if (href === undefined) {
    return (
      <button
        className={cn(frame, "cursor-not-allowed text-left", className)}
        disabled
        type="button"
      >
        {content}
      </button>
    );
  }
  return (
    <Link
      href={href}
      className={cn(
        frame,
        "transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary motion-reduce:transition-none",
        className
      )}
    >
      {content}
    </Link>
  );
}
