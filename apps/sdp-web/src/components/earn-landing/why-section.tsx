import { cn } from "@sdp/ui/cn";
import shared from "@/components/homepage/homepage.module.css";
import { getRequestLocale, getTranslations } from "@/i18n/server";
import page from "./earn-landing.module.css";
import { SectionTitle } from "./section-title";
import { listCoins, listProviders } from "./strategies";
import styles from "./why/why.module.css";
import { WhyScene } from "./why/why-scene";

/** Why Solana Earn: the coins a treasury holds, its own wallets, and the markets they reach. */
export async function WhySection() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);

  return (
    <section id="why" data-ground="night" className={cn(page.night, styles.section)}>
      <div className={shared.wrap}>
        <SectionTitle>{t("EarnLanding.why.title")}</SectionTitle>
        <WhyScene coins={listCoins(locale)} providers={listProviders(locale)} />
      </div>
    </section>
  );
}
