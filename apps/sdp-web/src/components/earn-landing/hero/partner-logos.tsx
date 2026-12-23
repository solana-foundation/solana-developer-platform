import { cn } from "@sdp/ui/cn";
import type { CSSProperties } from "react";
import shared from "@/components/homepage/homepage.module.css";
import { LoopGate } from "@/components/homepage/start/loop-gate";
import { getTranslations } from "@/i18n/server";
import styles from "./hero.module.css";

type Logo = { name: string; src: string; width: number; height: number };

/** Who runs the strategies, each mark in the box that sets it level with the others. */
const PARTNERS: readonly Logo[] = [
  { name: "WisdomTree", src: "/earn-landing/logos/wisdomtree.svg", width: 95, height: 36 },
  { name: "Kamino", src: "/earn-landing/logos/kamino.svg", width: 78, height: 18 },
  { name: "Jupiter", src: "/earn-landing/logos/jupiter.svg", width: 85, height: 26 },
  { name: "Veda", src: "/earn-landing/logos/veda.svg", width: 78, height: 24 },
  { name: "Plume", src: "/earn-landing/logos/plume.svg", width: 98, height: 22 },
  { name: "Hastra", src: "/earn-landing/logos/hastra.png", width: 98, height: 24 },
];

const CUSTOMERS: readonly Logo[] = [
  { name: "Mastercard", src: "/earn-landing/logos/mastercard.svg", width: 118, height: 24 },
  { name: "Western Union", src: "/earn-landing/logos/western-union.svg", width: 122, height: 14 },
  { name: "Worldpay", src: "/earn-landing/logos/worldpay.svg", width: 85, height: 19 },
];

function LogoList({ logos, repeat = false }: { logos: readonly Logo[]; repeat?: boolean }) {
  return (
    <ul className={styles.logoList} aria-hidden={repeat || undefined}>
      {logos.map(({ name, src, width, height }) => (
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
