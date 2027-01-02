import { cn } from "@sdp/ui/cn";
import type { ReactNode } from "react";
import styles from "./homepage.module.css";
import { HomepageFooter } from "./homepage-footer";
import type { HomepageLinks, SitePage } from "./homepage-links";
import { HomepageNav } from "./homepage-nav";
import { homepageRootStyle } from "./layout";

/*
 * Without script the page must still read: the blocks that rise in (`data-rise`), the code lines
 * and status that roll in (`data-roll-in`), the letters that form in (`data-form-letter`) and the
 * bubbles that wait on their phrase (`data-form-phrase`) wait on client effects, so a noscript
 * style sets them in their final state (the hero's run on a CSS clock and need none). Stable data
 * attributes, since the CSS modules' class names are hashed. With script it never applies.
 */
const NOSCRIPT_CSS = [
  "[data-rise]{opacity:1!important;transform:none!important;clip-path:none!important}",
  "[data-roll-in]{opacity:1!important;transform:none!important}",
  "[data-form-letter]{color:inherit!important;-webkit-text-stroke:0!important;filter:none!important;opacity:1!important;transform:none!important}",
  "[data-state=hidden] [data-form-phrase]::before{opacity:1!important}",
].join("");

/** What every public page stands in: the site's palette, its bar and its footer. */
export function SiteFrame({
  page,
  links,
  brandBadge,
  className,
  children,
}: {
  page: SitePage;
  links: HomepageLinks;
  brandBadge: string | null;
  /** The page's own scale, on its content alone. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(styles.root, page === "earn" && styles.wideMargins)}
      style={homepageRootStyle}
      data-homepage-root
    >
      <noscript>
        <style>{NOSCRIPT_CSS}</style>
      </noscript>
      <HomepageNav page={page} links={links} brandBadge={brandBadge} />
      <main id="main" className={className}>
        {children}
      </main>
      <HomepageFooter page={page} links={links} />
    </div>
  );
}
