import { cn } from "@sdp/ui/cn";
import shared from "@/components/homepage/homepage.module.css";
import { LoopGate } from "@/components/homepage/start/loop-gate";
import { getTranslations } from "@/i18n/server";
import page from "./earn-landing.module.css";
import { SectionTitle } from "./section-title";
import styles from "./why/why.module.css";
import { WhyScene } from "./why/why-scene";

/** Why Solana Earn: the coins a treasury holds, its own wallets, and the markets they reach. */
export async function WhySection() {
  const t = await getTranslations();

  return (
    <LoopGate id="why" data-ground="night" className={cn(page.night, styles.section)}>
      <div className={shared.wrap}>
        <SectionTitle>{t("EarnLanding.why.title")}</SectionTitle>
        <WhyScene />
      </div>
    </LoopGate>
  );
}
