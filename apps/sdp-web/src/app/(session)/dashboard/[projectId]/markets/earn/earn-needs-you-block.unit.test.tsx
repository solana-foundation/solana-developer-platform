// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { SANDBOX_PROJECT } from "@/test/projects";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnNeedsYouItem } from "./earn-needs-you";
import { EarnNeedsYouBlock } from "./earn-needs-you-block";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const NOW = Date.parse("2026-12-04T12:00:00Z");
const USDC_MINT = requiredWellKnownMint("USDC", "mainnet-beta");

function operation(id: string, overrides: Partial<Operation> = {}): Operation {
  return {
    id,
    kind: "earn.deposit",
    status: "failed",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy_steakhouse",
      source: { walletId: "wallet" },
      amount: { mint: USDC_MINT, value: "400" },
    },
    actionId: "action",
    version: 1,
    nextAction: null,
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: { code: "FEE_BALANCE", message: "The wallet was short of SOL for the fee." },
    createdAt: "2026-11-12T00:00:00Z",
    updatedAt: "2026-11-12T00:00:00Z",
    ...overrides,
  };
}

const failed = (id: string, since: string): EarnNeedsYouItem => ({
  operation: operation(id),
  reason: "deposit_failed",
  since,
});

function renderBlock(items: readonly EarnNeedsYouItem[]) {
  return render(
    <EnglishTestI18n>
      <EarnNeedsYouBlock
        items={items}
        positions={[
          {
            id: "position_kamino",
            label: "Kamino Vault USDC",
            provider: "kamino",
            providerReference: "vault_kamino",
          },
        ]}
        strategies={[
          {
            id: "strategy_steakhouse",
            name: "Steakhouse USDC",
            provider: "kamino",
            providerReference: "vault_steakhouse",
          },
        ]}
      />
    </EnglishTestI18n>
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("EarnNeedsYouBlock", () => {
  it("names each item, says why it waits and for how long, and opens where it is answered", () => {
    renderBlock([
      failed("failed", "2026-11-12T00:00:00Z"),
      {
        operation: operation("route", {
          kind: "earn.withdraw",
          status: "prepared",
          intent: { kind: "earn.withdraw", positionId: "position_kamino", amount: { kind: "all" } },
          nextAction: { type: "select_option" },
          error: null,
        }),
        reason: "choose_route",
        since: "2026-12-04T07:00:00Z",
      },
      {
        operation: operation("unlisted", {
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy_unlisted",
            source: { walletId: "wallet" },
            amount: { mint: USDC_MINT, value: "150" },
          },
        }),
        reason: "deposit_failed",
        since: "2026-12-04T11:48:00Z",
      },
    ]);

    // A screen reader hears the count with the heading.
    const block = screen
      .getByRole("heading", { name: "Needs action 3 waiting" })
      .closest("section");
    if (!block) throw new Error("Expected the Needs action block");
    const rows = within(block).getAllByRole("link");
    // A failed deposit opens its strategy's record; a route to choose opens its review, and a
    // deposit into a strategy no shelf lists, which has no record, its Activity row.
    const earn = `/dashboard/${SANDBOX_PROJECT.id}/markets/earn`;
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      `${earn}/strategy_steakhouse`,
      `${earn}?tab=movements&transaction=route`,
      `${earn}?tab=movements&transaction=unlisted`,
    ]);
    expect(rows[0]?.textContent).toBe(
      "Steakhouse USDCThe wallet was short of SOL for the fee.$400.0022d"
    );
    expect(rows[1]?.textContent).toBe(
      "Kamino Vault USDCThis withdrawal needs a route. Choose one to continue.All holdings5h"
    );
    // A strategy off the shelf still names the movement.
    expect(rows[2]?.textContent).toBe("DepositThe wallet was short of SOL for the fee.$150.0012m");
    expect(within(block).queryByRole("link", { name: /Show all/ })).toBeNull();
  });

  it("says a failure without the API's reason in its own words", () => {
    renderBlock([
      {
        operation: operation("failed", { error: null }),
        reason: "deposit_failed",
        since: "2026-12-04T11:59:30Z",
      },
    ]);
    expect(screen.getByRole("link").textContent).toBe(
      "Steakhouse USDCThis deposit failed. Send it again.$400.001m"
    );
  });

  it("lists five, the longest waiting first, and links to every movement beyond them", () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      failed(`failed-${index}`, `2026-11-0${index + 1}T00:00:00Z`)
    );
    renderBlock(items);
    const block = screen
      .getByRole("heading", { name: "Needs action 7 waiting" })
      .closest("section");
    if (!block) throw new Error("Expected the Needs action block");
    const links = within(block).getAllByRole("link");
    expect(links).toHaveLength(6);
    expect(links.at(-1)?.textContent).toBe("Show all activity");
    expect(links.at(-1)?.getAttribute("href")).toBe(
      `/dashboard/${SANDBOX_PROJECT.id}/markets/earn?tab=movements`
    );
  });

  it("draws nothing while nothing waits", () => {
    const { container } = renderBlock([]);
    expect(container.textContent).toBe("");
  });
});
