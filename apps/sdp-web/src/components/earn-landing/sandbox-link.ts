import {
  dashboardPageHref,
  type HomepageLinks,
  type SignupLink,
} from "@/components/homepage/homepage-links";
import { DASHBOARD_MARKETS_SUBNAV_HREFS } from "@/lib/dashboard-navigation-loading";

/**
 * The Earn page's way into the sandbox: the hosted one where the sandbox has its own host, the
 * dashboard's Earn page for a visitor with a session here, the sign-up form for anyone else.
 *
 * @param links - The site's links, resolved for this visitor.
 * @param label - What the link says. The waitlist keeps its own label, since it is no sandbox yet.
 * @returns The link, ready to render.
 */
export function earnSandboxLink({ sandbox }: HomepageLinks, label: string): SignupLink {
  switch (sandbox.kind) {
    case "waitlist":
      return sandbox;
    case "dashboard":
      return { ...sandbox, href: dashboardPageHref(DASHBOARD_MARKETS_SUBNAV_HREFS.earn), label };
    case "signup":
    case "hostedSandbox":
      return { ...sandbox, label };
    default: {
      const exhaustive: never = sandbox.kind;
      throw new Error(`Unknown sandbox link: ${exhaustive}`);
    }
  }
}
