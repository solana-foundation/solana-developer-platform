import { cn } from "@sdp/ui/cn";
import { ContactLink } from "@/components/earn-landing/contact/contact-link";
import { takesContactRequests } from "@/components/earn-landing/contact/contact-request";
import page from "@/components/earn-landing/earn-landing.module.css";
import { earnSandboxLink } from "@/components/earn-landing/sandbox-link";
import { STRATEGIES, type Strategy } from "@/components/earn-landing/strategies";
import { externalLinkProps, type HomepageLinks } from "@/components/homepage/homepage-links";
import { getTranslations } from "@/i18n/server";
import styles from "./sources.module.css";

/** Three rows of three. Each names its provider under it, so a name does not repeat one. */
const LISTED: readonly Strategy[] = [
  { ...STRATEGIES.hastraPrime, name: "PRIME, home equity loans" },
  STRATEGIES.primeUsdc,
  STRATEGIES.primeOusd,
  STRATEGIES.commodityYield,
  STRATEGIES.steakhouseUsdg,
  STRATEGIES.sentoraPyusd,
  STRATEGIES.rockawayxUsdc,
  { ...STRATEGIES.jupiterUsdt, name: "Lend USDT" },
  { ...STRATEGIES.jupiterUsdc, name: "Lend USDC" },
];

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
        {LISTED.map(({ name, provider, kind }) => (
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
