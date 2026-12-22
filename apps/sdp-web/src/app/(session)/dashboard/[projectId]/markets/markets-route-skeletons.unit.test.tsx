/**
 * Loading skeletons for the Markets routes.
 *
 * A skeleton is only doing its job if it is inert: it stands in for content
 * that is not there yet, so it must render without any of the data, context or
 * router the real workspace needs, and must announce nothing to a screen reader
 * that a sighted user would not also see. These render each one bare, which is
 * exactly the condition Next puts them in.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CUSTOMER_TABLE_FRAME, CUSTOMER_WALLET_TOOLBAR } from "./earn/embedded-yield-layout";
import {
  HOLDINGS_MOVEMENTS_BODY,
  HOLDINGS_MOVEMENTS_SEARCH,
  HOLDINGS_MOVEMENTS_TOOLBAR,
  HOLDINGS_POSITIONS_BODY,
  HOLDINGS_STRATEGIES_BODY,
  HOLDINGS_STRATEGIES_SEARCH,
  HOLDINGS_STRATEGIES_TOOLBAR,
} from "./earn/holdings/holdings-layout";
import {
  DvpCreateSkeleton,
  DvpTradeDetailSkeleton,
  DvpTradesSkeleton,
  EarnIntegrationGuideSkeleton,
  EarnMovementsPageSkeleton,
  EarnStrategiesSkeleton,
  EmbeddedYieldPortfolioSkeleton,
  MarketsOverviewSkeleton,
} from "./markets-route-skeletons";

/**
 * The text a reader would actually hear, i.e. everything outside a tag.
 *
 * Deliberately a scanner rather than a `replace(/<[^>]*>/g, "")`: stripping
 * tags by regex is incomplete sanitization, and CodeQL rightly refuses it even
 * in a test. Nothing here sanitizes untrusted input, but the shape is the thing
 * that gets copied into somewhere that does.
 */
function textOutsideTags(markup: string): string {
  let text = "";
  let insideTag = false;

  for (const character of markup) {
    if (character === "<") {
      insideTag = true;
    } else if (character === ">") {
      insideTag = false;
    } else if (!insideTag) {
      text += character;
    }
  }

  return text.trim();
}

const SKELETONS = [
  ["MarketsOverview", () => <MarketsOverviewSkeleton earn dvp />],
  ["EarnStrategies", EarnStrategiesSkeleton],
  ["EarnMovements", EarnMovementsPageSkeleton],
  ["EmbeddedYieldPortfolio", EmbeddedYieldPortfolioSkeleton],
  ["EarnIntegrationGuide", EarnIntegrationGuideSkeleton],
  ["DvpTrades", DvpTradesSkeleton],
  ["DvpTradeDetail", DvpTradeDetailSkeleton],
  ["DvpCreate", DvpCreateSkeleton],
] as const;

describe("Markets route skeletons", () => {
  it.each(SKELETONS)("%s renders with no props, data or context", (_name, Skeleton) => {
    const html = renderToStaticMarkup(<Skeleton />);

    expect(html.length).toBeGreaterThan(0);
  });

  // A placeholder is decoration. Copy inside one gets read out and then
  // replaced a moment later, which is worse than silence.
  it.each(SKELETONS)("%s carries no readable text", (_name, Skeleton) => {
    expect(textOutsideTags(renderToStaticMarkup(<Skeleton />))).toBe("");
  });
});

/** How many times an attribute or tag opens in the markup. */
function occurrences(markup: string, needle: string): number {
  return markup.split(needle).length - 1;
}

// Each Earn tab loads into the footprint it ends with, so nothing under it moves when the reads
// land: Strategies the summary and both tables, Activity its toolbar and table.
describe("Earn tab skeletons", () => {
  it("draws Strategies as the summary, then the positions and strategy tables", () => {
    const html = renderToStaticMarkup(<EarnStrategiesSkeleton />);

    expect(html).toContain('data-loading-layout="earn-strategies"');
    expect(html).toContain('data-earn-loading="summary"');
    expect(occurrences(html, 'data-earn-loading="table"')).toBe(2);
    expect(html).toContain(HOLDINGS_POSITIONS_BODY);
    expect(html).toContain(HOLDINGS_STRATEGIES_BODY);
    // Five position columns and six strategy columns: no Earn tab lists custody wallets.
    expect(occurrences(html, "<th ")).toBe(11);
    // The strategies list holds its toolbar's place, so the table does not drop when it loads.
    // The markup escapes the toolbar class's `&` and `>`.
    expect(html).toContain(
      HOLDINGS_STRATEGIES_TOOLBAR.replaceAll("&", "&amp;").replaceAll(">", "&gt;")
    );
    expect(html).toContain(HOLDINGS_STRATEGIES_SEARCH);
    expect(html).not.toContain("max-w-[90rem]");
  });

  it("draws Activity as its toolbar over the table's six columns, the stamp its refresh", () => {
    const html = renderToStaticMarkup(<EarnMovementsPageSkeleton />);

    expect(html).toContain('data-loading-layout="earn-movements"');
    expect(html).toContain("data-loading-activity-scope");
    expect(html).toContain('data-earn-loading="movements"');
    expect(html).toContain(HOLDINGS_MOVEMENTS_BODY);
    // Filter and search hold their places, so the table does not drop when the list loads.
    expect(html).toContain(HOLDINGS_MOVEMENTS_TOOLBAR);
    expect(html).toContain(HOLDINGS_MOVEMENTS_SEARCH);
    expect(occurrences(html, "<th ")).toBe(6);
    expect(occurrences(html, "<tr ")).toBe(5);
    // The tab row's read stamp is the list's refresh, so no button holds a place here.
    expect(html).not.toContain("h-[var(--button-height-md)]");
  });
});

