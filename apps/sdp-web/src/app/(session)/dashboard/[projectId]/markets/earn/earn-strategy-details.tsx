"use client";

import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { Tab, TabList, TabPanel, Tabs } from "@solana/design-system/tabs";
import { hasKaminoAllocationContent } from "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/kamino-allocations-format";
import { KaminoVaultComposition } from "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/kamino-vault-composition";
import { useTranslations } from "@/i18n/provider";
import { earnStrategyLiquidityLabel } from "./earn-format";
import { PlumeVaultDetails } from "./plume-vault-details";

/**
 * Every strategy a details disclosure can describe: discovery rows carry
 * composition (only discovery populates it), Treasury's rows keep it optional
 * beside the catalogue fields they join.
 */
type Strategy = EarnStrategy & Pick<EarnCoreStrategy, "composition">;

type DetailsSection = "composition" | "liquidity" | "timing";

const SECTIONS = ["composition", "liquidity", "timing"] as const;

/**
 * One tab panel's content. A Plume mainnet row reports its own per-provider
 * details on every tab; every other strategy renders the shared catalogue
 * copy, with the Kamino composition snapshot where it has content.
 */
function EarnStrategySection({
  section,
  strategy,
}: {
  section: DetailsSection;
  strategy: Strategy;
}) {
  const t = useTranslations();
  const isMainnet = strategy.hostCluster === "mainnet-beta";
  if (strategy.provider === "plume" && isMainnet) {
    return <PlumeVaultDetails strategy={strategy} section={section} />;
  }
  switch (section) {
    case "composition": {
      const composition =
        strategy.provider === "kamino" && isMainnet ? strategy.composition : undefined;
      return composition && hasKaminoAllocationContent(composition) ? (
        <KaminoVaultComposition allocations={composition} />
      ) : (
        <p>{t("DashboardMarkets.strategyDetails.compositionUnavailable")}</p>
      );
    }
    case "liquidity":
      return (
        <>
          <p className="font-medium text-primary">
            {earnStrategyLiquidityLabel(strategy, t) ??
              t("DashboardMarkets.strategyDetails.liquidityUnavailable")}
          </p>
          <p className="mt-3 text-tertiary">
            {t("DashboardMarkets.strategyDetails.liquidityNote")}
          </p>
        </>
      );
    case "timing":
      return <p>{t("DashboardMarkets.strategyDetails.timingUnavailable")}</p>;
    default: {
      const unhandledSection: never = section;
      throw new Error(`Unknown strategy details section: ${JSON.stringify(unhandledSection)}`);
    }
  }
}

/** Shared details for every provider; additional data augments the same disclosure. */
export function EarnStrategyDetails({ strategy }: { strategy: Strategy }) {
  const t = useTranslations();
  return (
    <Tabs defaultValue="composition" className="flex min-h-0 flex-1 flex-col">
      <TabList className="mx-6 mb-5 flex shrink-0 gap-1 rounded-control bg-surface-tile p-1">
        {SECTIONS.map((section) => (
          <Tab key={section} value={section} className="flex-1">
            {t(`DashboardMarkets.strategyDetails.${section}`)}
          </Tab>
        ))}
      </TabList>
      {SECTIONS.map((section) => (
        <TabPanel
          key={section}
          value={section}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6 text-meta leading-5 text-secondary outline-none"
        >
          <EarnStrategySection section={section} strategy={strategy} />
        </TabPanel>
      ))}
    </Tabs>
  );
}
