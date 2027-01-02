import shared from "@/components/homepage/homepage.module.css";
import { getTranslations } from "@/i18n/server";
import styles from "./benefits/benefits.module.css";
import { BenefitsGrid } from "./benefits/benefits-grid";
import {
  ExitFigure,
  MixFigure,
  PolicyFigure,
  ProductsFigure,
  WalletsFigure,
} from "./benefits/figures";
import page from "./earn-landing.module.css";
import { SectionTitle } from "./section-title";

const BENEFITS = [
  { id: "exit", Figure: ExitFigure },
  { id: "wallets", Figure: WalletsFigure },
  { id: "mix", Figure: MixFigure },
  { id: "products", Figure: ProductsFigure },
  { id: "policies", Figure: PolicyFigure },
] as const;

/** What stays in the reader's hands: the exit, the wallets, the mix, the product and the rules. */
export async function BenefitsSection() {
  const t = await getTranslations();

  return (
    <section id="benefits" data-ground="paper" className={styles.section}>
      <div className={shared.wrap}>
        <SectionTitle>{t("EarnLanding.benefits.title")}</SectionTitle>
        <BenefitsGrid>
          {BENEFITS.map(({ id, Figure }) => (
            <li key={id} className={styles.cell}>
              <h3 className={page.itemTitle}>{t(`EarnLanding.benefits.${id}.title`)}</h3>
              <p className={page.text}>{t(`EarnLanding.benefits.${id}.body`)}</p>
              <Figure />
            </li>
          ))}
        </BenefitsGrid>
      </div>
    </section>
  );
}
