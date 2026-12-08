// @vitest-environment jsdom

import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { EarnStrategyDetails } from "./earn-strategy-details";
import { hasStrategyDetails, strategyDetailsSections } from "./strategy-details-sections";

type Strategy = EarnStrategy & Pick<EarnCoreStrategy, "composition">;
type Section = "Composition" | "Liquidity" | "Timing";

const now = Date.parse("2026-12-01T18:00:00Z");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function strategy(overrides: Partial<Strategy> & Pick<Strategy, "provider">): Strategy {
  return {
    ...earnStrategyParticipation(overrides.provider),
    id: "strategy",
    name: "Vault",
    providerReference: "vault",
    sourceKind: "defi",
    depositMints: ["usdc"],
    apyType: "variable",
    liquidityTerm: "instant",
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "mainnet-beta",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-11-18T12:00:00Z",
    updatedAt: "2026-11-18T12:00:00Z",
    ...overrides,
  };
}

/** A snapshot SDP fetched `ageMinutes` ago. */
function snapshot(
  ageMinutes: number,
  fields: Partial<EarnCachedVaultComposition> = {}
): EarnCachedVaultComposition {
  return {
    asOf: new Date(now - ageMinutes * 60_000).toISOString(),
    fetchedAt: new Date(now - ageMinutes * 60_000).toISOString(),
    allocations: [],
    unallocated: { pct: "0" },
    ...fields,
  };
}

/** An RWA fund reporting holdings, a cumulative schedule and a minimum wait. */
const plume = strategy({
  provider: "plume",
  sourceKind: "rwa",
  liquidityTerm: "delayed",
  composition: snapshot(1, {
    allocations: [
      { reserve: "credit", marketName: "Credit fund", actualPct: "78" },
      { reserve: "off-chain", marketName: "off-chain", actualPct: "20" },
    ],
    unallocated: { pct: "2" },
    liquiditySchedule: [
      { date: "2026-12-02", businessDays: 1, liquidityUsd: 1_000_000 },
      { date: "2026-12-15", businessDays: null, liquidityUsd: 4_000_000 },
    ],
    withdrawalMinimumHours: 24,
  }),
});

/** A DeFi lending vault reporting its pools and idle funds. */
const kamino = strategy({
  provider: "kamino",
  composition: snapshot(2, {
    allocations: [
      { reserve: "reserve-1", marketName: "SOL/BTC Market", actualPct: "23.94" },
      { reserve: "reserve-2", marketName: "Main Market", actualPct: "76.00" },
      // A configured reserve holding nothing says nothing about where the capital is.
      { reserve: "reserve-3", marketName: "Empty Market", actualPct: "0" },
    ],
    unallocated: { pct: "0.06" },
  }),
});

/** A vault with only its catalogue terms, like Jupiter Lend: nothing beyond its row. */
const termsOnly = strategy({ provider: "jupiter_lend" });

/** A vault whose only report is a liquidity schedule. */
const scheduleOnly = strategy({
  provider: "toString",
  composition: snapshot(1, {
    liquiditySchedule: [{ date: "2026-12-02", businessDays: 1, liquidityUsd: 2_000_000 }],
  }),
});

/** Renders the details and opens `section`: its tab, or the lone section without a tab bar. */
async function openDetails(value: Strategy, section: Section) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const user = userEvent.setup();
  const view = render(
    <EnglishTestI18n>
      <EarnStrategyDetails strategy={value} />
    </EnglishTestI18n>
  );
  if (screen.queryAllByRole("tab").length === 0) {
    return { view, panel: screen.getByRole("region", { name: section }) };
  }
  const tab = screen.getByRole("tab", { name: section });
  if (tab.getAttribute("aria-selected") !== "true") await user.click(tab);
  return { view, panel: screen.getByRole("tabpanel", { name: section }) };
}

function tabNames(): (string | null)[] {
  return screen.queryAllByRole("tab").map((tab) => tab.textContent);
}

