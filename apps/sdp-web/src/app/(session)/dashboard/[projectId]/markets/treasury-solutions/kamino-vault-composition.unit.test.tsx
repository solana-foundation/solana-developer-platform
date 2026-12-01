// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { KaminoVaultComposition } from "./kamino-vault-composition";

const now = Date.parse("2026-11-30T18:00:00.000Z");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function openComposition(ageMinutes: number) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <KaminoVaultComposition
        allocations={{
          asOf: new Date(now - ageMinutes * 60_000).toISOString(),
          fetchedAt: new Date(now - ageMinutes * 60_000).toISOString(),
          allocations: [
            { reserve: "a", marketName: "Main market", actualPct: "90" },
            { reserve: "b", marketName: "Other market", actualPct: "7" },
          ],
          unallocated: { pct: "3" },
        }}
      />
    </I18nProvider>
  );
}

describe("vault composition disclosure", () => {
  it("explains actual reserve allocations and idle funds with the refresh cadence", async () => {
    openComposition(2);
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
  it("shows the actual age of a stale snapshot instead of claiming a refresh cadence", async () => {
    openComposition(17);
    expect(
      await screen.findByText(/last reported 17 minutes ago. Refresh is delayed/)
    ).toBeTruthy();
    expect(screen.queryByText(/refreshes every 5 minutes/)).toBeNull();
  });
});
