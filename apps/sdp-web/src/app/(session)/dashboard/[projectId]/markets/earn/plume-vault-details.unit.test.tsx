// @vitest-environment jsdom
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

function mount(value: Pick<EarnCoreStrategy, "provider" | "hostCluster" | "composition"> = strategy) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <PlumeVaultDetails strategy={value} />
    </I18nProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Plume vault details", () => {
  it("opens on click and explains composition, cumulative liquidity and actual route timing", async () => {
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Plume vault details" }));
    expect(await screen.findByText("Credit fund")).toBeTruthy();
    expect(screen.getByText("98.0%")).toBeTruthy();
    expect(screen.getByText("Liquid assets")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Liquidity" }));
    expect(screen.getByText("Within 1 business day")).toBeTruthy();
    expect(screen.getByText("Scheduled deadline")).toBeTruthy();
    expect(screen.getByText("$4,000,000")).toBeTruthy();
    expect(screen.getByText(/Amounts are cumulative, shared by all investors/)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Timing" }));
    expect(screen.getByText(/Minimum wait: 24 hours/)).toBeTruthy();
    expect(screen.getByText(/Standard cross-chain processing/)).toBeTruthy();
    expect(screen.getByText(/Eligibility is not a delivery deadline/)).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tab", { name: "Timing" })).toBeNull();
  });

  it("opens on hover and flags a stale snapshot without replacing its figures", async () => {
    mount({
      ...strategy,
      composition: { ...strategy.composition, asOf: new Date(now - 20 * 60_000).toISOString() },
    });
    await userEvent.setup().hover(screen.getByRole("button", { name: "Plume vault details" }));
    expect(await screen.findByText(/Last read 20 minutes ago/)).toBeTruthy();
    expect(screen.getByText("98.0%")).toBeTruthy();
  });

  it("is keyboard accessible and never presents missing data as zero liquidity", async () => {
    mount({ provider: "plume", hostCluster: "mainnet-beta" });
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("No holdings breakdown is available yet.")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "Liquidity" }));
    expect(screen.getByText("No liquidity schedule is available yet.")).toBeTruthy();
    expect(screen.queryByText("$0")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Timing" }));
    expect(screen.getByText("The current minimum waiting period is unavailable.")).toBeTruthy();
  });

  it("adds no Plume disclosure to other providers or devnet", () => {
    const view = mount({ ...strategy, provider: "kamino" });
    expect(screen.queryByRole("button")).toBeNull();
    view.unmount();
    mount({ ...strategy, hostCluster: "devnet" });
    expect(screen.queryByRole("button")).toBeNull();
  });
});