/** Each composition row as its [name, weight] pair, in render order. */
function compositionRows(panel: HTMLElement): string[][] {
  return within(panel)
    .getAllByRole("term")
    .map((term) => [term.textContent ?? "", term.nextElementSibling?.textContent ?? ""]);
}

describe("strategy details: which vaults and sections show", () => {
  it("offers no details for a vault that reports nothing beyond its row", () => {
    const empty = strategy({
      provider: "toString",
      composition: snapshot(1, {
        allocations: [{ reserve: "pool", marketName: "Pool", actualPct: "0" }],
        liquiditySchedule: [],
      }),
    });
    for (const value of [termsOnly, { ...kamino, composition: undefined }, empty]) {
      expect(strategyDetailsSections(value)).toEqual([]);
      expect(hasStrategyDetails(value)).toBe(false);
    }
  });

  it("shows only the sections a vault has data for, with the term framing them", async () => {
    expect(strategyDetailsSections(plume)).toEqual(["composition", "liquidity", "timing"]);
    expect(strategyDetailsSections(kamino)).toEqual(["composition", "liquidity"]);
    expect(strategyDetailsSections({ ...plume, composition: undefined })).toEqual([
      "liquidity",
      "timing",
    ]);
    const { view } = await openDetails(kamino, "Composition");
    expect(tabNames()).toEqual(["Composition", "Liquidity"]);
    view.unmount();
    await openDetails(plume, "Composition");
    expect(tabNames()).toEqual(["Composition", "Liquidity", "Timing"]);
  });

  it("drops the tab bar for a lone section", async () => {
    expect(strategyDetailsSections(scheduleOnly)).toEqual(["liquidity"]);
    const { panel } = await openDetails(scheduleOnly, "Liquidity");
    expect(tabNames()).toEqual([]);
    expect(within(panel).getByText("$2,000,000")).toBeTruthy();
  });

  it("falls back to the term alone if rendered for a vault with nothing to show", async () => {
    const delayed = { ...termsOnly, liquidityTerm: "delayed" as const, redemptionDelayDays: 7 };
    const { panel } = await openDetails(delayed, "Liquidity");
    expect(tabNames()).toEqual([]);
    expect(compositionRows(panel)).toEqual([["Redemption", "T+7 days"]]);
    expect(within(panel).queryByText("Not published for this vault yet.")).toBeNull();
  });
});

