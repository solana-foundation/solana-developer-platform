// @vitest-environment jsdom

import type { EarnVaultPosition } from "@sdp/types/earn";
import { isTerminalOperationStatus, type Operation } from "@sdp/types/operations";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import {
  TEST_SHARE_MINT,
  testCancellation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import { stubResizeObserver } from "@/test/resize-observer";
import { EarnOperationReview, EarnOperationReviewModal } from "./earn-operation-review";
import { earnQueryKeys } from "./earn-query-key";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  cancel: vi.fn(),
  refresh: vi.fn(),
  observeForeground: vi.fn<(foreground?: boolean) => void>(),
}));
vi.mock("@/i18n/provider", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key.split(".").at(-1),
}));
// Other routes slide open through HeightReveal, which measures itself with a ResizeObserver.
stubResizeObserver();
const workspace = vi.hoisted(() => ({ selectedProjectId: "project" }));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => workspace,
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/use-modal-focus", () => ({ useModalFocus: () => ({ current: null }) }));
vi.mock("@/lib/earn-operations", () => ({
  isEarnOperationTerminal: (operation: Operation) => isTerminalOperationStatus(operation.status),
  useEarnOperation: (
    _id: string,
    initial: Operation,
    _onUpdated: unknown,
    foreground?: boolean
  ) => {
    mocks.observeForeground(foreground);
    return {
      operation: initial,
      refresh: async () => undefined,
      update: async () => undefined,
    };
  },
}));

function operation(overrides: Partial<Operation> = {}): Operation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "prepared",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { walletId: "wallet" },
      amount: { mint: "usdc", value: "10" },
    },
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: {
      expiresAt: null,
      estimate: { mint: "usdc", value: "9.99" },
      minimum: null,
      fees: null,
      options: [],
    },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-18T12:00:00.000Z",
    updatedAt: "2026-11-18T12:00:00.000Z",
    ...overrides,
  };
}

/** A withdrawal of All prepared on an instant route, with a delayed one open beside it. */
function routedWithdrawal(): Operation {
  return operation({
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
    terms: {
      expiresAt: null,
      estimate: null,
      minimum: null,
      fees: null,
      options: [
        {
          id: "instant",
          label: "Instant withdrawal",
          settlement: "instant",
          estimatedSeconds: 0,
        },
        {
          id: "delayed",
          label: "Standard withdrawal",
          settlement: "delayed",
          estimatedSeconds: 3600,
        },
      ],
      selectedOptionId: "instant",
    },
  });
}