describe("Customers route skeleton", () => {
  const html = renderToStaticMarkup(<EmbeddedYieldPortfolioSkeleton />);

  it("draws the readings, period totals, strategy list and four-column wallet table", () => {
    expect(html).toContain('data-embedded-yield-loading="portfolio"');
    expect(html).toContain('data-earn-loading="customer-readings"');
    expect(html).toContain('data-earn-loading="customer-totals"');
    expect(html).toContain('data-earn-loading="customer-strategies"');
    expect(occurrences(html, 'data-earn-loading="table"')).toBe(1);
    expect(occurrences(html, "<th ")).toBe(4);
    // The live table's flush frame, so its rules start where the loaded rows' do.
    expect(html).toContain(CUSTOMER_TABLE_FRAME);
    expect(html).toContain(CUSTOMER_WALLET_TOOLBAR);
  });
});

// Each DvP skeleton mirrors the page it stands in for. These pin the parts
// that went stale before: a five-step wizard with a side rail stood in for a
// two-step create form, and two coarse blocks for the trade page.
describe("DvP route skeletons", () => {
  it("draws the trades list as the toolbar card and its six-column table", () => {
    const html = renderToStaticMarkup(<DvpTradesSkeleton />);

    expect(html).toContain('data-loading-layout="dvp-trades"');
    expect(occurrences(html, "<th ")).toBe(6);
    // The toolbar grid the page's TradesToolbar lays out: search, status, create.
    expect(html).toContain("md:grid-cols-[minmax(280px,1fr)_190px_auto]");
    expect(html).not.toContain("max-w-[63rem]");
  });

  it("draws the trade page as two delivery cards, then settle and cancel", () => {
    const html = renderToStaticMarkup(<DvpTradeDetailSkeleton />);

    expect(occurrences(html, "data-loading-leg-card")).toBe(2);
    expect(html).toContain('data-loading-close-action="settle"');
    expect(html).toContain('data-loading-close-action="cancel"');
    // The page's column and its side-by-side delivery cards from md up.
    expect(html).toContain("max-w-[63rem]");
    expect(html).toContain("mt-4 grid gap-4 md:grid-cols-2");
  });

  it("draws the create flow as a two-step wizard with both sides and no rail", () => {
    const html = renderToStaticMarkup(<DvpCreateSkeleton />);

    expect(occurrences(html, "data-loading-step")).toBe(2);
    expect(occurrences(html, "data-loading-create-leg")).toBe(2);
    expect(html).not.toContain("440px");
    // WizardFrame's default width, on the stepper, the stage and the footer alike.
    expect(occurrences(html, "max-w-flow")).toBe(3);
    expect(html).not.toContain("max-w-6xl");
  });

  it.each([
    [{ earn: true, dvp: true }, 1, 4],
    [{ earn: true, dvp: false }, 1, 3],
    [{ earn: false, dvp: true }, 0, 2],
  ])(
    "draws the overview's hero and a tile per tile a writer gets for %o",
    (modules, heroes, tiles) => {
      const html = renderToStaticMarkup(<MarketsOverviewSkeleton {...modules} />);
      expect(occurrences(html, 'data-markets-loading="hero"')).toBe(heroes);
      // The ActionTile's 120px height and its control corners.
      expect(html.match(/h-30 w-full rounded-control/g)).toHaveLength(tiles);
    }
  );

  it("holds three strategy rows in the hero, whatever the page lists", () => {
    const html = renderToStaticMarkup(<MarketsOverviewSkeleton dvp earn />);
    expect(occurrences(html, 'data-markets-loading="strategy"')).toBe(3);
  });
});
