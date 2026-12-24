import { cn } from "@sdp/ui/cn";
import type { CSSProperties } from "react";
import type { Provider } from "@/components/earn-landing/strategies";
import shared from "@/components/homepage/homepage.module.css";
import { LoopGate } from "@/components/homepage/start/loop-gate";
import { getTranslations } from "@/i18n/server";
import styles from "./hero.module.css";

type Mark = { src: string; width: number; height: number };

/** Who runs the page's strategies, each mark in the box that sets it level with the others. */
const PARTNERS: Readonly<Record<Provider, Mark>> = {
  Kamino: { src: "/earn-landing/logos/kamino.svg", width: 78, height: 18 },
  Jupiter: { src: "/earn-landing/logos/jupiter.svg", width: 85, height: 26 },
  Veda: { src: "/earn-landing/logos/veda.svg", width: 78, height: 24 },
  Hastra: { src: "/earn-landing/logos/hastra.png", width: 98, height: 24 },
};

const CUSTOMERS: Readonly<Record<string, Mark>> = {
  Mastercard: { src: "/earn-landing/logos/mastercard.svg", width: 118, height: 24 },
  "Western Union": { src: "/earn-landing/logos/western-union.svg", width: 122, height: 14 },
  Worldpay: { src: "/earn-landing/logos/worldpay.svg", width: 85, height: 19 },
};

function LogoList({
  logos,
  repeat = false,
}: {
  logos: Readonly<Record<string, Mark>>;
  repeat?: boolean;
}) {
  return (
    <ul className={styles.logoList} aria-hidden={repeat || undefined}>
      {Object.entries(logos).map(([name, { src, width, height }]) => (
        <li key={name}>
          <span
            role="img"
            aria-label={name}
            className={styles.logo}
            // SAFETY: CSSProperties has no entry for custom properties; --logo is the mask's image.
            style={{ "--logo": `url(${src})`, width, height } as CSSProperties}
          />
        </li>
      ))}
    </ul>
  );
}

/** The strip under the first screen: the partners as a line on the move, the customers still. */
export async function PartnerLogos() {
  const t = await getTranslations();

  return (
    <LoopGate className={styles.logos}>
      <div className={cn(shared.wrap, styles.logosInner)}>
        <div className={styles.logoGroup}>
          <p>{t("EarnLanding.hero.logos.partners")}</p>
          <div className={styles.marquee}>
            <LogoList logos={PARTNERS} />
            <LogoList logos={PARTNERS} repeat />
            <LogoList logos={PARTNERS} repeat />
          </div>
        </div>
        <div className={styles.logoGroup}>
          <p>{t("EarnLanding.hero.logos.customers")}</p>
          <LogoList logos={CUSTOMERS} />
        </div>
      </div>
    </LoopGate>
  );
}
