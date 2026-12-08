import { ArrowLeftRightIcon, LandmarkIcon, UsersRoundIcon } from "lucide-react";
import type { ReactNode } from "react";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { RecordStack } from "@/components/refresh-record";
import { ActionTile } from "@/components/ui/action-tile";
import { isModuleOpenToSignedInOrganization } from "@/flags/organization-preview";
import { getTranslations } from "@/i18n/server";
import { DASHBOARD_MARKETS_SUBNAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { earnTabHref } from "@/lib/earn-routes";
import { requestProjectHref } from "@/lib/sdp-api";

/**
 * One group of paths: an 18px heading over its tiles, two to a row as Payments sets its
 * actions. The heading names the section for assistive tech.
 */
function MarketsPathGroup({
  headingId,
  title,
  children,
}: {
  headingId: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-4">
      <h2 className="text-subheading font-medium text-primary" id={headingId}>
        {title}
      </h2>
      <div className="grid min-w-0 grid-cols-2 gap-2">{children}</div>
    </section>
  );
}

/**
 * The Markets entry chooser: each tile opens the Earn tab or the DvP page built for that path,
 * titled with that tab's own label. Markets runs when Earn or DvP does, so each section shows
 * only when the organization may use its sub-module here: the same check its
 * segment layout 404s on.
 */
export async function MarketsLanding() {
  const [t, earnEnabled, dvpEnabled, strategiesHref, customersHref, dvpHref] = await Promise.all([
    getTranslations(),
    isModuleOpenToSignedInOrganization("earn"),
    isModuleOpenToSignedInOrganization("dvp"),
    requestProjectHref(earnTabHref("strategies")),
    requestProjectHref(earnTabHref("customers")),
    requestProjectHref(DASHBOARD_MARKETS_SUBNAV_HREFS.dvp),
  ]);

  return (
    <DashboardWorkspaceOverviewPanel>
      <RecordStack>
        {earnEnabled ? (
          <MarketsPathGroup
            headingId="markets-earn-heading"
            title={t("DashboardMarkets.landing.earnHeading")}
          >
            <ActionTile
              href={strategiesHref}
              icon={LandmarkIcon}
              label={t("DashboardMarkets.earn.tabs.strategies")}
              description={t("DashboardMarkets.landing.treasuryTileDescription")}
            />
            <ActionTile
              href={customersHref}
              icon={UsersRoundIcon}
              label={t("DashboardMarkets.earn.tabs.customers")}
              description={t("DashboardMarkets.landing.programTileDescription")}
            />
          </MarketsPathGroup>
        ) : null}
        {dvpEnabled ? (
          <MarketsPathGroup
            headingId="markets-settlement-heading"
            title={t("DashboardMarkets.landing.settlementHeading")}
          >
            <ActionTile
              href={dvpHref}
              icon={ArrowLeftRightIcon}
              label={t("DashboardMarkets.dvp.navLabel")}
              description={t("DashboardMarkets.dvp.landingTileDescription")}
            />
          </MarketsPathGroup>
        ) : null}
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
