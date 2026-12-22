// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { SANDBOX_PROJECT } from "@/test/projects";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnFundingWallet } from "./earn-funding-wallets";
import type { EarnNeedsYouItem } from "./earn-needs-you";
import { EarnNeedsYouBlock } from "./earn-needs-you-block";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const NOW = Date.parse("2026-12-04T12:00:00Z");
const USDC_MINT = requiredWellKnownMint("USDC", "mainnet-beta");
const EARN = `/dashboard/${SANDBOX_PROJECT.id}/markets/earn`;

function operation(id: string, overrides: Partial<Operation> = {}): Operation {
  return {
    id,
    kind: "earn.deposit",
    status: "failed",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy_steakhouse",
      source: { walletId: "wallet_treasury" },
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

/** A custody withdrawal of 200 USDC whose provider request ended unpaid. */
function unpaid(id: string, sharesRecoverableAfter: string): EarnNeedsYouItem {
  return {
    operation: operation(id, {
      kind: "earn.withdraw",
      status: "settling",
      intent: {
        kind: "earn.withdraw",
        positionId: "position_steakhouse",
        amount: { kind: "token", mint: USDC_MINT, value: "200" },
      },
      nextAction: { type: "wait", reason: "Waiting for the provider" },
      resourceRef: { kind: "earn.withdrawal_request", id: `request-${id}` },
      result: {
        positionId: "position_steakhouse",
        strategyId: "strategy_steakhouse",
        source: { walletId: "wallet_ramp" },
        signature: "signature",
        settledAmount: null,
        withdrawalRequest: {
          status: "expired_cancelable",
          paymentCanStartAt: "2026-09-05T10:12:00Z",
          sharesRecoverableAfter,
        },
        settlementOutcome: null,
      },
      error: null,
    }),
    reason: "withdrawal_not_paid",
    since: sharesRecoverableAfter,
  };
}

const route: EarnNeedsYouItem = {
  operation: operation("route", {
    kind: "earn.withdraw",
    status: "prepared",
    intent: { kind: "earn.withdraw", positionId: "position_kamino", amount: { kind: "all" } },
    nextAction: { type: "select_option" },
    error: null,
  }),
  reason: "choose_route",
  since: "2026-12-04T07:00:00Z",
};

function wallet(id: string, label: string | null): EarnFundingWallet {
  return {
    id,
    walletId: id,
    publicKey: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    label,
    purpose: null,
    status: "active",
    isRuntimeExecutionAllowed: true,
  };
}

const WALLETS = [wallet("wallet_treasury", "Treasury"), wallet("wallet_ramp", "On ramp demo")];

function renderBlock(
  items: readonly EarnNeedsYouItem[],
  props: Partial<ComponentProps<typeof EarnNeedsYouBlock>> = {}
) {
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
            custodyWalletId: "wallet_treasury",
          },
          {
            id: "position_steakhouse",
            label: "Steakhouse position",
            provider: "kamino",
            providerReference: "vault_steakhouse",
            custodyWalletId: "wallet_ramp",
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
        variant="actions"
        wallets={WALLETS}
        walletsFailed={false}
        {...props}
      />
    </EnglishTestI18n>
  );
}

function block(heading: string): HTMLElement {
  const section = screen.getByRole("heading", { name: heading }).closest("section");
  if (!section) throw new Error(`Expected the ${heading} block`);
  return section;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
});

