import { cn } from "@sdp/ui/cn";
import { ContactLink } from "@/components/earn-landing/contact/contact-link";
import { takesContactRequests } from "@/components/earn-landing/contact/contact-request";
import page from "@/components/earn-landing/earn-landing.module.css";
import { earnSandboxLink } from "@/components/earn-landing/sandbox-link";
import { externalLinkProps, type HomepageLinks } from "@/components/homepage/homepage-links";
import { getTranslations } from "@/i18n/server";
import styles from "./sources.module.css";

const STRATEGIES = [
  { name: "Treasury Money Market Digital Fund", provider: "WisdomTree", kind: "tokenizedAssets" },
  { name: "Total Bond Vault (nBND)", provider: "Plume", kind: "tokenizedAssets" },
  { name: "PRIME, home equity loans", provider: "Hastra", kind: "tokenizedAssets" },
  { name: "Institutional Commodity Yield", provider: "Kamino", kind: "lending" },
  { name: "Steakhouse USDG High Yield", provider: "Kamino", kind: "lending" },
  { name: "Sentora PYUSD lending", provider: "Kamino", kind: "lending" },
  { name: "RockawayX RWA USDC", provider: "Kamino", kind: "lending" },
  { name: "Lend USDT", provider: "Jupiter", kind: "lending" },
  { name: "Liquid PRIME OUSD", provider: "Veda", kind: "lending" },
] as const;

/** The strategies behind the mix; the side the slider leaves empty dims. */
export async function StrategyList({ links }: { links: HomepageLinks }) {
  const t = await getTranslations();
  const sandbox = earnSandboxLink(links, t("EarnLanding.sandbox"));

  return (
    <div className={styles.available}>
      <div className={styles.intro}>
        <h3 className={page.itemTitle}>{t("EarnLanding.sources.available.title")}</h3>
        <p className={page.text}>{t("EarnLanding.sources.available.body")}</p>
        <a
          className={cn(page.button, styles.sandbox)}
          href={sandbox.href}
          {...externalLinkProps(sandbox.external)}
        >
          {sandbox.label}
        </a>
      </div>
      <ul>
        {STRATEGIES.map(({ name, provider, kind }) => (
          <li key={name} data-kind={kind}>
            <b>{name}</b>
            <span>
              {provider}
              <i>{` · ${t(`EarnLanding.kinds.${kind}`)}`}</i>
            </span>
          </li>
        ))}
      </ul>
      {takesContactRequests() ? (
        <p className={cn(page.text, styles.issuing)}>
          {t("EarnLanding.sources.issuing")}{" "}
          <ContactLink>{t("EarnLanding.sources.getInTouch")}</ContactLink>
        </p>
      ) : null}
    </div>
  );
}
