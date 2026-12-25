import { cn } from "@sdp/ui/cn";
import type { Metadata, ResolvingMetadata } from "next";
import { BuildersSection } from "@/components/homepage/builders-section";
import { HeroSection } from "@/components/homepage/hero-section";
import styles from "@/components/homepage/homepage.module.css";
import { InterfacesSection } from "@/components/homepage/interfaces-section";
import { IssuanceSection } from "@/components/homepage/issuance-section";
import { loadSite } from "@/components/homepage/load-site";
import { MarketsSection } from "@/components/homepage/markets-section";
import { NetworkSection } from "@/components/homepage/network-section";
import { publicPageMetadata } from "@/components/homepage/page-metadata";
import { PaymentsSection } from "@/components/homepage/payments-section";
import { SiteFrame } from "@/components/homepage/site-frame";
import { StackSection } from "@/components/homepage/stack-section";
import { StartSection } from "@/components/homepage/start-section";
import { getTranslations } from "@/i18n/server";

export async function generateMetadata(
  _props: { searchParams: Promise<Record<string, string | string[] | undefined>> },
  parent: ResolvingMetadata
): Promise<Metadata> {
  const t = await getTranslations();
  return publicPageMetadata(parent, { description: t("Homepage.metadata.description") });
}

export default async function Home() {
  const { links, brandBadge } = await loadSite();

  return (
    <SiteFrame page="home" links={links} brandBadge={brandBadge}>
      <HeroSection links={links} />
      <StackSection />
      <NetworkSection />
      <IssuanceSection />
      <PaymentsSection />
      <div className={cn(styles.panel, styles.panelRun)}>
        <MarketsSection />
      </div>
      <InterfacesSection links={links} />
      <BuildersSection />
      <StartSection links={links} />
    </SiteFrame>
  );
}
