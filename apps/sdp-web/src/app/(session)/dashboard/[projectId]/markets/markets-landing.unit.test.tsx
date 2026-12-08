import type { SdpModule } from "@sdp/types/release-channels";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { setPageRequest } from "@/test/request-project";

vi.mock("@/i18n/server", () => ({
  getTranslations: vi.fn(async () => (key: string) => key),
}));

const accessMocks = vi.hoisted(() => ({
  isModuleOpenToSignedInOrganization: vi.fn(async (_module: SdpModule) => true),
}));
vi.mock("@/flags/organization-preview", () => accessMocks);
vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: ComponentProps<"a">) => <a {...props}>{children}</a>,
}));

import { MarketsLanding } from "./markets-landing";

describe("MarketsLanding", () => {
  let markup = "";

  beforeAll(async () => {
    setPageRequest("/dashboard/prj_test_sandbox/markets");
    markup = renderToStaticMarkup(await MarketsLanding());
  });

  it("links each Earn path to its tab and settlement to DvP", () => {
    expect(markup).toContain('href="/dashboard/prj_test_sandbox/markets/earn"');
    expect(markup).toContain('href="/dashboard/prj_test_sandbox/markets/earn?tab=customers"');
    expect(markup).toContain('href="/dashboard/prj_test_sandbox/markets/dvp"');
  });

  it("groups earning and settlement paths under separate headings", () => {
    expect(markup).toContain('aria-labelledby="markets-earn-heading"');
    expect(markup).toContain('id="markets-earn-heading"');
    expect(markup).toContain("DashboardMarkets.landing.earnHeading");
    expect(markup).toContain('aria-labelledby="markets-settlement-heading"');
    expect(markup).toContain('id="markets-settlement-heading"');
    expect(markup).toContain("DashboardMarkets.landing.settlementHeading");
    expect(markup).not.toContain("DashboardMarkets.landing.eyebrow");
    expect(markup).not.toContain("DashboardMarkets.landing.description");
  });

  it("draws each path as an action tile with a one-line promise", () => {
    expect(markup).toContain("DashboardMarkets.landing.treasuryTileDescription");
    expect(markup).toContain("DashboardMarkets.landing.programTileDescription");
    expect(markup).toContain("DashboardMarkets.dvp.landingTileDescription");
    // ActionTile's 120px tinted tile, two to a row, never the old bordered card.
    expect(markup.match(/min-h-\[120px\]/g)).toHaveLength(3);
    expect(markup.match(/grid min-w-0 grid-cols-2 gap-2/g)).toHaveLength(2);
    expect(markup).not.toContain("rounded-2xl border");
  });

  it("titles each Earn tile with the label of the tab it opens", () => {
    expect(markup).toContain("DashboardMarkets.earn.tabs.strategies");
    expect(markup).toContain("DashboardMarkets.earn.tabs.customers");
  });

  it("leaves out DvP where the release channel runs Earn without it", async () => {
    // Stage: Earn is `beta`, DvP `experimental`, so the DvP card linked to a 404.
    accessMocks.isModuleOpenToSignedInOrganization.mockImplementation(
      async (module) => module !== "dvp"
    );
    const html = renderToStaticMarkup(await MarketsLanding());
    expect(html).toContain("markets-earn-heading");
    expect(html).not.toContain("markets-settlement-heading");
    expect(html).not.toContain('href="/dashboard/prj_test_sandbox/markets/dvp"');
  });

  it("leaves out the Earn paths where only DvP runs", async () => {
    accessMocks.isModuleOpenToSignedInOrganization.mockImplementation(
      async (module) => module !== "earn"
    );
    const html = renderToStaticMarkup(await MarketsLanding());
    expect(html).not.toContain("markets-earn-heading");
    expect(html).toContain("markets-settlement-heading");
  });
});
