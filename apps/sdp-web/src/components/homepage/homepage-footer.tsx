import { SDP_GITHUB_REPO_URL, SDP_TERMS_PATH } from "@sdp/types/site";
import { cn } from "@sdp/ui/cn";
import Image from "next/image";
import Link from "next/link";
import { getTranslations } from "@/i18n/server";
import shared from "./homepage.module.css";
import styles from "./homepage-footer.module.css";
import {
  EARN_PAGE_PATH,
  type HomepageLinks,
  homepageSectionHref,
  type SitePage,
} from "./homepage-links";
import { servesEarnPage } from "./release-gate";

/** Who provides the platform, named in the footer's last line. */
const FOOTER_ORGANIZATION = "Solana Foundation";

type FooterLink = { label: string; href: string };
type FooterColumn = { id: string; title: string; links: FooterLink[] };

/**
 * The public pages' footer. It shares the close's night: the homepage's glass mark runs on down
 * behind it, so the footer's content sits above the mark (see the module). The Earn page sets it
 * closer.
 */
export async function HomepageFooter({ page, links }: { page: SitePage; links: HomepageLinks }) {
  const t = await getTranslations();
  const columns: FooterColumn[] = [
    {
      id: "platform",
      title: t("Homepage.footer.columns.platform"),
      links: [
        { label: t("Homepage.footer.links.issuance"), href: homepageSectionHref(page, "issuance") },
        { label: t("Homepage.footer.links.payments"), href: homepageSectionHref(page, "payments") },
        servesEarnPage()
          ? { label: t("Homepage.footer.links.earn"), href: EARN_PAGE_PATH }
          : {
              label: t("Homepage.footer.links.markets"),
              href: homepageSectionHref(page, "markets"),
            },
      ],
    },
    {
      id: "developers",
      title: t("Homepage.footer.columns.developers"),
      links: [
        {
          label: t("Homepage.footer.links.interfaces"),
          href: homepageSectionHref(page, "interfaces"),
        },
        { label: t("Homepage.footer.links.docs"), href: links.docs },
        { label: t("Homepage.footer.links.openApi"), href: links.openapi },
        { label: t("Homepage.footer.links.github"), href: SDP_GITHUB_REPO_URL },
      ],
    },
    {
      id: "ecosystem",
      title: t("Homepage.footer.columns.ecosystem"),
      links: [
        { label: t("Homepage.footer.links.partners"), href: homepageSectionHref(page, "stack") },
        { label: t("Homepage.footer.links.builders"), href: homepageSectionHref(page, "builders") },
      ],
    },
  ];

  return (
    <footer
      id="footer"
      data-ground="night"
      className={cn(shared.night, styles.footer, page === "earn" && styles.close)}
    >
      <div className={cn(shared.wrap, styles.inner)}>
        <div className={styles.grid}>
          <div className={styles.lead}>
            <Link className={styles.brand} href="/" aria-label={t("Homepage.footer.home")}>
              <Image
                src="/homepage/v6/logo-sdp-wordmark-on-dark.svg"
                alt=""
                width={332}
                height={30}
              />
            </Link>
            <p className={styles.tagline}>{t("Homepage.footer.tagline")}</p>
          </div>
          {columns.map((column) => (
            <div key={column.id}>
              <h2 className={styles.columnTitle}>{column.title}</h2>
              <ul className={styles.list}>
                {column.links.map((link) => (
                  <li key={link.label}>
                    <a className={styles.link} href={link.href}>
                      {link.label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className={styles.bottom}>
          <p>{t("Homepage.footer.providedBy", { organization: FOOTER_ORGANIZATION })}</p>
          <Link className={styles.legalLink} href={SDP_TERMS_PATH}>
            {t("Homepage.footer.terms")}
          </Link>
        </div>
      </div>
    </footer>
  );
}
