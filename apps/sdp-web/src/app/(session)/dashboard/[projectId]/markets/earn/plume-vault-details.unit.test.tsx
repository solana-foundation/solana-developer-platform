// @vitest-environment jsdom
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { PlumeVaultDetails } from "./plume-vault-details";

const now = Date.parse("2026-12-01T18:00:00Z");
const strategy = {
  provider: "plume",
  hostCluster: "mainnet-beta",
  composition: {
    asOf: new Date(now - 60_000).toISOString(),
    fetchedAt: new Date(now).toISOString(),
    allocations: [{ reserve: "credit", marketName: "Credit fund", actualPct: "98" }],
    unallocated: { pct: "2" },
    liquiditySchedule: [
      { date: "2026-12-02", businessDays: 1, liquidityUsd: 1_000_000 },
      { date: "2026-12-15", businessDays: null, liquidityUsd: 4_000_000 },
    ],
    withdrawalMinimumHours: 24,
  },
} satisfies Pick<EarnCoreStrategy, "provider" | "hostCluster" | "composition">;

function mount(
  value: Pick<EarnCoreStrategy, "provider" | "hostCluster" | "composition"> = strategy,
  section: "composition" | "liquidity" | "timing" = "composition"
) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <PlumeVaultDetails strategy={value} section={section} />
    </I18nProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Plume vault details", () => {
  it("shows holdings on the composition tab", async () => {
    mount();
    expect(await screen.findByText("Credit fund")).toBeTruthy();
    expect(screen.getByText("98.0%")).toBeTruthy();
    expect(screen.getByText("Liquid assets")).toBeTruthy();
    expect(screen.queryByText("Within 1 business day")).toBeNull();
  });

  it("shows cumulative amounts and exact deadlines on the liquidity tab", () => {
    mount(strategy, "liquidity");
    expect(screen.getByText("Within 1 business day")).toBeTruthy();
    expect(screen.getByText("Scheduled deadline")).toBeTruthy();
    expect(screen.getByText("$4,000,000")).toBeTruthy();
    expect(screen.getByText(/Amounts are cumulative, shared by all investors/)).toBeTruthy();
  });

  it("describes only SDP's standard routes on the timing tab", () => {
    mount(strategy, "timing");
    expect(screen.getByText(/Minimum wait: 24 hours/)).toBeTruthy();
    expect(screen.getByText(/Standard cross-chain processing/)).toBeTruthy();
    expect(screen.getByText(/Eligibility is not a delivery deadline/)).toBeTruthy();
    expect(screen.getByText(/SDP uses standard withdrawals/)).toBeTruthy();
    expect(screen.queryByText("Instant withdrawal / redeem")).toBeNull();
  });

  it("flags a stale snapshot without replacing its figures", async () => {
    mount({
      ...strategy,
      composition: { ...strategy.composition, asOf: new Date(now - 20 * 60_000).toISOString() },
    });
    expect(await screen.findByText(/Last read 20 minutes ago/)).toBeTruthy();
    expect(screen.getByText("98.0%")).toBeTruthy();
  });

  it("never presents missing data as zero liquidity", async () => {
    const missing = { provider: "plume", hostCluster: "mainnet-beta" } as const;
    const view = mount(missing);
    expect(await screen.findByText("No holdings breakdown is available yet.")).toBeTruthy();
    view.unmount();
    const liquidity = mount(missing, "liquidity");
    expect(screen.getByText("No liquidity schedule is available yet.")).toBeTruthy();
    expect(screen.queryByText("$0")).toBeNull();
    liquidity.unmount();
    mount(missing, "timing");
    expect(screen.getByText("The current minimum waiting period is unavailable.")).toBeTruthy();
  });

  it("adds no Plume disclosure to other providers or devnet", () => {
    const view = mount({ ...strategy, provider: "kamino" });
    expect(view.container.innerHTML).toBe("");
    view.unmount();
    const devnet = mount({ ...strategy, hostCluster: "devnet" });
    expect(devnet.container.innerHTML).toBe("");
  });
});
