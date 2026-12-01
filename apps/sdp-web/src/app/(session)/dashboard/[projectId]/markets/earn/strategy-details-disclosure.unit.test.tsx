// @vitest-environment jsdom

import type { EarnStrategy } from "@sdp/types/earn";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { EarnStrategyDetails } from "./earn-strategy-details";
import { StrategyDetailsRow } from "./strategy-details-disclosure";

afterEach(cleanup);

const strategy: EarnStrategy = {
  ...earnStrategyParticipation("veda"),
  id: "strategy",
  name: "Veda",
  provider: "veda",
  providerReference: "fund",
  sourceKind: "defi",
  depositMints: ["usdc"],
  apyType: "variable",
  liquidityTerm: "instant",
  status: "active",
  depositSlippage: null,
  withdrawalSlippage: null,
  hostCluster: "devnet",
  fundable: true,
  feeSponsored: false,
  createdAt: "2026-11-18T12:00:00Z",
  updatedAt: "2026-11-18T12:00:00Z",
};

function catalogue(names: string[], onDeposit = vi.fn()) {
  return (
    <EnglishTestI18n>
      <table>
        <tbody>
          {names.map((name) => (
            <StrategyDetailsRow
              key={name}
              name={name}
              detail="Provider"
              identityClassName=""
              details={<EarnStrategyDetails strategy={strategy} />}
              action={(close) => (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    onDeposit();
                  }}
                >
                  Deposit
                </button>
              )}
            >
              <td>6.5%</td>
              <td>
                <button type="button" onClick={onDeposit}>
                  Deposit
                </button>
              </td>
            </StrategyDetailsRow>
          ))}
        </tbody>
      </table>
    </EnglishTestI18n>
  );
}
function row(name: string) {
  return screen.getByRole("row", { name: `Show details for ${name}` });
}

describe("strategy details modal", () => {
  it("opens from a row, shows one tab at a time, and keeps the selected strategy through sorting", async () => {
    const user = userEvent.setup();
    const view = render(catalogue(["Plume", "Kamino", "Veda"]));
    await user.click(within(row("Plume")).getByText("6.5%"));
    const modal = screen.getByRole("dialog", { name: "Details for Plume" });
    expect(within(modal).getAllByRole("tab")).toHaveLength(3);
    expect(within(modal).getByRole("tabpanel", { name: "Composition" })).toBeTruthy();
    expect(within(modal).queryByText("Not published for this vault yet.")).toBeNull();
    await user.click(within(modal).getByRole("tab", { name: "Timing" }));
    expect(within(modal).getByRole("tabpanel", { name: "Timing" })).toBeTruthy();
    expect(within(modal).getAllByText("Not published for this vault yet.")).toHaveLength(2);
    expect(within(modal).queryByRole("tabpanel", { name: "Composition" })).toBeNull();
    view.rerender(catalogue(["Veda", "Kamino", "Plume"]));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(modal).getByRole("tabpanel", { name: "Timing" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps quick Deposit separate and closes the details modal before its Deposit action", async () => {
    const user = userEvent.setup();
    const onDeposit = vi.fn();
    render(catalogue(["Plume"], onDeposit));
    await user.click(screen.getByRole("button", { name: "Deposit" }));
    expect(onDeposit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(row("Plume"));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Deposit" }));
    expect(onDeposit).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens on keyboard activation and restores focus", async () => {
    const user = userEvent.setup();
    render(catalogue(["Kamino"]));
    const trigger = screen.getByRole("button", { name: "Show details for Kamino" });
    // No `title`: hovering the icon shows nothing; it opens only on press.
    expect(trigger.getAttribute("title")).toBeNull();
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Kamino" }))
    );
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
    await user.keyboard(" ");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Kamino" }))
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