/** A tracked position whose every share sits in a provider withdrawal request's escrow. */
const escrowedPosition: EarnVaultPosition = {
  id: "position",
  provider: "veda",
  providerReference: "strategy",
  label: "Treasury holding",
  custodyWalletId: "wallet",
  tokenMint: "usdc",
  shareMint: "shares",
  feeSponsored: false,
  createdAt: "2026-11-18T00:00:00Z",
  closedAt: null,
  shares: "0",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(earnDashboardClient, "submit").mockImplementation(mocks.submit);
  vi.spyOn(earnDashboardClient, "cancel").mockImplementation(mocks.cancel);
  vi.spyOn(earnDashboardClient, "refresh").mockImplementation(mocks.refresh);
  sessionStorage.clear();
  resetIdempotencyKeyStoresForTests();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Earn operation review", () => {
  it("attributes a prepared deposit only when the provider is known", () => {
    const prepared = operation({});
    const view = render(<EarnOperationReview operation={prepared} provider="hastra" canAct />);
    expect(screen.getByText("strategyProvider")).toBeDefined();
    view.rerender(<EarnOperationReview operation={prepared} provider="hastra" canAct={false} />);
    expect(screen.queryByText("strategyProvider")).toBeNull();
    view.rerender(<EarnOperationReview operation={prepared} canAct />);
    expect(screen.queryByText("strategyProvider")).toBeNull();
  });

  it("keeps quote details hidden on a reopened withdrawal", () => {
    const withdrawal = operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "shares", value: "9.999" },
      },
    });
    withdrawal.terms.inputAmount = { mint: "shares", value: "9.999" };
    withdrawal.terms.minimumRemainingShares = { mint: "shares", value: "0.002" };
    withdrawal.terms.providerFee = { mint: "usdc", value: "0" };
    const position = { ...escrowedPosition, shares: "10", withdrawableShares: "10" };
    render(
      <EarnOperationReview operation={withdrawal} position={position} shareMint="shares" canAct />
    );
    expect(screen.getByText("networkFee")).toBeDefined();
    expect(screen.queryByText("providerFee")).toBeNull();
    expect(screen.queryByText("noFee")).toBeNull();
    expect(screen.queryByText(/smallRemainder/)).toBeNull();
  });

  it.each(["deposit", "withdrawal"])(
    "shows the custody provider's fee and wallet payer on a prepared %s",
    (kind) => {
      const prepared =
        kind === "deposit"
          ? operation()
          : operation({
              kind: "earn.withdraw",
              intent: {
                kind: "earn.withdraw",
                positionId: escrowedPosition.id,
                amount: { kind: "all" },
              },
            });
      const inventory = {
        wallets: [
          { id: "other", provider: "privy" },
          { id: "wallet", provider: "fireblocks" },
        ],
      };
      render(
        <SWRConfig value={{ fallback: { [earnQueryKeys.fundingWallets()]: inventory } }}>
          <EarnOperationReview
            operation={prepared}
            position={kind === "withdrawal" ? escrowedPosition : undefined}
            canAct
          />
        </SWRConfig>
      );
      expect(screen.getByText("providerSetsNetworkFee")).toBeDefined();
      expect(screen.getByText("walletPaysNetworkFee")).toBeDefined();
      expect(screen.queryByText("quoteUnavailable")).toBeNull();
    }
  );

  it("keeps a failed synchronous quote distinct from a provider-set fee", () => {
    const inventory = {
      wallets: [
        { id: "wallet", provider: "privy" },
        { id: "other", provider: "fireblocks" },
      ],
    };
    render(
      <SWRConfig value={{ fallback: { [earnQueryKeys.fundingWallets()]: inventory } }}>
        <EarnOperationReview operation={operation()} canAct />
      </SWRConfig>
    );
    expect(screen.getByText("quoteUnavailable")).toBeDefined();
    expect(screen.queryByText("walletPaysNetworkFee")).toBeNull();
  });

  it("lets the same withdrawal choice retry a failed preparation with the same key", async () => {
    mocks.refresh.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    mocks.refresh.mockResolvedValueOnce(operation({ actionId: "selected", version: 2 }));
    render(<EarnOperationReview operation={routedWithdrawal()} canAct />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "otherRoutes" }));
    await user.click(screen.getByRole("button", { name: /^Standard withdrawal/ }));
    expect(screen.getByText("actionFailed")).toBeDefined();
    expect(
      screen.getByRole("button", { name: /^Standard withdrawal/ }).getAttribute("aria-pressed")
    ).toBe("false");
    await user.click(screen.getByRole("button", { name: /^Standard withdrawal/ }));
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.refresh.mock.calls[0]).toEqual(mocks.refresh.mock.calls[1]);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("prepares the selected withdrawal route before allowing its reviewed transaction to submit", async () => {
    let finishPreparation: ((value: Operation) => void) | undefined;
    mocks.refresh.mockReturnValue(
      new Promise<Operation>((resolve) => {
        finishPreparation = resolve;
      })
    );
    const choice = routedWithdrawal();
    const updated = vi.fn();
    const view = render(<EarnOperationReview operation={choice} onUpdated={updated} canAct />);
    expect(screen.queryByText("providerFee")).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "otherRoutes" }));
    await user.click(screen.getByRole("button", { name: /^Standard withdrawal/ }));
    expect(mocks.refresh).toHaveBeenCalledWith(
      "operation",
      { actionId: "action", version: 1, optionId: "delayed" },
      expect.any(String)
    );
    expect(mocks.submit).not.toHaveBeenCalled();
    // Neither route can be submitted or changed until the new one is prepared.
    expect(
      screen.getByRole("button", { name: /^confirmWithdrawal/ }).getAttribute("aria-busy")
    ).toBe("true");
    // Held, never natively disabled: the card pressed keeps focus.
    const standard = screen.getByRole("button", { name: /^Standard withdrawal/ });
    expect(standard.getAttribute("aria-disabled")).toBe("true");
    expect(standard.matches(":disabled")).toBe(false);
    await user.click(screen.getByRole("button", { name: /^Instant withdrawal/ }));
    expect(mocks.refresh).toHaveBeenCalledOnce();
    const prepared = operation({
      ...choice,
      actionId: "selected-action",
      version: 2,
      nextAction: { type: "submit" },
      terms: {
        ...choice.terms,
        description: "Standard withdrawal, approximately one hour.",
        selectedOptionId: "delayed",
      },
    });
    await act(async () => finishPreparation?.(prepared));
    expect(updated).toHaveBeenCalledWith(prepared);
    view.rerender(<EarnOperationReview operation={prepared} onUpdated={updated} canAct />);
    expect(screen.getByText("Standard withdrawal, approximately one hour.")).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.submit.mockResolvedValue(
      operation({ ...prepared, status: "queued", nextAction: { type: "wait", reason: "Queued" } })
    );
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "requestWithdrawal" }))
    );
    expect(mocks.submit).toHaveBeenCalledWith(
      "operation",
      { actionId: "selected-action", version: 2 },
      expect.any(String)
    );
  });

  it("names the route SDP prepared and keeps the other routes one quiet step away", async () => {
    const instant = {
      id: "direct",
      label: "Instant withdrawal",
      settlement: "instant" as const,
      estimatedSeconds: null,
      mechanism: "direct",
      amount: { mint: "token", value: "25.81" },
      minimum: { mint: "token", value: "25.68" },
    };
    const queue = {
      id: "solver_queue",
      label: "Queued withdrawal",
      settlement: "delayed" as const,
      estimatedSeconds: 86400,
      mechanism: "solver_queue",
      amount: { mint: "token", value: "25.80" },
      minimum: null,
      discountBps: 25,
      fillWindowSeconds: 259200,
    };
    const prepared = operation({
      kind: "earn.withdraw",
      intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
      nextAction: { type: "submit" },
      terms: {
        description: "Instant withdrawal",
        expiresAt: null,
        estimate: instant.amount,
        minimum: instant.minimum,
        fees: null,
        options: [instant, queue],
        selectedOptionId: "direct",
      },
    });
    const queued = operation({
      ...prepared,
      actionId: "queued-action",
      version: 2,
      terms: { ...prepared.terms, options: [queue, instant], selectedOptionId: "solver_queue" },
    });
    mocks.refresh.mockResolvedValue(queued);
    const view = render(<EarnOperationReview operation={prepared} canAct />);
    // The route row replaces the API's bare label, which isn't repeated above it.
    expect(screen.getByText("direct · routePaysNow")).toBeDefined();
    expect(screen.queryByText("Instant withdrawal")).toBeNull();
    const disclosure = screen.getByRole("button", { name: "otherRoutes" });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /^solver_queue/ })).toBeNull();
    const user = userEvent.setup();
    await user.click(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    const direct = screen.getByRole("button", { name: /^direct/ });
    expect(direct.getAttribute("aria-pressed")).toBe("true");
    // A queue's card says what it costs and how long solvers have, before it's chosen.
    expect(
      within(screen.getByRole("button", { name: /^solver_queue/ })).getByText(
        "routePaysAfter · routeDiscount · routeFillWindow"
      )
    ).toBeDefined();
    // Pressing the prepared route again re-prepares nothing.
    await user.click(direct);
    expect(mocks.refresh).not.toHaveBeenCalled();
    // An arrow key only moves focus; a route commits on an explicit press.
    direct.focus();
    await user.keyboard("{ArrowDown}");
    expect(mocks.refresh).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^solver_queue/ }));
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1, optionId: "solver_queue" },
      expect.any(String)
    );
    expect(mocks.submit).not.toHaveBeenCalled();
    view.rerender(<EarnOperationReview operation={queued} canAct />);
    expect(
      screen.getByText("solver_queue · routePaysAfter · routeDiscount · routeFillWindow")
    ).toBeDefined();
    // The API lists the prepared route first; the cards keep their places and the dot moves.
    const cards = within(screen.getByRole("group", { name: "otherRoutes" })).getAllByRole("button");
    expect(cards.map((card) => card.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(cards[1]?.textContent?.startsWith("solver_queue")).toBe(true);
  });

  it("keeps a description that says more than the prepared route's name", () => {
    // A queue prepared before its terms had fields carries them in its label.
    const queue = {
      id: "solver_queue",
      label: "Queued withdrawal (25 bps discount, 3-day window)",
      settlement: "delayed" as const,
      estimatedSeconds: 86400,
      mechanism: "solver_queue",
    };
    const preparedOn = (option: typeof queue) =>
      operation({
        kind: "earn.withdraw",
        intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
        terms: {
          description: option.label,
          expiresAt: null,
          estimate: null,
          minimum: null,
          fees: null,
          options: [option],
          selectedOptionId: option.id,
        },
      });
    render(<EarnOperationReview operation={preparedOn(queue)} canAct />);
    expect(screen.getByText(queue.label)).toBeDefined();
    cleanup();
    // A current queue names only its route; its terms sit in the Route row.
    const current = {
      ...queue,
      label: "Queued withdrawal",
      discountBps: 25,
      fillWindowSeconds: 259200,
    };
    render(<EarnOperationReview operation={preparedOn(current)} canAct />);
    expect(screen.queryByText("Queued withdrawal")).toBeNull();
    expect(
      screen.getByText("solver_queue · routePaysAfter · routeDiscount · routeFillWindow")
    ).toBeDefined();
  });

  it("offers no switch where SDP can't replace the transaction or nothing else is open", () => {
    const instant = {
      id: "direct",
      label: "Instant withdrawal",
      settlement: "instant" as const,
      estimatedSeconds: null,
      mechanism: "direct",
    };
    const terms = {
      expiresAt: null,
      estimate: null,
      minimum: null,
      fees: null,
      selectedOptionId: "direct",
    };
    const ownerHeld = operation({
      kind: "earn.withdraw",
      intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
      nextAction: {
        type: "sign_transaction",
        transaction: "AQ==",
        lastValidBlockHeight: "100",
        expiresAt: null,
      },
      terms: {
        ...terms,
        options: [instant, { ...instant, id: "solver_queue", mechanism: "solver_queue" }],
      },
    });
    const view = render(<EarnOperationReview operation={ownerHeld} canAct />);
    expect(screen.queryByRole("button", { name: "otherRoutes" })).toBeNull();
    view.rerender(
      <EarnOperationReview
        operation={operation({
          ...ownerHeld,
          nextAction: { type: "submit" },
          terms: { ...terms, options: [instant] },
        })}
        canAct
      />
    );
    expect(screen.getByText("direct · routePaysNow")).toBeDefined();
    expect(screen.queryByRole("button", { name: "otherRoutes" })).toBeNull();
  });

  it("leaves an expired review blocked and offers a retry after auto-refresh fails", async () => {
    // Plain fake timers: the renewal is pinned to the millisecond, and only fireEvent drives it.
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    mocks.refresh.mockRejectedValueOnce(
      new EarnApiError(409, "CONFLICT", "Could not refresh the withdrawal")
    );
    render(<EarnOperationReview operation={operation()} canAct />);
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    expect(mocks.refresh).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Could not refresh the withdrawal")).toBeDefined();
    const submit = screen.getByRole("button", { name: "submitDeposit" });
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(submit);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    const key = mocks.refresh.mock.calls[0]?.[2];
    mocks.refresh.mockResolvedValue(operation({ actionId: "reviewed", version: 2 }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "refreshTerms" })));
    expect(mocks.refresh).toHaveBeenLastCalledWith(
      "operation",
      { actionId: "action", version: 1 },
      key
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("stops automatic refresh when the review closes", async () => {
    vi.useFakeTimers();
    const view = render(<EarnOperationReview operation={operation()} canAct />);
    view.unmount();
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    fireEvent(document, new Event("visibilitychange"));
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("does not replace a newer observed action with a late preparation response", async () => {
    let finishPreparation: ((value: Operation) => void) | undefined;
    mocks.refresh.mockReturnValue(
      new Promise<Operation>((resolve) => {
        finishPreparation = resolve;
      })
    );
    const initial = operation({ nextAction: { type: "refresh" } });
    const updated = vi.fn();
    const view = render(<EarnOperationReview operation={initial} onUpdated={updated} canAct />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "refreshTerms" })));
    view.rerender(
      <EarnOperationReview
        operation={operation({ actionId: "newer", version: 3 })}
        onUpdated={updated}
        canAct
      />
    );
    await act(async () => finishPreparation?.(operation({ actionId: "stale", version: 2 })));
    expect(updated).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each(["6.999000", null])(
    "shows a verified payout of %s without substituting the quote",
    (paid) => {
      const mint = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
      const finished = operation({
        kind: "earn.withdraw",
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "token", value: "7", mint },
        },
        status: "completed",
        nextAction: null,
        terms: { ...operation().terms, estimate: { mint, value: "7.059001" } },
        result: {
          source: { walletId: "wallet" },
          signature: "final",
          positionId: "position",
          settlementOutcome: "delivered",
          settledAmount: paid === null ? null : { mint, value: paid },
        },
      });
      render(<EarnOperationReview operation={finished} canAct />);
      expect(screen.getByText(paid === null ? "amountUnknown" : "$6.999 USDC")).toBeDefined();
      expect(screen.queryByText("$7.05 USDC")).toBeNull();
      expect(screen.queryByText("$7.00 USDC")).toBeNull();
    }
  );

  it("reviews the prepared transaction input in its own mint", () => {
    const step = operation();
    step.terms.inputAmount = {
      mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      value: "24.8",
    };
    step.terms.description = "Review the atomic swap and deposit.";
    render(<EarnOperationReview operation={step} canAct />);
    expect(screen.getByText("amount")).toBeDefined();
    expect(screen.getByText("$24.80 USDC")).toBeDefined();
    expect(screen.getByText("Review the atomic swap and deposit.")).toBeDefined();
    // No swap in the terms, no Swap row.
    expect(screen.queryByText("swapPair")).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reads a funding swap as one Swap row before submission", () => {
    const step = operation();
    const usdc = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
    const pyusd = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
    step.terms.inputAmount = { mint: usdc, value: "100" };
    step.terms.swap = {
      quotedOutput: { mint: pyusd, value: "99.874531" },
      depositAmount: { mint: pyusd, value: "99.854556" },
    };
    render(<EarnOperationReview operation={step} canAct />);
    expect(screen.getByText("$100.00 USDC")).toBeDefined();
    const labels = [...document.querySelectorAll("dt")].map((label) => label.textContent);
    expect(labels.slice(0, 3)).toEqual(["amount", "swap", "quotedRate"]);
    expect(screen.getByText("swapPair")).toBeDefined();
    // With no share mint the estimate reads as proceeds, yet what enters the vault stays beside it.
    expect(screen.getByText("estimate")).toBeDefined();
    expect(screen.getByText("sharesForDeposit")).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("shows a payout swap's terms before a withdrawal opened from Activity can be confirmed", () => {
    const usdc = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
    const usdt = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
    const withdrawal = operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "token", mint: usdc, value: "10" },
        payoutMint: usdt,
      },
    });
    withdrawal.terms.inputAmount = { mint: usdc, value: "10" };
    withdrawal.terms.estimate = { mint: usdc, value: "9.99" };
    withdrawal.terms.minimum = { mint: usdc, value: "9.94" };
    withdrawal.terms.payout = {
      swapInput: { mint: usdc, value: "9.98999" },
      quotedOutput: { mint: usdt, value: "9.938" },
      minimumOutput: { mint: usdt, value: "9.918" },
    };
    render(<EarnOperationReview operation={withdrawal} shareMint="shares" canAct />);
    const labels = [...document.querySelectorAll("dt")].map((label) => label.textContent);
    expect(labels.indexOf("payoutSwap")).toBeGreaterThan(labels.indexOf("minimum"));
    expect(labels).toContain("payoutYouReceive");
    expect(screen.getByText("payoutSwapRoute")).toBeDefined();
    expect(screen.getByText("$9.938 USDT")).toBeDefined();
    expect(screen.getByText("$9.918 USDT")).toBeDefined();
    expect(screen.getByRole("button", { name: "confirmWithdrawal" })).toBeDefined();
  });

  it("omits a rate for a zero input instead of crashing review", () => {
    const step = operation();
    step.terms.inputAmount = { mint: "usdt", value: "0" };
    step.terms.swap = {
      quotedOutput: { mint: "usdc", value: "99.9097" },
      depositAmount: { mint: "usdc", value: "99.889719" },
    };
    render(<EarnOperationReview operation={step} canAct />);
    expect(screen.queryByText("quotedRate")).toBeNull();
    expect(screen.getByText("swapPair")).toBeDefined();
  });

  it("shows provider signing instructions without inventing a transaction or completing", () => {
    render(
      <EarnOperationReview
        operation={operation({
          status: "awaiting_signature",
          nextAction: {
            type: "sign_in_provider",
            provider: "fireblocks",
            providerTransactionId: "proposal",
            instructions: "Sign in Fireblocks",
            handoffUrl: null,
          },
        })}
        canAct
      />
    );
    expect(screen.getByText("Sign in Fireblocks")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^submit/ })).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("hides the provider handoff when the approval deadline is unreadable", () => {
    render(
      <EarnOperationReview
        operation={operation({
          status: "awaiting_signature",
          nextAction: {
            type: "sign_in_provider",
            provider: "fireblocks",
            providerTransactionId: "original",
            instructions: "Approve at Fireblocks",
            expiresAt: "unreadable",
            handoffUrl: "https://example.com/original",
          },
        })}
        canAct
      />
    );
    expect(screen.getByText("approvalWindowClosed")).toBeDefined();
    expect(screen.queryByRole("link", { name: "openProvider" })).toBeNull();
    expect(screen.queryByText("Approve at Fireblocks")).toBeNull();
  });

  it.each(["2026-12-14T12:00:01.000Z", "2026-12-14 12:00:01"])(
    "withdraws the provider approval link at %s without a new poll",
    async (expiresAt) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-12-14T12:00:00.000Z"));
        render(
          <EarnOperationReview
            operation={operation({
              status: "awaiting_signature",
              nextAction: {
                type: "sign_in_provider",
                provider: "fireblocks",
                providerTransactionId: "original",
                instructions: "Approve at Fireblocks",
                expiresAt,
                handoffUrl: "https://example.com/original",
              },
            })}
            canAct
          />
        );
        expect(screen.getByText("approveBy")).toBeDefined();
        expect(screen.getByRole("link", { name: "openProvider" })).toBeDefined();
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(screen.queryByRole("link", { name: "openProvider" })).toBeNull();
        expect(screen.queryByText("Approve at Fireblocks")).toBeNull();
        expect(screen.getByText("approvalWindowClosed")).toBeDefined();
        expect(mocks.submit).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("refreshes an explicitly replaceable action without submitting it", async () => {
    mocks.refresh.mockResolvedValue(operation({ actionId: "replacement", version: 2 }));
    render(
      <EarnOperationReview operation={operation({ nextAction: { type: "refresh" } })} canAct />
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "refreshTerms" })));
    expect(mocks.refresh).toHaveBeenCalledWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("never refreshes an exposed wallet message merely because it is prepared", () => {
    render(
      <EarnOperationReview
        operation={operation({
          nextAction: {
            type: "sign_transaction",
            transaction: "unsigned",
            lastValidBlockHeight: "100",
            expiresAt: null,
          },
        })}
        canAct
      />
    );
    expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each(["queued", "awaiting_signature", "submitted", "settling", "failed"] as const)(
    "never offers refreshed terms after a submission reaches %s",
    (status) => {
      render(
        <EarnOperationReview
          operation={operation({ status, nextAction: { type: "refresh" } })}
          canAct
        />
      );
      expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
      expect(mocks.refresh).not.toHaveBeenCalled();
    }
  );

  it("keeps an uncertain signature observation-only", () => {
    render(
      <EarnOperationReview
        operation={operation({
          status: "awaiting_signature",
          nextAction: { type: "wait", reason: "Provider outcome is unknown" },
        })}
        canAct
      />
    );
    expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^submit/ })).toBeNull();
  });

  it("requests provider cancellation from a pending custody review and keeps its outcome open", async () => {
    const pending = operation({
      status: "awaiting_signature",
      canCancel: true,
      nextAction: {
        type: "sign_in_provider",
        provider: "fireblocks",
        providerTransactionId: "provider-1",
        instructions: "Approve",
        handoffUrl: null,
      },
    });
    mocks.cancel.mockResolvedValue({
      ...pending,
      canCancel: false,
      cancelRequestedAt: "2026-12-11T00:00:00.000Z",
      nextAction: { type: "wait", reason: "Waiting for provider cancellation" },
    });
    render(<EarnOperationReview operation={pending} canAct />);
    // Beside Close, Cancel alone could mean either.
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "cancelDeposit" })));
    expect(mocks.cancel).toHaveBeenCalledWith("operation", expect.any(String));
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("retries cancellation of an unsubmitted preparation with its saved key", async () => {
    mocks.cancel.mockRejectedValueOnce(new Error("Lost response"));
    const cancelled = operation({ status: "cancelled", nextAction: null });
    mocks.cancel.mockResolvedValue(cancelled);
    const view = render(
      <EarnOperationReview operation={operation({ version: 2, canCancel: true })} canAct />
    );
    const cancel = screen.getByRole("button", { name: "cancel" });
    await act(async () => fireEvent.click(cancel));
    await act(async () => fireEvent.click(cancel));
    const keys = mocks.cancel.mock.calls.map((call) => call[1]);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    view.rerender(<EarnOperationReview operation={cancelled} canAct />);
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
    expect(screen.queryByText("returned")).toBeNull();
    expect(screen.queryByText("sharesReturned")).toBeNull();
    expect(screen.queryByText("youGet")).toBeNull();
  });

  it.each(["queued", "awaiting_signature", "submitted", "settling", "prepared"] as const)(
    "hides cancellation when SDP forbids it for a %s operation, including refreshed preparations",
    (status) => {
      render(
        <EarnOperationReview
          operation={operation({ status, version: 3, canCancel: false })}
          canAct
        />
      );
      expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
      expect(mocks.cancel).not.toHaveBeenCalled();
    }
  );

  it("refuses submission of expired terms", () => {
    const expired = operation();
    expired.terms.expiresAt = "2000-01-01T00:00:00.000Z";
    render(<EarnOperationReview operation={expired} canAct />);
    const submit = screen.getByRole("button", { name: "submitDeposit" });
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(submit);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(screen.getByText("expired")).toBeDefined();
  });

  it("reads amounts in the strategy's share mint as shares and leaves other mints as they are", () => {
    const quoted = operation({
      terms: {
        expiresAt: null,
        estimate: { mint: "shares", value: "9.99" },
        minimum: { mint: "unlisted", value: "9.5" },
        fees: null,
        options: [],
      },
    });
    render(<EarnOperationReview operation={quoted} shareMint="shares" canAct />);
    expect(screen.getByText("estimatedShares")).toBeDefined();
    expect(screen.getByText("9.99 shareUnit")).toBeDefined();
    // What it deposits is the row above, unless a swap sets another amount aside.
    expect(screen.queryByText("sharesForDeposit")).toBeNull();
    expect(screen.getByText(/^9\.50 /).textContent).not.toContain("share");
  });

  it.each([undefined, "other-mint"])(
    "labels a deposit estimate as proceeds when the share mint is %s",
    (shareMint) => {
      render(<EarnOperationReview operation={operation()} shareMint={shareMint} canAct />);
      expect(screen.getByText("estimate")).toBeDefined();
      expect(screen.queryByText("estimatedShares")).toBeNull();
      expect(screen.queryByText("9.99 shareUnit")).toBeNull();
      expect(screen.queryByText("sharesForDeposit")).toBeNull();
      expect(screen.getByText(/^9\.99 /)).toBeDefined();
    }
  );

  it("keeps the deposit estimate unavailable when the quote is missing", () => {
    const deposit = operation();
    deposit.terms.estimate = null;
    render(<EarnOperationReview operation={deposit} shareMint="shares" canAct />);
    expect(screen.getByText("estimatedShares").nextElementSibling?.textContent).toBe(
      "quoteUnavailable"
    );
    expect(screen.queryByText("sharesForDeposit")).toBeNull();
  });

  it.each(["submitted", "settling", "completed", "failed", "cancelled"] as const)(
    "ends in Close, whatever it says, while %s",
    (status) => {
      const onDone = vi.fn();
      const reviewed = operation({ status, nextAction: null });
      render(<EarnOperationReview operation={reviewed} onDone={onDone} canAct />);
      fireEvent.click(screen.getByRole("button", { name: "close" }));
      expect(onDone).toHaveBeenCalledOnce();
      cleanup();
      // Without a dialog to close, the review offers no exit.
      render(<EarnOperationReview operation={reviewed} canAct />);
      expect(screen.queryByRole("button", { name: "close" })).toBeNull();
    }
  );

  it("leaves a preparation one way out, its own Cancel", () => {
    render(
      <EarnOperationReview operation={operation({ canCancel: true })} onDone={vi.fn()} canAct />
    );
    expect(screen.getByRole("button", { name: "cancel" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "close" })).toBeNull();
  });

  it("opens a finished operation's transaction once SDP records it", () => {
    const onDone = vi.fn();
    const failed = operation({ status: "failed", nextAction: null });
    const view = render(<EarnOperationReview operation={failed} onDone={onDone} canAct />);
    expect(screen.queryByRole("link", { name: "viewTransaction" })).toBeNull();
    view.rerender(
      <EarnOperationReview
        operation={{ ...failed, resourceRef: { kind: "earn.movement", id: "movement-1" } }}
        onDone={onDone}
        canAct
      />
    );
    const link = screen.getByRole("link", { name: "viewTransaction" });
    expect(link.getAttribute("href")).toContain("movement-1");
    link.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(link);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("draws a member who cannot act the review and Close, and nothing that acts on it", () => {
    const onDone = vi.fn();
    const view = render(
      <EarnOperationReview
        operation={operation({ canCancel: true })}
        onDone={onDone}
        canAct={false}
      />
    );
    // The terms still read.
    expect(screen.getByText("amount")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^submit/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
    expect(screen.queryByText("strategyProvider")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(onDone).toHaveBeenCalledOnce();
    view.rerender(
      <EarnOperationReview
        operation={operation({ nextAction: { type: "refresh" } })}
        onDone={onDone}
        canAct={false}
      />
    );
    expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
    view.rerender(
      <EarnOperationReview operation={routedWithdrawal()} onDone={onDone} canAct={false} />
    );
    expect(screen.queryByRole("button", { name: "otherRoutes" })).toBeNull();
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("says where a deposit stands in its row's word alone", () => {
    const reason = "Confirming";
    render(
      <EarnOperationReview
        operation={operation({ status: "settling", nextAction: { type: "wait", reason } })}
        canAct
      />
    );
    expect(screen.getByText("depositPending")).toBeDefined();
    expect(screen.queryByText(reason)).toBeNull();
  });

  it("reads Cancelling once a deposit's cancellation is asked for", () => {
    render(
      <EarnOperationReview
        operation={operation({
          status: "awaiting_signature",
          nextAction: { type: "wait", reason: "Waiting for provider cancellation" },
          cancelRequestedAt: "2026-12-11T00:00:00.000Z",
        })}
        canAct
      />
    );
    expect(screen.getByText("cancelling")).toBeDefined();
    expect(screen.queryByText("depositing")).toBeNull();
  });
});

describe("Earn movement review dialog", () => {
  /** A withdrawal whose provider request holds every share, as the feed reports one. */
  function escrowedWithdrawal(overrides: Partial<Operation> = {}): Operation {
    return operation({
      id: "escrowed",
      kind: "earn.withdraw",
      status: "settling",
      intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
      nextAction: { type: "wait", reason: "Waiting for the provider request" },
      terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
      resourceRef: { kind: "earn.withdrawal_request", id: "request" },
      ...overrides,
    });
  }

  it("shows a provider cancellation in returned shares, never as a payout", () => {
    const cancelled = escrowedWithdrawal({
      status: "cancelled",
      nextAction: null,
      result: {
        source: { walletId: "wallet" },
        positionId: "position",
        signature: null,
        settlementOutcome: "cancelled",
        settledAmount: { mint: "shares", value: "6.538246" },
      },
    });
    render(<EarnOperationReview operation={cancelled} canAct />);
    expect(screen.getByText("returned")).toBeDefined();
    expect(screen.getByText("6.53824 shareUnit")).toBeDefined();
    expect(screen.queryByText("delivered")).toBeNull();
  });

  it("titles the review by its direction and names the holding it moves", () => {
    render(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal()}
        rowId="escrowed"
        name="Treasury vault"
        shareMint={undefined}
        canAct
        onClose={vi.fn()}
      />
    );
    const dialog = screen.getByRole("dialog", { name: "withdrawal" });
    expect(within(dialog).getByRole("heading", { name: "withdrawal" })).toBeDefined();
    expect(within(dialog).getByText("Treasury vault")).toBeDefined();
    expect(within(dialog).getByText("withdrawalPending")).toBeDefined();
    expect(within(dialog).queryByText("Waiting for the provider request")).toBeNull();
    // The open review joins the shared observation batch instead of reading on its own.
    expect(mocks.observeForeground).toHaveBeenLastCalledWith(true);
  });

  const CANCEL_HREF = "/dashboard/markets/earn/strategy?cancel=withdrawal-1";

  function reviewOf(
    reviewed: Operation,
    { canAct = true, onClose = vi.fn() }: { canAct?: boolean; onClose?: () => void } = {}
  ) {
    return render(
      <EarnOperationReviewModal
        operation={reviewed}
        rowId="withdrawal-1"
        name="Treasury vault"
        shareMint={TEST_SHARE_MINT}
        canAct={canAct}
        cancelHref={CANCEL_HREF}
        onClose={onClose}
      />
    );
  }

  it("keeps the support instruction and error on a disputed settlement", () => {
    const reason = "Contact support to reconcile the disputed custody transaction.";
    const message = "The custody provider refused the transaction.";
    reviewOf(
      escrowedWithdrawal({
        nextAction: { type: "wait", reason },
        error: { code: "CUSTODY_EXECUTION_REFUSED", message },
      })
    );
    expect(screen.getByText(reason)).toBeDefined();
    expect(screen.getByText(message)).toBeDefined();
  });

  it("dates when its provider can pay it, once, beside its word", () => {
    const queued = testPendingWithdrawal({}, "solver_queue");
    const { result } = queued;
    if (!result) throw new Error("Missing result");
    const withdrawalRequest = {
      status: "pending",
      paymentCanStartAt: "2026-11-18T00:00:00Z",
      sharesRecoverableAfter: "2026-11-25T00:00:00Z",
    } as const;
    reviewOf({ ...queued, result: { ...result, withdrawalRequest } });
    expect(screen.getByText("paymentCanStart")).toBeDefined();
    // Its route row names the route, not the wait again.
    expect(screen.getByText("route").nextElementSibling?.textContent).toBe("solver_queue");
  });

  it("names no route for an instant exit under way", () => {
    const instant = routedWithdrawal();
    render(<EarnOperationReview operation={{ ...instant, status: "submitted" }} canAct />);
    expect(screen.getByText("withdrawing")).toBeDefined();
    expect(screen.queryByText("route")).toBeNull();
  });

  it("says when SDP is checking a closed withdrawal's outcome", () => {
    const withdrawal = testUnpaidWithdrawal();
    const request = withdrawal.result?.withdrawalRequest;
    if (!request) throw new Error("Missing withdrawal request");
    request.status = "closed_or_unknown";
    reviewOf({ ...withdrawal, canCancel: false });
    expect(screen.getByText("checkingOutcome")).toBeDefined();
    expect(screen.queryByText("withdrawalPending")).toBeNull();
  });

  it.each([
    ["a redemption", testPendingWithdrawal()],
    ["a request that ended unpaid", testUnpaidWithdrawal()],
  ])("links %s to where it is cancelled, and closes on the way", (_, withdrawal) => {
    const onClose = vi.fn();
    reviewOf(withdrawal, { onClose });
    const cancel = screen.getByRole("link", { name: "cancelWithdrawal" });
    expect(cancel.getAttribute("href")).toContain("/earn/strategy?cancel=withdrawal-1");
    // The dialog cancels nothing itself: that is reviewed on the strategy's page.
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
    cancel.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it.each<[string, Operation, boolean]>([
    ["before a queued request expires", testPendingWithdrawal({}, "solver_queue"), true],
    ["for a provider order", testPendingWithdrawal({}, "provider_order"), true],
    [
      "once it is being cancelled",
      testPendingWithdrawal({ canCancel: false, cancelRequestedAt: "2026-11-12T00:06:00Z" }),
      true,
    ],
    ["to a member who cannot write", testPendingWithdrawal(), false],
    ["once it ended", testPendingWithdrawal({ status: "completed", canCancel: false }), true],
  ])("offers no Cancel withdrawal %s", (_, withdrawal, canAct) => {
    reviewOf(withdrawal, { canAct });
    expect(screen.queryByRole("link", { name: "cancelWithdrawal" })).toBeNull();
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
  });

  it("reviews a cancellation as its withdrawal, Cancelling, with only what comes back", () => {
    reviewOf(testCancellation(testUnpaidWithdrawal()));
    const dialog = within(screen.getByRole("dialog", { name: "withdrawal" }));
    expect(dialog.getByText("cancelling")).toBeDefined();
    expect(dialog.getByText("youGetBack")).toBeDefined();
    expect(dialog.getByText("95.00 shareUnit")).toBeDefined();
    // It pays nothing, and its shares already say what comes back.
    for (const label of ["route", "amount", "estimate", "minimumReceived", "solver_queue"])
      expect(dialog.queryByText(label)).toBeNull();
    cleanup();
    // A redemption's states no amount, since no one knows it ahead, so its line says it.
    reviewOf(testCancellation(testPendingWithdrawal()));
    expect(screen.getByText("operator_redemption")).toBeDefined();
    expect(screen.queryByText("youGetBack")).toBeNull();
  });

  it.each<[string, Partial<Operation>]>([
    ["nothing is sent", { status: "prepared", nextAction: { type: "submit" } }],
    ["its approval is pending", { status: "awaiting_signature" }],
  ])("stops a cancellation while %s, which keeps the withdrawal", async (_, changes) => {
    const cancellation = testCancellation(testPendingWithdrawal(), { ...changes, canCancel: true });
    mocks.cancel.mockResolvedValue({ ...cancellation, status: "cancelled", nextAction: null });
    reviewOf(cancellation);
    // "Cancel" beside a cancellation could mean either of the two.
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
    const keep = screen.getByRole("button", { name: "keepWithdrawal" });
    await act(async () => fireEvent.click(keep));
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("cancel-withdrawal-1", expect.any(String));
  });

  it("says where the shares are when a finished cancellation states no amount", () => {
    render(
      <EarnOperationReview
        operation={testCancellation(testUnpaidWithdrawal(), {
          status: "completed",
          nextAction: null,
        })}
        canAct
      />
    );
    expect(screen.getByText("sharesReturned")).toBeDefined();
    expect(screen.queryByText("returned")).toBeNull();
    expect(screen.queryByText("delivered")).toBeNull();
  });
});
