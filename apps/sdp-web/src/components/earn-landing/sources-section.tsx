import { cn } from "@sdp/ui/cn";
import shared from "@/components/homepage/homepage.module.css";
import type { SignupLink } from "@/components/homepage/homepage-links";
import { getTranslations } from "@/i18n/server";
import page from "./earn-landing.module.css";
import { SectionTitle } from "./section-title";
import styles from "./sources/sources.module.css";
import { StrategyList } from "./sources/strategy-list";
import { YieldMix } from "./sources/yield-mix";

/** Where the yield comes from: an example balance split by a slider, and the strategies behind it. */
export async function SourcesSection({ sandbox }: { sandbox: SignupLink }) {
  const t = await getTranslations();

  return (
    <section id="sources" data-ground="night" className={cn(page.night, styles.section)}>
      <div className={shared.wrap}>
        <YieldMix title={<SectionTitle>{t("EarnLanding.sources.title")}</SectionTitle>}>
          <StrategyList sandbox={sandbox} />
        </YieldMix>
      </div>
    </section>
  );
}
