import {
  type HomepageLinks,
  type SignupLink,
  waitlistHref,
} from "@/components/homepage/homepage-links";

/** The dashboard's Earn page. */
const EARN_DASHBOARD_PATH = "/dashboard/markets/earn";

/**
 * The Earn page's way into the sandbox: the hosted one where the sandbox has its own host, the
 * dashboard's Earn page for a visitor with a session here, the sign-up form for anyone else.
 *
 * @param links - The site's links, resolved for this visitor.
 * @param label - What the link says. The waitlist keeps its own label, since it is no sandbox yet.
 * @returns The link, ready to render.
 */
export function earnSandboxLink(links: HomepageLinks, label: string): SignupLink {
  if (links.sandbox.href === waitlistHref) return links.sandbox;
  if (links.signedIn && !links.sandbox.external) {
    return { href: EARN_DASHBOARD_PATH, label, external: false };
  }
  return { ...links.sandbox, label };
}
