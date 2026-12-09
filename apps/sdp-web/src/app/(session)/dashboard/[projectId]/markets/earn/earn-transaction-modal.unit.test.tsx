// @vitest-environment jsdom

import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import {
  OPERATION_NETWORK_FEE_KIND,
  type Operation,
  type OperationOption,
} from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import { stubResizeObserver } from "@/test/resize-observer";
import * as fundingWallets from "./earn-funding-wallets";
import {
  EarnOperationReview,
  EarnOperationReviewModal,
  EarnTransactionModal,
} from "./earn-transaction-modal";
import type { StrategyForDetails } from "./strategy-details-sections";

const mocks = vi.hoisted(() => ({
  deposit: vi.fn(),
  depositEligibility: vi.fn(),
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
const workspace = vi.hoisted(() => ({
  selectedProjectId: "project",
  flags: { custody: true },
  dashboardAccess: { capabilities: { canManageCustody: true } },
}));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => workspace,
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/use-modal-focus", () => ({ useModalFocus: () => ({ current: null }) }));
vi.mock("@/lib/earn-operations", () => ({
  isEarnOperationTerminal: (operation: Operation) =>
    ["completed", "failed", "cancelled"].includes(operation.status),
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

/** A schema-complete funding wallet: only `id` and `label` matter to these tests. */
function fundingWallet(id: string, label: string): fundingWallets.EarnFundingWallet {
  return {
    id,
    walletId: `provider-${id}`,
    publicKey: `Pubkey${id.toUpperCase()}1111111111111111111111111111111111`,
    label,
    purpose: null,
    status: "active",
    isRuntimeExecutionAllowed: true,
    balances: [],
  };
}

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
// A vault reporting holdings, so the deposit dialog offers its details.
const strategy: StrategyForDetails & Pick<EarnCoreStrategy, "capabilities"> = {
  ...earnStrategyParticipation("provider"),
  id: "strategy",
  name: "Strategy",
  provider: "provider",
  providerReference: "vault",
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
  capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
  composition: {
    asOf: "2026-11-18T12:00:00Z",
    fetchedAt: "2026-11-18T12:00:00Z",
    allocations: [{ reserve: "pool", marketName: "Main pool", actualPct: "100" }],
    unallocated: { pct: "0" },
  },
};

function intermediatePosition(withdrawableAmount: string): EarnVaultPosition {
  return {
    id: "position",
    provider: "hastra",
    providerReference: "strategy",
    label: "Treasury holding",
    custodyWalletId: "wallet",
    tokenMint: "usdc",
    shareMint: "shares",
    feeSponsored: false,
    createdAt: "2026-11-18T00:00:00Z",
    closedAt: null,
    shares: "0",
    parIntermediate: {
      mint: "intermediate",
      amount: withdrawableAmount,
      withdrawableAmount,
      tokenValue: withdrawableAmount,
    },
  };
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
  vi.spyOn(earnDashboardClient, "deposit").mockImplementation(mocks.deposit);
  vi.spyOn(earnDashboardClient, "depositEligibility").mockImplementation(mocks.depositEligibility);
  vi.spyOn(earnDashboardClient, "withdraw").mockImplementation(mocks.withdraw);
  vi.spyOn(earnDashboardClient, "submit").mockImplementation(mocks.submit);
  vi.spyOn(earnDashboardClient, "cancel").mockImplementation(mocks.cancel);
  vi.spyOn(earnDashboardClient, "refresh").mockImplementation(mocks.refresh);
  sessionStorage.clear();
  workspace.dashboardAccess.capabilities.canManageCustody = true;
  resetIdempotencyKeyStoresForTests();
  // Wallet inventory enters through the hook's real interface, spied on the
  // module instance (Tests — Module mocking reserves `vi.mock` for
  // single-valued ambient inputs); `walletDisplayName` stays the real thing.
  vi.spyOn(fundingWallets, "useEarnFundingWallets").mockReturnValue({
    wallets: [fundingWallet("wallet", "Treasury"), fundingWallet("reserve", "Reserve")],
    error: undefined,
    isLoading: false,
    refresh: () => undefined,
    refreshBalances: async () => undefined,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Earn operation review", () => {
  function renderWisdomTree() {
    const cache = new Map();
    return render(
      <SWRConfig value={{ provider: () => cache }}>
        <EarnTransactionModal
          kind="deposit"
          // The preflight runs because discovery reported the capability, not
          // because of the provider's name.
          strategy={{
            ...strategy,
            provider: "wisdomtree",
            capabilities: {
              deposit: true,
              withdraw: true,
              depositEligibilityOnboarding: {
                label: "WisdomTree Connect",
                url: "https://www.wisdomtreeconnect.com",
              },
            },
          }}
          onClose={vi.fn()}
        />
      </SWRConfig>
    );
  }

  it("blocks WisdomTree preparation while checking and when unapproved, and allows an explicit recheck", async () => {
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    mocks.depositEligibility.mockReturnValueOnce(pending.promise);
    renderWisdomTree();
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("eligibilityChecking");
    const form = screen.getByLabelText("amount").closest("form");
    if (!form) throw new Error("Expected deposit form");
    await act(async () => fireEvent.submit(form));
    expect(mocks.deposit).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ eligible: false }));
    expect(screen.getByRole("status").textContent).toBe("eligibilityNotApproved");
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(true);
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true });
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "eligibilityRetry" }))
    );
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(false);
    mocks.deposit.mockResolvedValueOnce(operation());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.deposit).toHaveBeenCalledOnce();
  });

  it("renders the issuer's own onboarding destination from the strategy's capability data", async () => {
    const cache = new Map();
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: false });
    render(
      <SWRConfig value={{ provider: () => cache }}>
        <EarnTransactionModal
          kind="deposit"
          strategy={{
            ...strategy,
            provider: "wisdomtree",
            capabilities: {
              deposit: true,
              withdraw: true,
              // Provider data, not a dashboard provider table: the dialog
              // links whatever destination the strategy row publishes.
              depositEligibilityOnboarding: {
                label: "WisdomTree Connect",
                url: "https://www.wisdomtreeconnect.com",
              },
            },
          }}
          onClose={vi.fn()}
        />
      </SWRConfig>
    );
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe("eligibilityNotApproved");
    const link = screen.getByRole("link", { name: "eligibilityOnboarding" });
    expect(link.getAttribute("href")).toBe("https://www.wisdomtreeconnect.com");
  });

  it("drops the first wallet's approval immediately on switching and fails closed on an outage", async () => {
    const user = userEvent.setup();
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true });
    renderWisdomTree();
    await act(async () => {});
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(false);
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    mocks.depositEligibility.mockReturnValueOnce(pending.promise);
    await user.click(screen.getByRole("combobox", { name: "wallet" }));
    await user.click(await screen.findByRole("option", { name: "Reserve" }));
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(true);
    expect(mocks.depositEligibility).toHaveBeenLastCalledWith({
      strategyId: strategy.id,
      walletId: "reserve",
    });
    await act(async () => pending.reject(new Error("RPC unavailable")));
    expect(screen.getByRole("status").textContent).toBe("eligibilityUnavailable");
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(true);
    mocks.depositEligibility.mockRejectedValueOnce(new Error("Still unavailable"));
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "eligibilityRetry" }))
    );
    expect(screen.getByRole("status").textContent).toBe("eligibilityUnavailable");
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(true);
    expect(mocks.deposit).not.toHaveBeenCalled();
  });

  it("visits vault details in the same dialog and keeps the deposit draft when returning", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "deposit" });
    await user.click(screen.getByRole("combobox", { name: "wallet" }));
    await user.click(await screen.findByRole("option", { name: "Reserve" }));
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "123.45" } });
    fireEvent.change(screen.getByLabelText("slippage"), { target: { value: "75" } });
    await user.click(screen.getByRole("button", { name: "show" }));
    expect(screen.getAllByRole("dialog")).toEqual([dialog]);
    expect(screen.getByRole("tabpanel", { name: "composition" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "amount" })).toBeNull();
    await user.click(screen.getByRole("tab", { name: "liquidity" }));
    await user.click(screen.getByText("backToDeposit"));
    expect(screen.getByRole("dialog", { name: "deposit" })).toBe(dialog);
    expect(screen.getByRole("textbox", { name: "amount" }).getAttribute("value")).toBe("123.45");
    expect(screen.getByRole("textbox", { name: "slippage" }).getAttribute("value")).toBe("75");
    expect(screen.getByRole("combobox", { name: "wallet" }).textContent).toContain("Reserve");
    await user.click(screen.getByRole("button", { name: "show" }));
    expect(screen.getByRole("tabpanel", { name: "liquidity" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "deposit" })).toBe(dialog);
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.deposit).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("preserves a prepared deposit and its submission error across a visit to details", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(operation());
    mocks.submit.mockRejectedValue(new Error("Submission response unknown"));
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    await user.click(screen.getByRole("button", { name: "review" }));
    await user.click(await screen.findByRole("button", { name: "submit" }));
    await screen.findByText("Submission response unknown");
    await user.click(screen.getByRole("button", { name: "show" }));
    await user.click(screen.getByText("backToDeposit"));
    expect(screen.getByText("Submission response unknown")).toBeTruthy();
    expect(screen.getByRole("button", { name: "submit" })).toBeTruthy();
    expect(mocks.deposit).toHaveBeenCalledOnce();
    expect(mocks.submit).toHaveBeenCalledOnce();
  });

  it("offers the routes still open when SDP's own pick can't be built", async () => {
    mocks.withdraw.mockRejectedValueOnce(
      new EarnApiError(400, "BAD_REQUEST", "The vault can't pay this withdrawal now", undefined, {
        reason: "withdrawal_route_unavailable",
        route: "direct",
        routes: ["solver_queue"],
      })
    );
    mocks.withdraw.mockResolvedValueOnce(operation({ kind: "earn.withdraw" }));
    render(
      <EarnTransactionModal
        kind="withdraw"
        position={escrowedPosition}
        defaultWithdrawAll
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(screen.getByText("The vault can't pay this withdrawal now")).toBeDefined();
    // The open routes become buttons; SDP's refused pick isn't offered again.
    const offered = within(screen.getByRole("group", { name: "openRoutesLead" }));
    expect(offered.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "solver_queue",
    ]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "solver_queue" })));
    expect(mocks.withdraw).toHaveBeenCalledTimes(2);
    expect(mocks.withdraw.mock.calls[0]?.[0]).not.toHaveProperty("route");
    expect(mocks.withdraw.mock.calls[1]?.[0]).toEqual({
      positionId: "position",
      amount: { kind: "all" },
      slippageBps: 50,
      route: "solver_queue",
    });
    // A named route is a different request, so it never reuses the refused one's key.
    expect(mocks.withdraw.mock.calls[1]?.[1]).not.toBe(mocks.withdraw.mock.calls[0]?.[1]);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps an intermediate-All body and key through live balance changes and remounts", async () => {
    mocks.withdraw.mockRejectedValue(new Error("Response outcome unknown"));
    const view = render(
      <EarnTransactionModal
        kind="withdraw"
        intermediate
        position={intermediatePosition("10")}
        onClose={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "3" } });
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "withdrawAll" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw.mock.calls[0]?.[0].amount).toEqual({
      kind: "intermediate",
      mint: "intermediate",
      value: "10",
    });
    view.rerender(
      <EarnTransactionModal
        kind="withdraw"
        intermediate
        position={intermediatePosition("12")}
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw.mock.calls[1]).toEqual(mocks.withdraw.mock.calls[0]);
    view.unmount();
    resetIdempotencyKeyStoresForTests();
    render(
      <EarnTransactionModal
        kind="withdraw"
        intermediate
        position={intermediatePosition("14")}
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "withdrawAll" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw.mock.calls[2]).toEqual(mocks.withdraw.mock.calls[0]);
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "customAmount" })));
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "5" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw.mock.calls[3]?.[0].amount.value).toBe("5");
    expect(mocks.withdraw.mock.calls[3]?.[1]).not.toBe(mocks.withdraw.mock.calls[0]?.[1]);
  });

  it("does not rebuild a corrupted retained preparation", async () => {
    mocks.withdraw.mockRejectedValue(new Error("Response outcome unknown"));
    render(
      <EarnTransactionModal
        kind="withdraw"
        intermediate
        position={intermediatePosition("10")}
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "withdrawAll" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    const stored = sessionStorage.getItem("sdp:earn:core-actions:v1");
    expect(stored).not.toBeNull();
    const entries = JSON.parse(stored ?? "[]") as Array<{ id: string; value: string }>;
    for (const entry of entries) entry.value = "corrupted";
    sessionStorage.setItem("sdp:earn:core-actions:v1", JSON.stringify(entries));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/saved preparation is unavailable/)).toBeDefined();
  });

  it("retires the saved preparation body only after a successful response", async () => {
    mocks.withdraw.mockResolvedValue(operation());
    const view = render(
      <EarnTransactionModal
        kind="withdraw"
        intermediate
        position={intermediatePosition("10")}
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "withdrawAll" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    view.unmount();
    render(
      <EarnTransactionModal
        kind="withdraw"
        intermediate
        position={intermediatePosition("12")}
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "withdrawAll" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw.mock.calls[1]?.[0].amount.value).toBe("12");
    expect(mocks.withdraw.mock.calls[1]?.[1]).not.toBe(mocks.withdraw.mock.calls[0]?.[1]);
  });

  it("opens a recovery exit with All selected and reaches the API's recovery route", async () => {
    const choice = operation({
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
            id: "recover_expired_escrow:request",
            label: "Recover expired escrowed shares",
            settlement: "instant",
            estimatedSeconds: null,
            mechanism: "recover_expired_escrow",
            amount: { mint: "shares", value: "10" },
            minimum: { mint: "shares", value: "10" },
          },
        ],
      },
    });
    mocks.withdraw.mockResolvedValue(choice);
    mocks.refresh.mockResolvedValue(
      operation({ ...choice, actionId: "recovery", version: 2, nextAction: { type: "submit" } })
    );
    render(
      <EarnTransactionModal
        kind="withdraw"
        position={escrowedPosition}
        defaultWithdrawAll
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByLabelText("amount")).toBeNull();
    expect(screen.getByRole("radio", { name: "withdrawAll" })).toHaveProperty("checked", true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "all" }, slippageBps: 50 },
      expect.any(String)
    );
    const user = userEvent.setup();
    // A recovery pays nothing, so it waits as an explicit choice even when it's the only route.
    expect(screen.getByRole("group", { name: "chooseRoute" })).toBeDefined();
    await user.click(screen.getByRole("button", { name: /^recover_expired_escrow/ }));
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1, optionId: "recover_expired_escrow:request" },
      expect.any(String)
    );
    expect(await screen.findByRole("button", { name: "submit" })).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("shows the API's refusal when nothing is recoverable yet, and retries the same request", async () => {
    mocks.withdraw.mockRejectedValue(
      new Error("No supported withdrawal route is currently available")
    );
    render(
      <EarnTransactionModal
        kind="withdraw"
        position={escrowedPosition}
        defaultWithdrawAll
        onClose={vi.fn()}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(screen.getByText("No supported withdrawal route is currently available")).toBeDefined();
    // The API stores no 400, so the same key prepares afresh once the escrow expires.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw).toHaveBeenCalledTimes(2);
    expect(mocks.withdraw.mock.calls[1]).toEqual(mocks.withdraw.mock.calls[0]);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("rejects slippage beyond the API limit before preparing a transaction", async () => {
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("slippage"), { target: { value: "501" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(screen.getByText("invalidSlippage")).toBeDefined();
    expect(mocks.deposit).not.toHaveBeenCalled();
  });

  it("names a missing amount before an invalid slippage, and prepares nothing", async () => {
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("slippage"), { target: { value: "501" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(screen.getByText("positiveAmount")).toBeDefined();
    expect(screen.queryByText("invalidSlippage")).toBeNull();
    expect(mocks.deposit).not.toHaveBeenCalled();
  });

  it("says a project with no custody wallet has none, and where a manager makes one", () => {
    vi.spyOn(fundingWallets, "useEarnFundingWallets").mockReturnValue({
      wallets: [],
      error: undefined,
      isLoading: false,
      refresh: () => undefined,
      refreshBalances: async () => undefined,
    });
    const view = render(
      <EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />
    );
    expect(screen.getByText("walletsEmptyTitle")).toBeTruthy();
    expect(screen.getByRole("link", { name: "createWallet" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/wallets/setup"
    );
    expect(screen.getByRole("button", { name: "review" }).hasAttribute("disabled")).toBe(true);

    view.unmount();
    workspace.dashboardAccess.capabilities.canManageCustody = false;
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    expect(screen.getByText("walletsEmptyDescription")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "createWallet" })).toBeNull();
  });

  it("prepares a deposit from the first eligible wallet and the strategy's mint", async () => {
    mocks.deposit.mockResolvedValue(operation());
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("slippage"), { target: { value: "75" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      {
        strategyId: "strategy",
        source: { walletId: "wallet" },
        amount: { mint: "usdc", value: "10" },
        slippageBps: 75,
      },
      expect.any(String)
    );
  });

  it("prepares a Mainnet deposit in the chosen stablecoin and reviews the swap before signing", async () => {
    const usdc = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
    const amount = { mint: WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address, value: "10" };
    const prepared = operation({ environment: "production" });
    prepared.terms.inputAmount = amount;
    prepared.terms.swap = {
      quotedOutput: { mint: usdc, value: "9.99" },
      depositAmount: { mint: usdc, value: "9.98" },
    };
    mocks.deposit.mockResolvedValue(prepared);
    render(
      <EarnTransactionModal
        kind="deposit"
        strategy={{
          ...strategy,
          provider: "kamino",
          hostCluster: "mainnet-beta",
          depositMints: [usdc],
        }}
        onClose={vi.fn()}
      />
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "payWith" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["USDC", "USDG", "PYUSD", "USDT"]);
    await user.click(screen.getByRole("option", { name: "PYUSD" }));
    expect(screen.getByText("swapFundingNotice")).toBeDefined();
    expect(screen.getByLabelText<HTMLInputElement>("slippage").value).toBe("2");
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: amount.value } });
    await user.click(screen.getByRole("button", { name: "review" }));
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      { strategyId: strategy.id, source: { walletId: "wallet" }, amount, slippageBps: 2 },
      expect.any(String)
    );
    expect(await screen.findByText("10 PYUSD")).toBeDefined();
    expect(screen.getByText("9.99 USDC")).toBeDefined();
    expect(screen.getByText("9.98 USDC")).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each([
    { hostCluster: "devnet", provider: "kamino" },
    { hostCluster: "mainnet-beta", provider: "wisdomtree" },
  ] as const)(
    "offers direct funding for $provider on $hostCluster",
    async ({ hostCluster, provider }) => {
      const usdc = WELL_KNOWN_TOKENS.USDC.mints[hostCluster].address;
      render(
        <EarnTransactionModal
          kind="deposit"
          strategy={{ ...strategy, provider, hostCluster, depositMints: [usdc] }}
          onClose={vi.fn()}
        />
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: "payWith" }));
      const options = await screen.findAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual(["USDC"]);
      expect(screen.queryByText("swapFundingNotice")).toBeNull();
    }
  );

  it("withdraws All without reading the hidden custom amount", async () => {
    mocks.withdraw.mockResolvedValue(operation());
    render(<EarnTransactionModal kind="withdraw" position={escrowedPosition} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "not a number" } });
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "withdrawAll" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "all" }, slippageBps: 50 },
      expect.any(String)
    );
  });

  it("prepares a share-denominated withdrawal from the unit picker", async () => {
    mocks.withdraw.mockResolvedValue(operation());
    render(<EarnTransactionModal kind="withdraw" position={escrowedPosition} onClose={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "amountUnit" }));
    await user.click(await screen.findByRole("option", { name: "shares" }));
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "2.5" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "shares", value: "2.5" }, slippageBps: 50 },
      expect.any(String)
    );
  });

  it("locks the deposit's choices while its preparation is in flight", async () => {
    let finish: ((value: Operation) => void) | undefined;
    mocks.deposit.mockReturnValue(
      new Promise<Operation>((resolve) => {
        finish = resolve;
      })
    );
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    for (const label of ["wallet", "payWith", "amount", "slippage"]) {
      expect(screen.getByLabelText(label).hasAttribute("disabled")).toBe(true);
    }
    expect(screen.getByRole("button", { name: "show" }).hasAttribute("disabled")).toBe(true);
    await act(async () => finish?.(operation()));
    expect(screen.getByRole("button", { name: "show" }).hasAttribute("disabled")).toBe(false);
  });

  it("keeps the details trigger locked while the prepared action's request is in flight", async () => {
    mocks.deposit.mockResolvedValue(operation());
    let finish: ((value: Operation) => void) | undefined;
    mocks.submit.mockReturnValue(
      new Promise<Operation>((resolve) => {
        finish = resolve;
      })
    );
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "submit" })));
    expect(screen.getByRole("button", { name: "show" }).hasAttribute("disabled")).toBe(true);
    await act(async () =>
      finish?.(operation({ status: "queued", nextAction: { type: "wait", reason: "Queued" } }))
    );
    expect(screen.getByRole("button", { name: "show" }).hasAttribute("disabled")).toBe(false);
  });

  it("locks the withdrawal's unit and All choice while its preparation is in flight", async () => {
    let finish: ((value: Operation) => void) | undefined;
    mocks.withdraw.mockReturnValue(
      new Promise<Operation>((resolve) => {
        finish = resolve;
      })
    );
    render(<EarnTransactionModal kind="withdraw" position={escrowedPosition} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "2" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    const unit = screen.getByRole("combobox", { name: "amountUnit" });
    expect(unit.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("radio", { name: "withdrawAll" }).matches(":disabled")).toBe(true);
    await act(async () => finish?.(operation()));
  });

  it("lets the same withdrawal choice retry a failed preparation with the same key", async () => {
    mocks.refresh.mockRejectedValueOnce(new Error("Preparation unavailable"));
    mocks.refresh.mockResolvedValueOnce(operation({ actionId: "selected", version: 2 }));
    const choice = operation({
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
    render(<EarnOperationReview operation={choice} />);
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
    const choice = operation({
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
    const updated = vi.fn();
    const view = render(<EarnOperationReview operation={choice} onUpdated={updated} />);
    expect(screen.queryByRole("button", { name: "submit" })).toBeNull();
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
    view.rerender(<EarnOperationReview operation={prepared} onUpdated={updated} />);
    expect(screen.getByText("Standard withdrawal, approximately one hour.")).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.submit.mockResolvedValue(
      operation({ ...prepared, status: "queued", nextAction: { type: "wait", reason: "Queued" } })
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "submit" })));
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
    mocks.refresh.mockResolvedValue(
      operation({
        ...prepared,
        actionId: "queued-action",
        version: 2,
        terms: { ...prepared.terms, options: [queue, instant], selectedOptionId: "solver_queue" },
      })
    );
    const view = render(<EarnOperationReview operation={prepared} />);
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
    view.rerender(
      <EarnOperationReview
        operation={operation({
          ...prepared,
          actionId: "queued-action",
          version: 2,
          terms: { ...prepared.terms, options: [queue, instant], selectedOptionId: "solver_queue" },
        })}
      />
    );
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
    render(<EarnOperationReview operation={preparedOn(queue, queue.label)} />);
    expect(screen.getByText(queue.label)).toBeDefined();
    cleanup();
    render(<EarnOperationReview operation={preparedOn(release, consent)} />);
    expect(screen.getByText(consent)).toBeDefined();
    cleanup();
    // A current queue names only its route; its terms sit in the Route row.
    const current = {
      ...queue,
      label: "Queued withdrawal",
      discountBps: 25,
      fillWindowSeconds: 259200,
    };
    render(<EarnOperationReview operation={preparedOn(current, current.label)} />);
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
    const view = render(<EarnOperationReview operation={ownerHeld} />);
    expect(screen.queryByRole("button", { name: "otherRoutes" })).toBeNull();
    view.rerender(
      <EarnOperationReview
        operation={operation({
          ...ownerHeld,
          nextAction: { type: "submit" },
          terms: { ...terms, options: [instant] },
        })}
      />
    );
    expect(screen.getByText("direct · routePaysNow")).toBeDefined();
    expect(screen.queryByRole("button", { name: "otherRoutes" })).toBeNull();
  });

  it("prepares live terms before a separate submission confirmation", async () => {
    mocks.deposit.mockResolvedValue(operation());
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.deposit).toHaveBeenCalledTimes(1);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(screen.getByText("requested")).toBeDefined();
    mocks.submit.mockResolvedValue(
      operation({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "submit" })));
    expect(mocks.submit).toHaveBeenCalledWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
    expect(screen.getByText("Confirming")).toBeDefined();
  });

  it("refreshes the visible review once and submits only the replacement action", async () => {
    vi.useFakeTimers();
    try {
      const initial = operation();
      initial.terms.fees = [
        { kind: OPERATION_NETWORK_FEE_KIND.sponsored, mint: SOL_MINT, value: "0.000005001" },
      ];
      mocks.deposit.mockResolvedValue(initial);
      let finishRefresh: ((value: Operation) => void) | undefined;
      mocks.refresh.mockReturnValue(
        new Promise<Operation>((resolve) => {
          finishRefresh = resolve;
        })
      );
      render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
      fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
      expect(screen.getByText("0.000005001 SOL")).toBeDefined();
      expect(screen.getByText("sdpPaysNetworkFee")).toBeDefined();
      expect(screen.getByText("accountRentSeparate")).toBeDefined();

      fireEvent.click(screen.getByRole("button", { name: "show" }));
      expect(mocks.observeForeground).toHaveBeenLastCalledWith(true);
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      expect(mocks.refresh).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("backToDeposit"));
      await act(async () => vi.advanceTimersByTimeAsync(1));

      expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
        "operation",
        { actionId: "action", version: 1 },
        expect.any(String)
      );
      expect(screen.getByRole("button", { name: "submit" }).hasAttribute("disabled")).toBe(true);
      expect(screen.getByRole("button", { name: "show" }).hasAttribute("disabled")).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      expect(mocks.refresh).toHaveBeenCalledTimes(1);

      await act(async () =>
        finishRefresh?.(
          operation({
            actionId: "renewed",
            version: 2,
            terms: {
              ...initial.terms,
              fees: [
                { kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005021" },
              ],
            },
          })
        )
      );
      expect(screen.queryByText("0.000005001 SOL")).toBeNull();
      expect(screen.getByText("0.000005021 SOL")).toBeDefined();
      expect(screen.getByText("walletPaysNetworkFee")).toBeDefined();
      expect(screen.getByRole("button", { name: "show" }).hasAttribute("disabled")).toBe(false);
      mocks.submit.mockResolvedValue(
        operation({ actionId: "renewed", version: 2, status: "queued" })
      );
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "submit" })));
      expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
        "operation",
        { actionId: "renewed", version: 2 },
        expect.any(String)
      );
    } finally {
    }
  });

  it("leaves an expired review blocked and offers a retry after auto-refresh fails", async () => {
    vi.useFakeTimers();
    try {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      mocks.refresh.mockRejectedValueOnce(new Error("Could not refresh the withdrawal"));
      render(<EarnOperationReview operation={operation()} foreground reviewVisible />);
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      expect(mocks.refresh).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByText("Could not refresh the withdrawal")).toBeDefined();
      expect(screen.getByRole("button", { name: "submit" }).hasAttribute("disabled")).toBe(true);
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
    } finally {
    }
  });

  it("stops automatic refresh when the review closes", async () => {
    vi.useFakeTimers();
    try {
      const view = render(<EarnOperationReview operation={operation()} foreground reviewVisible />);
      view.unmount();
      await act(async () => vi.advanceTimersByTimeAsync(25_000));
      fireEvent(document, new Event("visibilitychange"));
      expect(mocks.refresh).not.toHaveBeenCalled();
    } finally {
    }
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
    const view = render(<EarnOperationReview operation={initial} onUpdated={updated} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "refreshTerms" })));
    view.rerender(
      <EarnOperationReview
        operation={operation({ actionId: "newer", version: 3 })}
        onUpdated={updated}
      />
    );
    await act(async () => finishPreparation?.(operation({ actionId: "stale", version: 2 })));
    expect(updated).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reviews the prepared transaction input in its own mint", () => {
    const step = operation();
    step.terms.inputAmount = {
      mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      value: "24.8",
    };
    step.terms.description = "Review the atomic swap and deposit.";
    render(<EarnOperationReview operation={step} />);
    expect(screen.getByText("stepInput")).toBeDefined();
    expect(screen.getByText("$24.80")).toBeDefined();
    expect(screen.getByText("Review the atomic swap and deposit.")).toBeDefined();
    expect(screen.queryByText("swapRemainder")).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("shows the amounts and token symbols for the swap and deposit before submission", () => {
    const step = operation();
    const usdc = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
    const pyusd = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
    step.terms.inputAmount = { mint: usdc, value: "100" };
    step.terms.swap = {
      quotedOutput: { mint: pyusd, value: "99.874531" },
      depositAmount: { mint: pyusd, value: "99.854556" },
    };
    render(<EarnOperationReview operation={step} />);
    expect(screen.getByText("100 USDC")).toBeDefined();
    expect(screen.getByText("quotedSwapOutput")).toBeDefined();
    expect(screen.getByText("99.874531 PYUSD")).toBeDefined();
    expect(screen.getByText("vaultDepositAmount")).toBeDefined();
    expect(screen.getByText("99.854556 PYUSD")).toBeDefined();
    expect(screen.getByText("swapRemainder")).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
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
      />
    );
    expect(screen.getByText("Sign in Fireblocks")).toBeDefined();
    expect(screen.queryByRole("button", { name: "submit" })).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("refreshes an explicitly replaceable action without submitting it", async () => {
    mocks.refresh.mockResolvedValue(operation({ actionId: "replacement", version: 2 }));
    render(<EarnOperationReview operation={operation({ nextAction: { type: "refresh" } })} />);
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
      />
    );
    expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it.each(["queued", "awaiting_signature", "submitted", "settling", "failed"] as const)(
    "never offers refreshed terms after a submission reaches %s",
    (status) => {
      render(
        <EarnOperationReview operation={operation({ status, nextAction: { type: "refresh" } })} />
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
      />
    );
    expect(screen.queryByRole("button", { name: "refreshTerms" })).toBeNull();
    expect(screen.queryByRole("button", { name: "submit" })).toBeNull();
  });

  it("retries cancellation of an unsubmitted preparation with its saved key", async () => {
    mocks.cancel.mockRejectedValueOnce(new Error("Lost response"));
    const cancelled = operation({ status: "cancelled", nextAction: null });
    mocks.cancel.mockResolvedValue(cancelled);
    const view = render(
      <EarnOperationReview operation={operation({ version: 2, canCancel: true })} />
    );
    const cancel = screen.getByRole("button", { name: "cancel" });
    await act(async () => fireEvent.click(cancel));
    await act(async () => fireEvent.click(cancel));
    const keys = mocks.cancel.mock.calls.map((call) => call[1]);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    view.rerender(<EarnOperationReview operation={cancelled} />);
    expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
  });

  it.each(["queued", "awaiting_signature", "submitted", "settling", "prepared"] as const)(
    "hides cancellation when SDP forbids it for a %s operation, including refreshed preparations",
    (status) => {
      render(
        <EarnOperationReview operation={operation({ status, version: 3, canCancel: false })} />
      );
      expect(screen.queryByRole("button", { name: "cancel" })).toBeNull();
      expect(mocks.cancel).not.toHaveBeenCalled();
    }
  );

  it("blocks preparation when its retry key cannot be saved", async () => {
    // Replace the storage boundary itself: Storage's prototype can belong to a
    // different jsdom realm under the current Node runtime.
    vi.spyOn(window, "sessionStorage", "get").mockReturnValue({
      length: 0,
      key: () => null,
      clear: () => {},
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new Error("Storage denied");
      },
    });
    render(<EarnTransactionModal kind="deposit" strategy={strategy} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("amount"), { target: { value: "10" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "review" })));
    expect(mocks.deposit).not.toHaveBeenCalled();
    expect(screen.getByText(/Enable browser storage/)).toBeDefined();
  });

  it("refuses submission of expired terms", () => {
    const expired = operation();
    expired.terms.expiresAt = "2000-01-01T00:00:00.000Z";
    render(<EarnOperationReview operation={expired} />);
    expect(screen.getByRole("button", { name: "submit" }).hasAttribute("disabled")).toBe(true);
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
    render(<EarnOperationReview operation={quoted} shareMint="shares" />);
    expect(screen.getByText("9.99 shareUnit")).toBeDefined();
    expect(screen.getByText(/^9\.5 /).textContent).not.toContain("share");
    cleanup();
    render(<EarnOperationReview operation={quoted} />);
    expect(screen.queryByText("9.99 shareUnit")).toBeNull();
    expect(screen.getByText(/^9\.99 /)).toBeDefined();
  });

  it("ends a finished operation with one exit: done when completed, close otherwise", () => {
    const onDone = vi.fn();
    render(
      <EarnOperationReview
        operation={operation({ status: "completed", nextAction: null })}
        onDone={onDone}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "done" }));
    expect(onDone).toHaveBeenCalledOnce();
    cleanup();
    render(
      <EarnOperationReview
        operation={operation({ status: "failed", nextAction: null })}
        onDone={onDone}
      />
    );
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    cleanup();
    render(
      <EarnOperationReview operation={operation({ status: "completed", nextAction: null })} />
    );
    expect(screen.queryByRole("button")).toBeNull();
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
      />
    );
    expect(screen.queryByText("continuesInActivity")).toBeNull();
  });

  it("animates only short SDP-side waits", () => {
    const view = render(
      <EarnOperationReview
        operation={operation({ status: "queued", nextAction: { type: "wait", reason: "Queued" } })}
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

  it("titles the review by its direction and names the holding it moves", () => {
    render(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal()}
        name="Treasury vault"
        shareMint={undefined}
        reviewVisible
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
        reviewVisible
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

  it("offers no recovery the workspace did not pass, and none once the movement ends", () => {
    const view = render(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal()}
        name="Treasury vault"
        shareMint={undefined}
        reviewVisible={false}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
    expect(screen.getByRole("button", { name: "close" })).toBeDefined();
    view.rerender(
      <EarnOperationReviewModal
        operation={escrowedWithdrawal({ status: "completed", nextAction: null })}
        name="Treasury vault"
        shareMint={undefined}
        reviewVisible
        onClose={vi.fn()}
        onRecover={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
    expect(screen.getByRole("button", { name: "done" })).toBeDefined();
  });
});
