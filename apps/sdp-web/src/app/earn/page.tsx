import { DEFAULT_SDP_WEB_URL } from "@sdp/types/site";
import type { Metadata, ResolvingMetadata } from "next";
import { notFound } from "next/navigation";
import { BenefitsSection } from "@/components/earn-landing/benefits-section";
import { ContactProvider } from "@/components/earn-landing/contact/contact-provider";
import { takesContactRequests } from "@/components/earn-landing/contact/contact-request";
import styles from "@/components/earn-landing/earn-landing.module.css";
import { HeroSection } from "@/components/earn-landing/hero-section";
import { IntegrationSection } from "@/components/earn-landing/integration-section";
import { earnSandboxLink } from "@/components/earn-landing/sandbox-link";
import { SourcesSection } from "@/components/earn-landing/sources-section";
import { StickyLink } from "@/components/earn-landing/sticky-link";
import { UseCasesSection } from "@/components/earn-landing/use-cases-section";
import { WhySection } from "@/components/earn-landing/why-section";
import { EARN_PAGE_PATH } from "@/components/homepage/homepage-links";
import { loadSite } from "@/components/homepage/load-site";
import { publicPageMetadata } from "@/components/homepage/page-metadata";
import { productionServesEarnPage, servesEarnPage } from "@/components/homepage/release-gate";
import { SiteFrame } from "@/components/homepage/site-frame";
import { Close } from "@/components/homepage/start/close";
import { getTranslations } from "@/i18n/server";

export async function generateMetadata(
  _props: { searchParams: Promise<Record<string, string | string[] | undefined>> },
  parent: ResolvingMetadata
): Promise<Metadata> {
  if (!servesEarnPage()) notFound();
  const t = await getTranslations();
  const metadata = await publicPageMetadata(parent, {
    title: t("EarnLanding.metadata.title"),
    description: t("EarnLanding.metadata.description"),
  });
  if (!productionServesEarnPage()) return metadata;
  // The hosted sandbox serves the page too, so search engines are told which of the two to list.
  return {
    ...metadata,
    alternates: { canonical: `${DEFAULT_SDP_WEB_URL}${EARN_PAGE_PATH}` },
  };
}

/** Solana Earn's landing page. A deployment that does not run Earn has no such page. */
export default async function EarnPage() {
  if (!servesEarnPage()) notFound();
  const [t, { links, brandBadge }] = await Promise.all([getTranslations(), loadSite()]);
  const sandbox = earnSandboxLink(links, t("EarnLanding.sandbox"));

  const sections = (
    <>
      <HeroSection sandbox={sandbox} />
      <WhySection />
      <UseCasesSection sandbox={sandbox} />
      <BenefitsSection />
      <SourcesSection sandbox={sandbox} />
      <IntegrationSection />
      <StickyLink link={sandbox} />
    </>
  );

  return (
    <SiteFrame page="earn" links={links} brandBadge={brandBadge} className={styles.page}>
      {takesContactRequests() ? <ContactProvider>{sections}</ContactProvider> : sections}
      <Close
        look="earn"
        title={{
          before: t("EarnLanding.close.title.before"),
          highlight: t("EarnLanding.close.title.highlight"),
          after: t("EarnLanding.close.title.after"),
        }}
        sub={t("EarnLanding.close.sub")}
        door={sandbox}
      />
    </SiteFrame>
  );
}
