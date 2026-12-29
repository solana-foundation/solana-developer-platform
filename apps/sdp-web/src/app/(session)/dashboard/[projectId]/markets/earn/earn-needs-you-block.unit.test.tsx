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

/** A deposit of 400 USDC from Treasury whose signed transaction never ran. */
const expired = (id: string, since: string): EarnNeedsYouItem => ({
  operation: operation(id, {
    error: { code: "TRANSACTION_EXPIRED", message: "The signed transaction expired" },
  }),
  reason: "deposit_expired",
  since,
});

/** A custody withdrawal of 200 USDC whose provider request ended unpaid. */
function unpaid(
  id: string,
  sharesRecoverableAfter: string,
  walletId = "wallet_ramp"
): EarnNeedsYouItem {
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
      canCancel: true,
      result: {
        positionId: "position_steakhouse",
        strategyId: "strategy_steakhouse",
        source: { walletId },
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
      expired("expired", "2026-12-04T10:30:00Z"),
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

    const rows = within(block("4 actions required")).getAllByRole("link");
    // An unpaid request opens where it is cancelled; a failed deposit and an expired one their
    // strategy's record, and a deposit into a strategy no shelf lists, which has no record, its
    // Activity row.
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      `${EARN}/strategy_steakhouse?cancel=unpaid`,
      `${EARN}/strategy_steakhouse`,
      `${EARN}/strategy_steakhouse`,
      `${EARN}?tab=movements&transaction=unlisted&scope=organization`,
    ]);
    const [unpaidRow, failedRow, expiredRow, unlistedRow] = rows.map((row) => within(row));
    // The kind shows beside the name, or under the amount in a narrow container: one of the two
    // is drawn at a time.
    expect(unpaidRow?.getAllByText("Withdrawal expired")).toHaveLength(2);
    expect(unpaidRow?.getByText("Steakhouse USDC")).toBeTruthy();
    expect(unpaidRow?.getByText("$200.00 USDC")).toBeTruthy();
    expect(unpaidRow?.getByText("Cancel to return your shares to On ramp demo.")).toBeTruthy();
    expect(unpaidRow?.getByText("83d").getAttribute("dateTime")).toBe("2026-09-12T10:12:00Z");

    expect(failedRow?.getAllByText("Deposit failed")).toHaveLength(2);
    expect(
      failedRow?.getByText("Treasury · The wallet was short of SOL for the fee.")
    ).toBeTruthy();
    expect(failedRow?.getByText("$400.00 USDC")).toBeTruthy();
    expect(failedRow?.getByText("22d")).toBeTruthy();

    expect(expiredRow?.getAllByText("Deposit expired")).toHaveLength(2);
    expect(expiredRow?.getByText("No funds moved. Deposit again from Treasury.")).toBeTruthy();
    // 90 minutes rounds to 2 hours.
    expect(expiredRow?.getByText("2h")).toBeTruthy();

    // A strategy off the shelf still names the movement.
    expect(unlistedRow?.getByText("Deposit")).toBeTruthy();
    expect(unlistedRow?.getByText("$150.00 USDC")).toBeTruthy();
    expect(unlistedRow?.getByText("12m")).toBeTruthy();
  });

  it("opens an unpaid request off the shelf on Strategies, where its position is cancelled", () => {
    renderBlock([unpaid("unpaid", "2026-09-12T10:12:00Z")], { strategies: [] });
    const row = within(block("1 action required")).getByRole("link");
    expect(row.getAttribute("href")).toBe(`${EARN}?cancel=unpaid`);
    // No shelf strategy matches, so its position's own label names it.
    expect(within(row).getByText("Steakhouse position")).toBeTruthy();
  });

  it("tells two wallets' unpaid requests apart when all else matches", () => {
    const since = "2026-09-12T10:12:00Z";
    renderBlock([unpaid("ramp", since), unpaid("treasury", since, "wallet_treasury")]);
    const rows = within(block("2 actions required")).getAllByRole("link");
    expect(rows.map((row) => within(row).getByText(/^Cancel/).textContent)).toEqual([
      "Cancel to return your shares to On ramp demo.",
      "Cancel to return your shares to Treasury.",
    ]);
  });

  it("titles the overview Needs action with its count, over plain rows", () => {
    renderBlock([unpaid("unpaid", "2026-09-12T10:12:00Z"), failed("failed", "2026-11-12")], {
      variant: "overview",
    });
    // A screen reader hears the count with the heading.
    const rows = within(block("Needs action 2 waiting")).getAllByRole("link");
    expect(rows[0]?.textContent).toBe(
      "Steakhouse USDC$200.00 USDCCancel to return your shares to On ramp demo.83d"
    );
    expect(rows[1]?.textContent).toBe(
      "Steakhouse USDC$400.00 USDCTreasury · The wallet was short of SOL for the fee.22d"
    );
  });

  it.each([
    ["no reason", null, "No funds moved. Deposit again from Treasury."],
    [
      "the program's own error",
      {
        code: "TRANSACTION_FAILED",
        message: "instruction at index 1 was rejected: the program rejected it with error code 1",
      },
      // Its wallet may have paid the network fee, so it never says nothing left it.
      "Rejected on chain. Deposit again from Treasury.",
    ],
  ])("says a failure with %s in its own words", (_, error, line) => {
    renderBlock([
      {
        operation: operation("failed", { error }),
        reason: "deposit_failed",
        since: "2026-12-04T11:59:30Z",
      },
    ]);
    const row = within(block("1 action required")).getByRole("link");
    expect(within(row).getByText(line)).toBeTruthy();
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
      `${EARN}?scope=customers&activityWallet=abc&activityKind=earn.deposit&activityStrategy=old&activityStatus=failed&activityPage=3&transaction=previous`
    );
    fireEvent.click(screen.getByRole("link", { name: "Show all activity" }));
    expect(window.location.search).toBe("?scope=organization&tab=movements");
  });

  it("waits for the wallet list to name a wallet, and names none once it failed", () => {
    const items = [expired("expired", "2026-12-04T10:30:00Z")];
    const { container, rerender } = renderBlock(items, { wallets: undefined });
    expect(container.textContent).toBe("");

    rerender(
      <EnglishTestI18n>
        <EarnNeedsYouBlock
          items={items}
          positions={undefined}
          strategies={undefined}
          variant="actions"
          wallets={undefined}
          walletsFailed
        />
      </EnglishTestI18n>
    );
    expect(screen.getByText("No funds moved. Deposit again from Unnamed wallet.")).toBeTruthy();
  });

  it("draws nothing while nothing waits", () => {
    const { container } = renderBlock([]);
    expect(container.textContent).toBe("");
  });
});