describe("strategy details: one view for every vault", () => {
  it("lists an RWA fund's holdings, labels its off-chain line and its liquid share", async () => {
    const { panel } = await openDetails(plume, "Composition");
    expect(compositionRows(panel)).toEqual([
      ["Credit fund", "78.0%"],
      ["Off-chain assets", "20.0%"],
      ["Liquid assets", "2.0%"],
    ]);
    expect(within(panel).getByText("How the vault's reported assets are allocated.")).toBeTruthy();
    expect(within(panel).getByText(/Includes pending asset transfers/)).toBeTruthy();
    expect(within(panel).queryByText("Within 1 business day")).toBeNull();
  });

  it("shows a reported schedule's cumulative amounts and exact deadlines", async () => {
    const { panel } = await openDetails(plume, "Liquidity");
    expect(within(panel).getByText("Within 1 business day")).toBeTruthy();
    expect(within(panel).getByText("Scheduled deadline")).toBeTruthy();
    expect(within(panel).getByText("Dec 2, 2026")).toBeTruthy();
    expect(within(panel).getByText("Dec 15, 2026")).toBeTruthy();
    expect(within(panel).getByText("$4,000,000")).toBeTruthy();
    expect(within(panel).getByText(/Amounts are cumulative, shared by all investors/)).toBeTruthy();
    // The schedule is the specific form of the catalogue term, so the term never joins it.
    expect(within(panel).queryByText("Redemption")).toBeNull();
    expect(within(panel).queryByText("Delayed")).toBeNull();
  });

  it("describes only the provider's published routes on the timing tab", async () => {
    const { panel } = await openDetails(plume, "Timing");
    // The headings name the route SDP uses where the provider offers several.
    expect(
      within(panel)
        .getAllByRole("term")
        .map((term) => term.textContent)
    ).toEqual(["Deposit / mint", "Standard withdrawal / redeem"]);
    expect(within(panel).getByText(/Minimum wait: 24 hours/)).toBeTruthy();
    expect(within(panel).getByText(/Standard cross-chain processing/)).toBeTruthy();
    expect(within(panel).getByText(/Eligibility is not a delivery deadline/)).toBeTruthy();
    expect(within(panel).queryByText("Not published for this vault yet.")).toBeNull();
  });

  it("keeps a one-hour minimum wait singular", async () => {
    const composition = plume.composition && { ...plume.composition, withdrawalMinimumHours: 1 };
    const { panel } = await openDetails({ ...plume, composition }, "Timing");
    expect(within(panel).getByText(/Minimum wait: 1 hour before eligible/)).toBeTruthy();
  });

  it("says when a schedule publishes no tiers yet", async () => {
    const composition = plume.composition && { ...plume.composition, liquiditySchedule: [] };
    const { panel } = await openDetails({ ...plume, composition }, "Liquidity");
    expect(
      within(panel).getByText("No redemption tiers are published for this vault yet.")
    ).toBeTruthy();
  });

  it("lists a DeFi vault's pools heaviest first, its idle share last, zero rows dropped", async () => {
    const { panel } = await openDetails(kamino, "Composition");
    expect(compositionRows(panel)).toEqual([
      ["Main Market", "76.0%"],
      ["SOL/BTC Market", "23.9%"],
      ["Held in vault", "0.1%"],
    ]);
    expect(within(panel).getByText(/Borrowers pay interest and pledge assets/)).toBeTruthy();
    expect(
      within(panel).getByText("Funds held in the vault are not earning lending interest.")
    ).toBeTruthy();
    // The same footer as every vault with a snapshot, in the viewer's zone.
    expect(within(panel).getByText(/^Data read .+2026/)).toBeTruthy();
    expect(within(panel).getByText("Refreshes about every 5 minutes.")).toBeTruthy();
  });

  it("omits the unallocated row and its note when nothing is unallocated, and shortens addresses", async () => {
    const composition = snapshot(2, {
      allocations: [
        { reserve: "reserve-1", marketName: "SOL/BTC Market", actualPct: "60" },
        {
          reserve: "reserve-2",
          marketName: "Dwg1aeZFYtsyMEkoyJn2ak8oPqaXMWd1uui6FBkM1872",
          actualPct: "40",
        },
      ],
    });
    const { panel } = await openDetails({ ...kamino, composition }, "Composition");
    expect(compositionRows(panel)).toEqual([
      ["SOL/BTC Market", "60.0%"],
      ["Dwg1ae…1872", "40.0%"],
    ]);
    expect(within(panel).getByText("Dwg1ae…1872").getAttribute("title")).toBe(
      "Dwg1aeZFYtsyMEkoyJn2ak8oPqaXMWd1uui6FBkM1872"
    );
    // A whole name needs no tooltip.
    expect(within(panel).getByText("SOL/BTC Market").getAttribute("title")).toBeNull();
    expect(within(panel).queryByText(/not earning lending interest/)).toBeNull();
  });

  it("keeps each provider's wording and links on its own vaults", async () => {
    for (const section of ["Composition", "Liquidity"] as const) {
      const { view, panel } = await openDetails(kamino, section);
      expect(within(panel).queryByText(/Plume/)).toBeNull();
      expect(within(panel).queryByRole("link")).toBeNull();
      view.unmount();
    }
    const { panel } = await openDetails(plume, "Composition");
    expect(
      within(panel).getByRole("link", { name: "Plume liquidity and redemption guide" })
    ).toBeTruthy();
    expect(within(panel).queryByText("Held in vault")).toBeNull();
    expect(within(panel).queryByText(/Borrowers pay interest/)).toBeNull();
  });

  it("gives a provider without its own wording the neutral copy", async () => {
    const unknown = strategy({
      provider: "toString",
      composition: snapshot(1, {
        allocations: [{ reserve: "fund", marketName: "Treasury bills", actualPct: "95" }],
        unallocated: { pct: "5" },
      }),
    });
    const { panel } = await openDetails(unknown, "Composition");
    expect(compositionRows(panel)).toEqual([
      ["Treasury bills", "95.0%"],
      ["Liquid assets", "5.0%"],
    ]);
    expect(within(panel).getByText("How the vault's reported assets are allocated.")).toBeTruthy();
  });
});

