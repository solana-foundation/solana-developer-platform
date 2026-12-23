import { getTranslations } from "@/i18n/server";
import {
  EARN_PAGE_PATH,
  type HomepageLinks,
  homepageSectionHref,
  type SitePage,
} from "./homepage-links";
import { NavShell } from "./nav/nav-shell";
import { NAV_GROUP_IDS, type NavFeature, type NavGroup, type NavLink } from "./nav/nav-types";
import { servesEarnPage } from "./release-gate";

/**
 * The public pages' sticky bar: brand, the two groups with their panels, the account actions. Its
 * third module is the Earn page where the deployment serves it, the homepage's Markets section
 * elsewhere.
 */
export async function HomepageNav({
  page,
  links,
  brandBadge = null,
}: {
  /** The page the bar stands on. */
  page: SitePage;
  links: HomepageLinks;
  /** A badge beside the wordmark (Beta on the hosted sandbox), or null for none. */
  brandBadge?: string | null;
}) {
  const t = await getTranslations();
  const sandbox: NavLink = {
    label: links.sandbox.external ? links.sandbox.label : t("Homepage.nav.platform.sandbox"),
    href: links.sandbox.href,
    external: links.sandbox.external,
  };

  const modules: NavFeature[] = [
    {
      label: t("Homepage.nav.platform.issuance.title"),
      body: t("Homepage.nav.platform.issuance.body"),
      href: homepageSectionHref(page, "issuance"),
    },
    {
      label: t("Homepage.nav.platform.payments.title"),
      body: t("Homepage.nav.platform.payments.body"),
      href: homepageSectionHref(page, "payments"),
    },
    servesEarnPage()
      ? {
          label: t("Homepage.nav.platform.earn.title"),
          body: t("Homepage.nav.platform.earn.body"),
          href: EARN_PAGE_PATH,
          current: page === "earn",
        }
      : {
          label: t("Homepage.nav.platform.markets.title"),
          body: t("Homepage.nav.platform.markets.body"),
          href: homepageSectionHref(page, "markets"),
        },
  ];
  const partners: NavLink = {
    label: t("Homepage.nav.platform.partners"),
    href: homepageSectionHref(page, "stack"),
  };
  const interfaces: NavLink = {
    label: t("Homepage.nav.platform.interfaces"),
    href: homepageSectionHref(page, "interfaces"),
  };

  const groups: NavGroup[] = [
    {
      id: NAV_GROUP_IDS.platform,
      label: t("Homepage.nav.platform.label"),
      features: modules,
      links: [
        partners,
        interfaces,
        { label: t("Homepage.nav.platform.network"), href: homepageSectionHref(page, "network") },
        sandbox,
      ],
    },
    {
      id: NAV_GROUP_IDS.docs,
      label: t("Homepage.nav.docs.label"),
      features: [
        {
          label: t("Homepage.nav.docs.docs.title"),
          body: t("Homepage.nav.docs.docs.body"),
          href: links.docs,
        },
        {
          label: t("Homepage.nav.docs.openapi.title"),
          body: t("Homepage.nav.docs.openapi.body"),
          href: links.openapi,
        },
        {
          label: t("Homepage.nav.docs.llms.title"),
          body: t("Homepage.nav.docs.llms.body"),
          href: links.llms,
        },
      ],
      links: [{ label: t("Homepage.nav.docs.dashboard"), href: links.signIn }],
    },
  ];

  const mobileLinks: NavLink[] = [
    ...modules,
    partners,
    interfaces,
    { label: t("Homepage.nav.docs.label"), href: links.docs },
  ];

  return (
    <NavShell
      copy={{
        skip: t("Homepage.nav.skip"),
        home: t("Homepage.nav.home"),
        primary: t("Homepage.nav.primary"),
        menu: t("Homepage.nav.menu"),
        openMenu: t("Homepage.nav.openMenu"),
        closeMenu: t("Homepage.nav.closeMenu"),
        signIn: t("Homepage.cta.signIn"),
      }}
      groups={groups}
      mobileLinks={mobileLinks}
      signInHref={links.signIn}
      signup={links.signup}
      signedIn={links.signedIn}
      brandBadge={brandBadge}
      currentGroup={page === "earn" ? NAV_GROUP_IDS.platform : undefined}
      glass={page === "earn"}
    />
  );
}
