import type { SignupLink } from "@/components/homepage/homepage-links";

export type NavGround = "paper" | "night";

export type NavLink = {
  label: string;
  href: string;
  /** Opens in a new tab (off-site forms, the films). */
  external?: boolean;
  /** The accessible name, when the label alone does not say the link opens a new tab. */
  ariaLabel?: string;
  /** The page the visitor is on. */
  current?: boolean;
};

export type NavFeature = NavLink & { body: string };

/** The groups' panel ids (unique on the page), in the bar's order. */
export const NAV_GROUP_IDS = {
  platform: "homepage-nav-platform",
  docs: "homepage-nav-docs",
} as const satisfies Record<string, string>;

export type NavGroupId = (typeof NAV_GROUP_IDS)[keyof typeof NAV_GROUP_IDS];

/** One group of the bar: its trigger label and the panel it opens. */
export type NavGroup = {
  id: NavGroupId;
  label: string;
  features: NavFeature[];
  /** The quiet list beside the features, in reading order. */
  links: NavLink[];
};

type NavCopy = {
  skip: string;
  home: string;
  primary: string;
  menu: string;
  openMenu: string;
  closeMenu: string;
  signIn: string;
};

export type NavShellProps = {
  copy: NavCopy;
  groups: NavGroup[];
  mobileLinks: NavLink[];
  signInHref: string;
  signup: SignupLink;
  /** Show only the dashboard link (`signup`), not sign in beside it. */
  signedIn?: boolean;
  /** A badge beside the wordmark (Beta on the hosted sandbox), or null for none. */
  brandBadge?: string | null;
  /** The group the whole page belongs to; without it the section in view decides. */
  currentGroup?: NavGroupId;
  /** Clearer glass, in the ground right under the bar, with a night phone menu (the Earn page). */
  glass?: boolean;
};