describe("strategy details: snapshot freshness", () => {
  it("flags a stale snapshot without replacing its figures", async () => {
    // Freshness is judged on the fetch time, the marker that only moves when a
    // refresh succeeds, not the provider's older observation time.
    const composition = plume.composition && {
      ...plume.composition,
      fetchedAt: new Date(now - 20 * 60_000).toISOString(),
    };
    const { panel } = await openDetails({ ...plume, composition }, "Composition");
    expect(within(panel).getByText(/Last read 20 minutes ago/)).toBeTruthy();
    expect(within(panel).getByText("78.0%")).toBeTruthy();
    expect(within(panel).queryByText(/Refreshes about every/)).toBeNull();
  });

  it("carries the stale notice onto every tab as it opens", async () => {
    const composition = plume.composition && {
      ...plume.composition,
      fetchedAt: new Date(now - 20 * 60_000).toISOString(),
    };
    for (const section of ["Liquidity", "Timing"] as const) {
      const { view, panel } = await openDetails({ ...plume, composition }, section);
      expect(within(panel).getByRole("status").textContent).toMatch(/Last read 20 minutes ago/);
      view.unmount();
    }
  });

  it("judges freshness from the fetch time, not the provider's older observation time", async () => {
    const composition = kamino.composition && {
      ...kamino.composition,
      asOf: new Date(now - 60 * 60_000).toISOString(),
    };
    const { panel } = await openDetails({ ...kamino, composition }, "Composition");
    expect(await within(panel).findByText("Refreshes about every 5 minutes.")).toBeTruthy();
    expect(within(panel).queryByText(/Last read/)).toBeNull();
  });

  it("keeps the cadence copy across the staleness headroom window", async () => {
    // Past one refresh interval but inside the two-interval threshold the
    // snapshot is not delayed: the copy states the cadence, never an age.
    const composition = kamino.composition && {
      ...kamino.composition,
      fetchedAt: new Date(now - 8 * 60_000).toISOString(),
    };
    const { panel } = await openDetails({ ...kamino, composition }, "Composition");
    expect(await within(panel).findByText("Refreshes about every 5 minutes.")).toBeTruthy();
    expect(within(panel).queryByText(/Last read/)).toBeNull();
  });
});

describe("strategy details: gaps inside a shown section", () => {
  it("never presents a provider's missing snapshot as zero liquidity", async () => {
    const missing = { ...plume, composition: undefined };
    const liquidity = await openDetails(missing, "Liquidity");
    expect(tabNames()).toEqual(["Liquidity", "Timing"]);
    expect(compositionRows(liquidity.panel)).toEqual([["Redemption", "Delayed"]]);
    expect(within(liquidity.panel).queryByText("$0")).toBeNull();
    // The provider's guide still links; no read time is claimed.
    expect(within(liquidity.panel).getByRole("link")).toBeTruthy();
    expect(within(liquidity.panel).queryByText(/Data read/)).toBeNull();
    liquidity.view.unmount();

    const timing = await openDetails(missing, "Timing");
    expect(within(timing.panel).queryByText(/Minimum wait/)).toBeNull();
    // A missing wait is stated as a gap, above the provider's own route note.
    expect(within(timing.panel).getAllByText("Not published for this vault yet.")).toHaveLength(1);
    expect(within(timing.panel).getByText(/SDP uses standard withdrawals/)).toBeTruthy();
  });
});
