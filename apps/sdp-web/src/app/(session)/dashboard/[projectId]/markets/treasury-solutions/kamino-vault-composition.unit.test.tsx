// @vitest-environment jsdom
import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { StrategyAllocations } from "./kamino-vault-composition";

const now = Date.parse("2026-11-30T18:00:00.000Z");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A snapshot reported `ageMinutes` ago, observed at the same instant. */
function composition(ageMinutes: number): EarnCachedVaultComposition {
  return {
    asOf: new Date(now - ageMinutes * 60_000).toISOString(),
    fetchedAt: new Date(now - ageMinutes * 60_000).toISOString(),
    allocations: [
      { reserve: "a", marketName: "Main market", actualPct: "90" },
      { reserve: "b", marketName: "Other market", actualPct: "7" },
    ],
    unallocated: { pct: "3" },
  };
}

async function openComposition(ageMinutes: number, interaction: "hover" | "keyboard" = "hover") {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <StrategyAllocations strategy={{ composition: composition(ageMinutes) }} />
    </I18nProvider>
  );
  const button = screen.getByRole("button", { name: "How this vault earns" });
  expect(button.textContent).toBe("");
  expect(screen.queryByText(/deployed/)).toBeNull();
  const user = userEvent.setup();
  if (interaction === "keyboard") await user.tab();
  else await user.hover(button);
  await screen.findByText("Main market");
}

describe("vault composition disclosure", () => {
  it("explains actual reserve allocations and idle funds with the five-minute asterisk", async () => {
    await openComposition(2);
    expect(screen.getByText("90.0%")).toBeTruthy();
    expect(screen.getByText("7.0%")).toBeTruthy();
    expect(screen.getByText("3.0%")).toBeTruthy();
    expect(screen.getByText("Held in vault")).toBeTruthy();
    expect(screen.getByText("Percentages show how the vault's funds are split.")).toBeTruthy();
    expect(screen.getByText(/Borrowers pay interest and pledge assets/)).toBeTruthy();
    expect(
      screen.getByText(/Funds held in the vault are not earning lending interest/)
    ).toBeTruthy();
    expect(screen.getByText(/Vault composition refreshes every 5 minutes/)).toBeTruthy();
  });
  it("shows the actual age of a stale snapshot instead of claiming a five-minute ceiling", async () => {
    await openComposition(17, "keyboard");
    expect(
      await screen.findByText(/last reported 17 minutes ago. Refresh is delayed/)
    ).toBeTruthy();
    expect(screen.queryByText(/refreshes every 5 minutes/)).toBeNull();
  });
  it("judges freshness from the fetch time, not the provider's older observation time", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    render(
      <I18nProvider locale="en" messages={getMessages("en")}>
        <StrategyAllocations
          strategy={{
            composition: {
              ...composition(2),
              // The provider observed an hour ago; SDP refetched the snapshot
              // two minutes ago, so the copy must not brand it stale.
              asOf: new Date(now - 60 * 60_000).toISOString(),
            },
          }}
        />
      </I18nProvider>
    );
    const user = userEvent.setup();
    await user.hover(screen.getByRole("button", { name: "How this vault earns" }));
    expect(await screen.findByText(/refreshes every 5 minutes/)).toBeTruthy();
    expect(screen.queryByText(/last reported/)).toBeNull();
  });
  it("keeps the cadence copy across the staleness headroom window", async () => {
    // Between one refresh interval and the two-interval staleness threshold
    // the snapshot is neither current-within-a-run nor delayed: the copy must
    // state the cadence, never an age ceiling the headroom already exceeds.
    await openComposition(8);
    expect(screen.getByText(/Vault composition refreshes every 5 minutes/)).toBeTruthy();
    expect(screen.queryByText(/last reported/)).toBeNull();
  });
});
