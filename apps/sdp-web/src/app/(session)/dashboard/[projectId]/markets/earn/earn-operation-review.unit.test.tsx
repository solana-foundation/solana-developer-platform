// @vitest-environment jsdom

import type { EarnVaultPosition } from "@sdp/types/earn";
import {
  isTerminalOperationStatus,
  type Operation,
  type OperationOption,
} from "@sdp/types/operations";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import { stubResizeObserver } from "@/test/resize-observer";
import {
  EarnOperationReview,
  EarnOperationReviewModal,
  EarnWithdrawalRecoveryModal,
} from "./earn-operation-review";
import { earnQueryKeys } from "./earn-query-key";

const mocks = vi.hoisted(() => ({
  withdraw: vi.fn(),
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

/** A withdrawal of All waiting for the member to choose between an instant and a delayed route. */
function routeChoice(): Operation {
  return operation({
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
    nextAction: { type: "select_option" },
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
  vi.spyOn(earnDashboardClient, "withdraw").mockImplementation(mocks.withdraw);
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
    mocks.refresh.mockRejectedValueOnce(new Error("Preparation unavailable"));
    mocks.refresh.mockResolvedValueOnce(operation({ actionId: "selected", version: 2 }));
    render(<EarnOperationReview operation={routeChoice()} canAct />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Standard withdrawal/ }));
    expect(screen.getByText("Preparation unavailable")).toBeDefined();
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
    const choice = routeChoice();
    const updated = vi.fn();
    const view = render(<EarnOperationReview operation={choice} onUpdated={updated} canAct />);
    expect(screen.queryByText("providerFee")).toBeNull();
    expect(screen.queryByRole("button", { name: "confirmWithdrawal" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Standard withdrawal/ }));
    expect(mocks.refresh).toHaveBeenCalledWith(
      "operation",
      { actionId: "action", version: 1, optionId: "delayed" },
      expect.any(String)
    );
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^Standard withdrawal/ }).matches(":disabled")).toBe(
      true
    );
    const prepared = operation({
      ...choice,
      actionId: "selected-action",
      version: 2,
      nextAction: { type: "submit" },
      terms: {
        ...choice.terms,
        description: "Standard withdrawal, approximately one hour.",
        options: [],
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
      fireEvent.click(screen.getByRole("button", { name: "confirmWithdrawal" }))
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
    const release = {
      id: "release_current_redemption",
      label: "Release current pending redemption",
      settlement: "instant" as const,
      estimatedSeconds: null,
      mechanism: "release_current_redemption",
    };
    const consent = "Release the wallet's current pending redemption at execution.";
    const preparedOn = (option: OperationOption, description: string) =>
      operation({
        kind: "earn.withdraw",
        intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
        terms: {
          description,
          expiresAt: null,
          estimate: null,
          minimum: null,
          fees: null,
          options: [option],
          selectedOptionId: option.id,
        },
      });
    render(<EarnOperationReview operation={preparedOn(queue, queue.label)} canAct />);
    expect(screen.getByText(queue.label)).toBeDefined();
    cleanup();
    render(<EarnOperationReview operation={preparedOn(release, consent)} canAct />);
    expect(screen.getByText(consent)).toBeDefined();
    cleanup();
    // A current queue names only its route; its terms sit in the Route row.
    const current = {
      ...queue,
      label: "Queued withdrawal",
      discountBps: 25,
      fillWindowSeconds: 259200,
    };
    render(<EarnOperationReview operation={preparedOn(current, current.label)} canAct />);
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
    mocks.refresh.mockRejectedValueOnce(new Error("Could not refresh the withdrawal"));
    render(<EarnOperationReview operation={operation()} canAct />);
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    expect(mocks.refresh).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Could not refresh the withdrawal")).toBeDefined();
    expect(screen.getByRole("button", { name: "submitDeposit" }).hasAttribute("disabled")).toBe(
      true
    );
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
      expect(screen.getByText(paid === null ? "amountUnknown" : "6.999 USDC")).toBeDefined();
      expect(screen.queryByText("7.05 USDC")).toBeNull();
      expect(screen.queryByText("7.00 USDC")).toBeNull();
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
    expect(screen.getByText("stepInput")).toBeDefined();
    expect(screen.getByText("24.80 USDC")).toBeDefined();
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
    expect(screen.getByText("100.00 USDC")).toBeDefined();
    const labels = [...document.querySelectorAll("dt")].map((label) => label.textContent);
    expect(labels.slice(0, 3)).toEqual(["stepInput", "swap", "quotedRate"]);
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
    expect(screen.getByText("9.938 USDT")).toBeDefined();
    expect(screen.getByText("9.918 USDT")).toBeDefined();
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
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "cancel" })));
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
    expect(screen.queryByText("amountUnknown")).toBeNull();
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
    expect(screen.getByRole("button", { name: "submitDeposit" }).hasAttribute("disabled")).toBe(
      true
    );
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
    expect(screen.getByText("sharesForDeposit")).toBeDefined();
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

  it("ends a finished operation with one exit: done when completed, close otherwise", () => {
    const onDone = vi.fn();
    render(
      <EarnOperationReview
        operation={operation({ status: "completed", nextAction: null })}
        onDone={onDone}
        canAct
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "done" }));
    expect(onDone).toHaveBeenCalledOnce();
    cleanup();
    render(
      <EarnOperationReview
        operation={operation({ status: "failed", nextAction: null })}
        onDone={onDone}
        canAct
      />
    );
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    cleanup();
    render(
      <EarnOperationReview
        operation={operation({ status: "completed", nextAction: null })}
        canAct
      />
    );
    // Without a dialog to close, the review offers no exit; a row's (i) is not one.
    expect(screen.queryByRole("button", { name: /^(done|close)$/ })).toBeNull();
  });

  it("lets accepted work continue in activity, but not an undecided preparation", () => {
    const onDone = vi.fn();
    render(
      <EarnOperationReview
        operation={operation({
          status: "submitted",
          nextAction: { type: "wait", reason: "Confirming" },
        })}
        onDone={onDone}
        canAct
      />
    );
    expect(screen.getByText("continuesInActivity")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(onDone).toHaveBeenCalledOnce();
    cleanup();
    render(
      <EarnOperationReview
        operation={operation({
          nextAction: { type: "select_option" },
          terms: {
            expiresAt: null,
            estimate: null,
            minimum: null,
            fees: null,
            options: [
              {
                id: "direct",
                label: "Direct withdrawal",
                settlement: "instant",
                estimatedSeconds: null,
              },
            ],
          },
        })}
        onDone={onDone}
        canAct
      />
    );
    expect(screen.queryByText("continuesInActivity")).toBeNull();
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
    expect(screen.getByText("requested")).toBeDefined();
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
    view.rerender(<EarnOperationReview operation={routeChoice()} onDone={onDone} canAct={false} />);
    expect(screen.queryByRole("group", { name: "chooseRoute" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Standard withdrawal/ })).toBeNull();
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("animates only short SDP-side waits", () => {
    const view = render(
      <EarnOperationReview
        operation={operation({ status: "queued", nextAction: { type: "wait", reason: "Queued" } })}
        canAct
      />
    );
    expect(view.container.querySelector('[class*="earn-pending-halo"]')).not.toBeNull();
    expect(screen.getByText("Queued").className).toContain("earn-pending-breathe");
    cleanup();
    const settling = render(
      <EarnOperationReview
        operation={operation({
          status: "settling",
          nextAction: { type: "wait", reason: "Provider settlement" },
        })}
        canAct
      />
    );
    expect(settling.container.querySelector('[class*="earn-pending-halo"]')).toBeNull();
    expect(screen.getByText("Provider settlement").className).not.toContain("earn-pending");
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
        name="Treasury vault"
        shareMint={undefined}
        canAct
        onClose={vi.fn()}
      />
    );
    const dialog = screen.getByRole("dialog", { name: "withdraw" });
    expect(within(dialog).getByRole("heading", { name: "withdraw" })).toBeDefined();
    expect(within(dialog).getByText("Treasury vault")).toBeDefined();
    expect(within(dialog).getByText("Waiting for the provider request")).toBeDefined();
    // The open review joins the shared observation batch instead of reading on its own.
    expect(mocks.observeForeground).toHaveBeenLastCalledWith(true);
  });

  it.each<[string, Operation]>([
    ["while its provider request is open", escrowedWithdrawal()],
    [
      "after that request expired unfilled",
      escrowedWithdrawal({
        terms: {
          expiresAt: "2026-11-01T00:00:00.000Z",
          estimate: null,
          minimum: null,
          fees: null,
          options: [],
        },
      }),
    ],
  ])("offers Recovery options beside Close %s", (_, withdrawal) => {
    const onRecover = vi.fn();
    const onClose = vi.fn();
    render(
      <EarnOperationReviewModal
        operation={withdrawal}
        name="Treasury vault"
        shareMint={undefined}
        canAct
        onClose={onClose}
        onRecover={onRecover}
      />
    );
    expect(screen.getByText("continuesInActivity")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "recoveryOptions" }));
    expect(onRecover).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("offers no recovery the workspace did not pass, none to a viewer, and none once the movement ends", () => {
    const view = render(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal()}
        name="Treasury vault"
        shareMint={undefined}
        canAct
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    // A member who cannot write gets the review and Close, even where recovery was passed.
    view.rerender(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal()}
        name="Treasury vault"
        shareMint={undefined}
        canAct={false}
        onClose={vi.fn()}
        onRecover={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    view.rerender(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal({ status: "completed", nextAction: null })}
        name="Treasury vault"
        shareMint={undefined}
        canAct
        onClose={vi.fn()}
        onRecover={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
    expect(screen.getByRole("button", { name: "done" })).toBeDefined();
  });
});

describe("Earn withdrawal recovery dialog", () => {
  function renderRecovery(onClose = vi.fn()) {
    return render(
      <EarnWithdrawalRecoveryModal
        position={escrowedPosition}
        fromOperationId="escrowed"
        name="Treasury vault"
        provider="veda"
        shareMint="shares"
        onClose={onClose}
      />
    );
  }

  /** SDP's answer: the recovery beside the exit still open, waiting for the member to pick. */
  function recoveryChoice(): Operation {
    return operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
      },
      nextAction: { type: "select_option" },
      terms: {
        expiresAt: null,
        estimate: null,
        minimum: null,
        fees: null,
        options: [
          {
            id: "recover_expired_escrow:request",
            label: "Recover expired escrowed shares",
            settlement: "instant",
            estimatedSeconds: null,
            mechanism: "recover_expired_escrow",
            amount: { mint: "shares", value: "10" },
            minimum: { mint: "shares", value: "10" },
          },
          {
            id: "direct",
            label: "Instant withdrawal",
            settlement: "instant",
            estimatedSeconds: null,
            mechanism: "direct",
          },
        ],
      },
    });
  }

  it("does not claim a share return when the completed recovery lacks evidence", () => {
    const recovery = recoveryChoice();
    recovery.status = "completed";
    recovery.nextAction = null;
    recovery.terms.selectedOptionId = "recover_expired_escrow:request";
    render(<EarnOperationReview operation={recovery} canAct />);
    expect(screen.getByText("recoveryConfirmed")).toBeDefined();
    expect(screen.getByText("amountUnknown")).toBeDefined();
    expect(screen.queryByText("returned")).toBeNull();
    expect(screen.queryByText("delivered")).toBeNull();
  });

  it("prepares a withdrawal of All once, as it opens", async () => {
    const pending = Promise.withResolvers<Operation>();
    mocks.withdraw.mockReturnValue(pending.promise);
    const view = renderRecovery();
    await act(async () => {});
    expect(screen.getByText("preparing")).toBeDefined();
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      // A vault exit applies no minimum, so the request names no tolerance.
      { positionId: "position", amount: { kind: "all" } },
      expect.any(String)
    );
    // A re-render, as a feed poll causes, sends nothing more.
    view.rerender(
      <EarnWithdrawalRecoveryModal
        position={{ ...escrowedPosition }}
        fromOperationId="escrowed"
        name="Treasury vault"
        provider="veda"
        shareMint="shares"
        onClose={vi.fn()}
      />
    );
    await act(async () => {});
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(recoveryChoice()));
  });

  it("shows the review once SDP has prepared it, and moves nothing until a route is taken", async () => {
    mocks.withdraw.mockResolvedValue(recoveryChoice());
    renderRecovery();
    const routes = await screen.findByRole("group", { name: "chooseRoute" });
    expect(screen.queryByText("preparing")).toBeNull();
    expect(screen.getByText("prepared")).toBeDefined();
    expect(
      within(routes)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-pressed"))
    ).toEqual(["false", "false"]);
    mocks.refresh.mockResolvedValue(
      operation({
        ...recoveryChoice(),
        actionId: "recovery",
        version: 2,
        nextAction: { type: "submit" },
      })
    );
    const user = userEvent.setup();
    await user.click(within(routes).getByRole("button", { name: /^recover_expired_escrow/ }));
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1, optionId: "recover_expired_escrow:request" },
      expect.any(String)
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("names a refused route's reason and prepares again on a route still open", async () => {
    mocks.withdraw.mockRejectedValueOnce(
      new EarnApiError(400, "BAD_REQUEST", "The vault can't pay this withdrawal now", undefined, {
        reason: "withdrawal_route_unavailable",
        route: "direct",
        routes: ["solver_queue"],
      })
    );
    mocks.withdraw.mockResolvedValueOnce(recoveryChoice());
    const onClose = vi.fn();
    renderRecovery(onClose);
    expect(await screen.findByText("The vault can't pay this withdrawal now")).toBeDefined();
    const offered = within(screen.getByRole("group", { name: "openRoutesLead" }));
    expect(offered.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "solver_queue",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => fireEvent.click(offered.getByRole("button", { name: "solver_queue" })));
    expect(mocks.withdraw).toHaveBeenCalledTimes(2);
    expect(mocks.withdraw.mock.calls[1]?.[0]).toEqual({
      positionId: "position",
      amount: { kind: "all" },
      route: "solver_queue",
    });
    // A named route is a different request, so it never reuses the refused one's key.
    expect(mocks.withdraw.mock.calls[1]?.[1]).not.toBe(mocks.withdraw.mock.calls[0]?.[1]);
    expect(await screen.findByRole("group", { name: "chooseRoute" })).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
