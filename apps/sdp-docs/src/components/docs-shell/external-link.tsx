import { ArrowUpRightIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * External MDX link. It opens in a new tab, and its arrow shows readers the
 * link leaves the docs.
 *
 * @param props - Standard anchor props; `href` must be an absolute http(s) URL.
 * @returns The anchor.
 */
export function ExternalDocsLink({
  href,
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & { href: string }) {
  return (
    <a
      href={href}
      className={cn("launch-mdx-link launch-mdx-link-external", className)}
      target="_blank"
      rel="noreferrer"
      {...props}
    >
      {children}
      <ArrowUpRightIcon size={13} aria-hidden="true" />
    </a>
  );
}
