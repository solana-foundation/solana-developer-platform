import shared from "@/components/homepage/homepage.module.css";
import { getTranslations } from "@/i18n/server";
import { ContactCard } from "./contact/contact-card";
import { takesContactRequests } from "./contact/contact-request";
import { EnvironmentCard } from "./integration/environment-card";
import styles from "./integration/integration.module.css";
import { SectionTitle } from "./section-title";

/** What stays the same from the sandbox to production, and the way to the team. */
export async function IntegrationSection() {
  const t = await getTranslations();

  return (
    <section id="integration" data-ground="paper" className={styles.section}>
      <div className={shared.wrap}>
        <EnvironmentCard
          title={<SectionTitle>{t("EarnLanding.integration.title")}</SectionTitle>}
        />
        {takesContactRequests() ? <ContactCard /> : null}
      </div>
    </section>
  );
}
