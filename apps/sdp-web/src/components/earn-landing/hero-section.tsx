import { cn } from "@sdp/ui/cn";
import shared from "@/components/homepage/homepage.module.css";
import { externalLinkProps, type HomepageLinks } from "@/components/homepage/homepage-links";
import { getRequestLocale, getTranslations } from "@/i18n/server";
import { ContactLink } from "./contact/contact-link";
import { takesContactRequests } from "./contact/contact-request";
import page from "./earn-landing.module.css";
import { ConsoleScreen } from "./hero/console-screen";
import styles from "./hero/hero.module.css";
import { PartnerLogos } from "./hero/partner-logos";
import { earnSandboxLink } from "./sandbox-link";
import { COINS } from "./strategies";

/** The first screen: what Solana Earn is, three facts, the ways in, and the product itself. */
export async function HeroSection({ links }: { links: HomepageLinks }) {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);
  const sandbox = earnSandboxLink(links, t("EarnLanding.sandbox"));

  return (
    <header id="earn" data-ground="paper" className={styles.hero}>
      <div className={styles.first}>
        <div className={cn(shared.wrap, styles.inner)}>
          <div className={styles.row}>
            <div className={styles.words}>
              <p className={styles.name}>{t("EarnLanding.hero.name")}</p>
              <h1 className={styles.title}>
                {t("EarnLanding.hero.title.lead")}
                <br />
                <span className={styles.pill}>{t("EarnLanding.hero.title.highlight")}</span>
              </h1>
              <div className={styles.side}>
                <p className={styles.lede}>{t("EarnLanding.hero.lede")}</p>
                <ul className={styles.facts}>
                  <li>
                    <span>{t("EarnLanding.hero.facts.stablecoins.label")}</span>
                    <b className={styles.coins}>{new Intl.ListFormat(locale).format(COINS)}</b>
                  </li>
                  <li>
                    <span>{t("EarnLanding.hero.facts.custody.label")}</span>
                    <b>{t("EarnLanding.hero.facts.custody.value")}</b>
                  </li>
                  <li>
                    <span>{t("EarnLanding.hero.facts.fees.label")}</span>
                    <b>{t("EarnLanding.hero.facts.fees.value")}</b>
                  </li>
                </ul>
                <div className={styles.cta} data-hero-cta>
                  <a
                    className={page.button}
                    href={sandbox.href}
                    {...externalLinkProps(sandbox.external)}
                  >
                    {sandbox.label}
                  </a>
                  {takesContactRequests() ? (
                    <ContactLink className={cn(page.button, styles.quiet)} openForm>
                      {t("EarnLanding.contact.open")}
                    </ContactLink>
                  ) : null}
                </div>
              </div>
            </div>
            <div className={styles.frame} aria-hidden="true">
              <div className={styles.screen}>
                <ConsoleScreen />
              </div>
            </div>
          </div>
        </div>
      </div>
      <PartnerLogos />
    </header>
  );
}