describe("EarnNeedsYouBlock", () => {
  it("counts the actions, names each by its strategy and kind, and opens where it is answered", () => {
    renderBlock([
      unpaid("unpaid", "2026-09-12T10:12:00Z"),
      failed("failed", "2026-11-12T00:00:00Z"),
      route,
      {
        operation: operation("expired", {
          error: { code: "TRANSACTION_EXPIRED", message: "The signed transaction expired" },
        }),
        reason: "deposit_expired",
        since: "2026-12-04T10:30:00Z",
      },
      {
        operation: operation("unlisted", {
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy_unlisted",
            source: { walletId: "wallet_treasury" },
            amount: { mint: USDC_MINT, value: "150" },
          },
        }),
        reason: "deposit_failed",
        since: "2026-12-04T11:48:00Z",
      },
    ]);

    const rows = within(block("5 actions required")).getAllByRole("link");
    // An unpaid request, a failed deposit and an expired one open their strategy's record; a
    // route to choose opens its review, and a deposit into a strategy no shelf lists, which has
    // no record, its Activity row.
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      `${EARN}/strategy_steakhouse`,
      `${EARN}/strategy_steakhouse`,
      `${EARN}?tab=movements&transaction=route&scope=organization`,
      `${EARN}/strategy_steakhouse`,
      `${EARN}?tab=movements&transaction=unlisted&scope=organization`,
    ]);
    const [unpaidRow, failedRow, routeRow, expiredRow, unlistedRow] = rows.map((row) =>
      within(row)
    );
    // The kind shows beside the name, or under the amount in a narrow container: one of the two
    // is drawn at a time.
    expect(unpaidRow?.getAllByText("Withdrawal not paid")).toHaveLength(2);
    expect(unpaidRow?.getByText("Steakhouse USDC")).toBeTruthy();
    expect(unpaidRow?.getByText("200.00 USDC")).toBeTruthy();
    expect(
      unpaidRow?.getByText("On ramp demo was not paid by Sep 12, 2026. Get the shares back.")
    ).toBeTruthy();
    expect(unpaidRow?.getByText("83d").getAttribute("dateTime")).toBe("2026-09-12T10:12:00Z");

    expect(failedRow?.getAllByText("Deposit failed")).toHaveLength(2);
    expect(failedRow?.getByText("The wallet was short of SOL for the fee.")).toBeTruthy();
    expect(failedRow?.getByText("400.00 USDC")).toBeTruthy();
    expect(failedRow?.getByText("22d")).toBeTruthy();

    // A position no shelf strategy matches is named by its own label.
    expect(routeRow?.getByText("Kamino Vault USDC")).toBeTruthy();
    expect(routeRow?.getAllByText("Route needed")).toHaveLength(2);
    expect(
      routeRow?.getByText("This withdrawal needs a route. Choose one to continue.")
    ).toBeTruthy();
    expect(routeRow?.getByText("All holdings")).toBeTruthy();
    expect(routeRow?.getByText("5h")).toBeTruthy();

    expect(expiredRow?.getAllByText("Deposit expired")).toHaveLength(2);
    expect(
      expiredRow?.getByText("Not confirmed in time. Nothing left Treasury. Deposit again.")
    ).toBeTruthy();
    // 90 minutes rounds to 2 hours.
    expect(expiredRow?.getByText("2h")).toBeTruthy();

    // A strategy off the shelf still names the movement.
    expect(unlistedRow?.getByText("Deposit")).toBeTruthy();
    expect(unlistedRow?.getByText("150.00 USDC")).toBeTruthy();
    expect(unlistedRow?.getByText("12m")).toBeTruthy();
  });

  it("opens an unpaid request's route choice only where no record answers the request", () => {
    const request = unpaid("unpaid", "2026-09-12T10:12:00Z");
    const routeChoice = operation("choice", {
      kind: "earn.withdraw",
      status: "prepared",
      intent: { kind: "earn.withdraw", positionId: "position_steakhouse", amount: { kind: "all" } },
      nextAction: { type: "select_option" },
      error: null,
    });
    const rowHref = () => within(block("1 action required")).getByRole("link").getAttribute("href");

    // A shelf lists the strategy, so its record answers: Get shares back takes the choice up.
    renderBlock([{ ...request, routeChoice }]);
    expect(rowHref()).toBe(`${EARN}/strategy_steakhouse`);
    cleanup();

    // No record: the row opens the choice's review, which offers the recovery, else the
    // request's own review, which offers Recovery options.
    renderBlock([{ ...request, routeChoice }], { strategies: [] });
    expect(rowHref()).toBe(`${EARN}?tab=movements&transaction=choice&scope=organization`);
    cleanup();
    renderBlock([request], { strategies: [] });
    expect(rowHref()).toBe(`${EARN}?tab=movements&transaction=unpaid&scope=organization`);
  });

  it("titles the overview Needs action with its count, over plain rows", () => {
    renderBlock([unpaid("unpaid", "2026-09-12T10:12:00Z"), failed("failed", "2026-11-12")], {
      variant: "overview",
    });
    // A screen reader hears the count with the heading.
    const rows = within(block("Needs action 2 waiting")).getAllByRole("link");
    expect(rows[0]?.textContent).toBe(
      "Steakhouse USDC200.00 USDCOn ramp demo was not paid by Sep 12, 2026. Get the shares back.83d"
    );
    expect(rows[1]?.textContent).toBe(
      "Steakhouse USDC400.00 USDCThe wallet was short of SOL for the fee.22d"
    );
  });

  it("says a failure without the API's reason in its own words", () => {
    renderBlock([
      {
        operation: operation("failed", { error: null }),
        reason: "deposit_failed",
        since: "2026-12-04T11:59:30Z",
      },
    ]);
    const row = within(block("1 action required")).getByRole("link");
    expect(within(row).getByText("This deposit failed. Send it again.")).toBeTruthy();
    expect(within(row).getByText("1m")).toBeTruthy();
  });

  it("lists five, the longest waiting first, and links to every movement beyond them", () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      failed(`failed-${index}`, `2026-11-0${index + 1}T00:00:00Z`)
    );
    renderBlock(items);
    const links = within(block("7 actions required")).getAllByRole("link");
    expect(links).toHaveLength(6);
    // Activity lists every movement, with no Needs action filter, so the link counts nothing.
    expect(links.at(-1)?.textContent).toBe("Show all activity");
    expect(links.at(-1)?.getAttribute("href")).toBe(`${EARN}?tab=movements&scope=organization`);
    window.history.replaceState(
      null,
      "",
      `${EARN}?scope=customers&activitySearch=abc&activityKind=earn.deposit&activityStrategy=old&activityStatus=failed&activityPage=3&transaction=previous`
    );
    fireEvent.click(screen.getByRole("link", { name: "Show all activity" }));
    expect(window.location.search).toBe("?scope=organization&tab=movements");
  });

  it("waits for the wallet list to name a wallet, and names none once it failed", () => {
    const { container, rerender } = renderBlock([unpaid("unpaid", "2026-09-12T10:12:00Z")], {
      wallets: undefined,
    });
    expect(container.textContent).toBe("");

    rerender(
      <EnglishTestI18n>
        <EarnNeedsYouBlock
          items={[unpaid("unpaid", "2026-09-12T10:12:00Z")]}
          positions={undefined}
          strategies={undefined}
          variant="actions"
          wallets={undefined}
          walletsFailed
        />
      </EnglishTestI18n>
    );
    expect(
      screen.getByText("Unnamed wallet was not paid by Sep 12, 2026. Get the shares back.")
    ).toBeTruthy();
  });

  it("draws nothing while nothing waits", () => {
    const { container } = renderBlock([]);
    expect(container.textContent).toBe("");
  });
});
