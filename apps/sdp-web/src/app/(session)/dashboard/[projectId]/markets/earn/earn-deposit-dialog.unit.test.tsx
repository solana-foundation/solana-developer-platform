// @vitest-environment jsdom

import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { OPERATION_NETWORK_FEE_KIND, type Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import {
  stubFundingWallets,
  testFundingWallet,
  testTokenBalance,
} from "@/test/earn-funding-wallets";
import { stubResizeObserver } from "@/test/resize-observer";
import { earnVaultDepositOnlyEnvironment } from "./earn-deposit-availability";
import { EarnOperationReview, EarnTransactionModal } from "./earn-transaction-modal";
import * as depositConsent from "./use-earn-deposit-consent";

const mocks = vi.hoisted(() => ({ deposit: vi.fn(), submit: vi.fn() }));
const workspace = vi.hoisted(() => ({
  selectedProjectId: "project",
  sdpEnvironment: "sandbox" as "sandbox" | "production",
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
  useEarnOperation: (_id: string, initial: Operation) => ({
    operation: initial,
    refresh: async () => undefined,
    update: async () => undefined,
  }),
}));
stubResizeObserver();

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const PYUSD = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;

/** A Mainnet Kamino vault: deposits settle atomically, so other stablecoins swap in. */
const steakhouse: EarnStrategy & Pick<EarnCoreStrategy, "capabilities"> = {
  ...earnStrategyParticipation("kamino"),
  id: "strategy-steakhouse",
  name: "Steakhouse USDC",
  provider: "kamino",
  providerReference: "vault",
  sourceKind: "defi",
  depositMints: [USDC],
  apyType: "variable",
  liquidityTerm: "instant",
  status: "active",
  depositSlippage: { quoteRequired: true, defaultToleranceBps: 50 },
  withdrawalSlippage: null,
  hostCluster: "mainnet-beta",
  shareMint: "steakhouse-shares",
  fundable: true,
  feeSponsored: true,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
};

/** Holds USDC, and PYUSD in two rows the dialog adds up. */
const treasury = testFundingWallet("wallet", "Treasury", [
  testTokenBalance(USDC, "1234.5"),
  testTokenBalance(PYUSD, "200"),
  testTokenBalance(PYUSD, "50"),
]);
/** Holds only the strategy's own token. */
const reserve = testFundingWallet("reserve", "Reserve", [testTokenBalance(USDC, "40")]);

function renderDeposit(
  strategy: typeof steakhouse = steakhouse,
  { canImportFireblocks = false } = {}
) {
  return render(
    <EnglishTestI18n>
      <EarnTransactionModal
        kind="deposit"
        strategy={strategy}
        canImportFireblocks={canImportFireblocks}
        onClose={vi.fn()}
      />
    </EnglishTestI18n>
  );
}

/** The deposit Kamino prepares for 10 PYUSD: a Jupiter swap into USDC, then the vault deposit. */
function swapDeposit(): Operation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "prepared",
    environment: "production",
    intent: {
      kind: "earn.deposit",
      strategyId: steakhouse.id,
      source: { walletId: "wallet" },
      amount: { mint: PYUSD, value: "10" },
      slippageBps: 2,
    },
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: {
      expiresAt: null,
      inputAmount: { mint: PYUSD, value: "10" },
      swap: {
        quotedOutput: { mint: USDC, value: "9.99" },
        depositAmount: { mint: USDC, value: "9.98" },
      },
      estimate: { mint: "steakhouse-shares", value: "9.5" },
      minimum: { mint: "steakhouse-shares", value: "9.4" },
      fees: [{ kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005" }],
      options: [],
    },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-09T12:00:00.000Z",
    updatedAt: "2026-12-09T12:00:00.000Z",
  };
}

async function choose(user: ReturnType<typeof userEvent.setup>, field: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: field }));
  await user.click(await screen.findByRole("option", { name: option }));
}

function amountHint(): string | null {
  return document.getElementById("earn-core-amount-hint")?.textContent ?? null;
}

const review = () => screen.getByRole("button", { name: "Review" });
const tolerance = () => screen.getByRole("button", { name: /^Slippage tolerance/ });

beforeEach(() => {
  vi.spyOn(earnDashboardClient, "deposit").mockImplementation(mocks.deposit);
  vi.spyOn(earnDashboardClient, "submit").mockImplementation(mocks.submit);
  vi.spyOn(depositConsent, "useEarnDepositConsent").mockReturnValue({
    status: "ready",
    organization: "Acme",
    country: "the United States",
  });
  stubFundingWallets(treasury, reserve);
  workspace.sdpEnvironment = "sandbox";
  workspace.dashboardAccess.capabilities.canManageCustody = true;
  sessionStorage.clear();
  resetIdempotencyKeyStoresForTests();
  resetDashboardNavigation();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mocks.deposit.mockReset();
  mocks.submit.mockReset();
});

describe("Earn deposit dialog", () => {
  it("names the strategy in its title and what the wallet holds under the amount", () => {
    renderDeposit();
    expect(screen.getByRole("dialog", { name: "Deposit into Steakhouse USDC" })).toBeDefined();
    expect(screen.getByRole("combobox", { name: "From" }).textContent).toBe("Treasury");
    expect(screen.getByRole("combobox", { name: "Pay with" }).textContent).toBe("USDC");
    expect(amountHint()).toBe("1,234.5 USDC available");
  });

  it("fills Max with the chosen token's balance, its rows added up", async () => {
    const user = userEvent.setup();
    renderDeposit();
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(amount.value).toBe("1234.5");
    await choose(user, "Pay with", "PYUSD");
    expect(amountHint()).toBe("More than the 250 PYUSD in this wallet.");
    expect(review().hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(amount.value).toBe("250");
    expect(amountHint()).toBe("250 PYUSD available");
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("blocks more than the wallet holds and says how much it holds", async () => {
    const user = userEvent.setup();
    renderDeposit();
    const amount = screen.getByLabelText("Amount");
    await user.type(amount, "1234.51");
    expect(amountHint()).toBe("More than the 1,234.5 USDC in this wallet.");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(review().hasAttribute("disabled")).toBe(true);
    await user.keyboard("{Backspace}");
    expect(amountHint()).toBe("1,234.5 USDC available");
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("gates nothing on a balance that didn't load", async () => {
    const user = userEvent.setup();
    stubFundingWallets(testFundingWallet("wallet", "Treasury", undefined));
    renderDeposit();
    expect(amountHint()).toBe(
      "This wallet's balance didn't load. SDP checks it when it prepares the deposit."
    );
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
    await user.type(screen.getByLabelText("Amount"), "5000");
    expect(review().hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("combobox", { name: "Pay with" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["USDC", "USDG", "PYUSD", "USDT"]);
  });

  it("keeps a tolerance outside the allowed range open, unsendable and naming the range", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(swapDeposit());
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    expect(tolerance().textContent).toBe("0.5%");
    await user.click(tolerance());
    expect(screen.getByText("Allowed: 0% to 5%")).toBeDefined();
    await user.click(screen.getByRole("radio", { name: "Custom" }));
    const custom = screen.getByLabelText<HTMLInputElement>("Slippage tolerance, custom percentage");
    // Custom starts from the tolerance on screen.
    expect(custom.value).toBe("0.5");
    await user.clear(custom);
    await user.type(custom, "6");
    expect(screen.getByRole("alert").textContent).toBe("Enter a percentage from 0% to 5%.");
    expect(tolerance().textContent).toBe("Not set");
    expect(review().hasAttribute("disabled")).toBe(true);
    // A tolerance the API would refuse is never left behind a closed row.
    await user.click(tolerance());
    expect(tolerance().getAttribute("aria-expanded")).toBe("true");
    await user.clear(custom);
    await user.type(custom, "0.75");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(tolerance().textContent).toBe("0.75%");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slippageBps: 75 }),
      expect.any(String)
    );
  });

  it("retries a lost preparation as one request, whether 0.5% came from the preset or typed", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockRejectedValue(new Error("Response outcome unknown"));
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(await screen.findByText("Response outcome unknown")).toBeDefined();
    await user.click(tolerance());
    await user.click(screen.getByRole("radio", { name: "Custom" }));
    expect(
      screen.getByLabelText<HTMLInputElement>("Slippage tolerance, custom percentage").value
    ).toBe("0.5");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledTimes(2);
    expect(mocks.deposit.mock.calls[1]).toEqual(mocks.deposit.mock.calls[0]);
    expect(mocks.deposit.mock.calls[0]?.[0]).toMatchObject({ slippageBps: 50 });
  });

  it("says SDP pays the network fee only for a sponsored deposit that swaps nothing", async () => {
    const user = userEvent.setup();
    const view = renderDeposit();
    expect(screen.getByText("Paid by SDP")).toBeDefined();
    await choose(user, "Pay with", "PYUSD");
    expect(screen.queryByText("Paid by SDP")).toBeNull();
    expect(screen.getByText("Paid by the source wallet")).toBeDefined();
    view.unmount();
    renderDeposit({ ...steakhouse, feeSponsored: false });
    expect(screen.queryByText("Paid by SDP")).toBeNull();
    expect(screen.getByText("Paid by the source wallet")).toBeDefined();
  });

  it("falls back to the strategy's token and tolerance when the next wallet holds no swap source", async () => {
    const user = userEvent.setup();
    renderDeposit();
    await choose(user, "Pay with", "PYUSD");
    expect(
      screen.getByText("Jupiter swaps PYUSD to USDC in the deposit transaction.")
    ).toBeDefined();
    // A swap opens on Jupiter's default tolerance, not the vault's.
    expect(tolerance().textContent).toBe("0.02%");
    await choose(user, "From", "Reserve");
    expect(screen.getByRole("combobox", { name: "Pay with" }).textContent).toBe("USDC");
    expect(screen.queryByText(/Jupiter swaps/)).toBeNull();
    expect(tolerance().textContent).toBe("0.5%");
    expect(amountHint()).toBe("40 USDC available");
  });

  it("lists the ways to get another wallet under From and opens their pages", async () => {
    const user = userEvent.setup();
    renderDeposit(steakhouse, { canImportFireblocks: true });
    await user.click(screen.getByRole("combobox", { name: "From" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Treasury",
      "Reserve",
      "Create a wallet",
      "Import wallets from Fireblocks",
    ]);
    await user.click(screen.getByRole("option", { name: "Import wallets from Fireblocks" }));
    expect(dashboardRouter.push).toHaveBeenCalledExactlyOnceWith(
      "/dashboard/prj_test_sandbox/integrations/fireblocks/connections/new"
    );
    // Leaving for another page chooses no wallet.
    expect(screen.getByRole("combobox", { name: "From" }).textContent).toBe("Treasury");
    await choose(user, "From", "Create a wallet");
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(
      "/dashboard/prj_test_sandbox/wallets/setup"
    );
  });

  it("offers Import wallets from Fireblocks only where its page opens, and Create a wallet only to custody managers", async () => {
    const user = userEvent.setup();
    workspace.dashboardAccess.capabilities.canManageCustody = false;
    renderDeposit(steakhouse, { canImportFireblocks: false });
    await user.click(screen.getByRole("combobox", { name: "From" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Treasury", "Reserve"]);
  });

  it("warns before a mainnet-only strategy's first deposit in production", () => {
    expect(earnVaultDepositOnlyEnvironment("jupiter_lend")).toBe("production");
    workspace.sdpEnvironment = "production";
    const view = renderDeposit({ ...steakhouse, provider: "jupiter_lend", name: "Jupiter USDC" });
    expect(screen.getByText("No Sandbox rehearsal for this one")).toBeDefined();
    expect(
      screen.getByText("Jupiter USDC runs on mainnet only. Start with a small amount.")
    ).toBeDefined();
    view.unmount();
    // Kamino runs on both clusters, so Sandbox could rehearse it.
    renderDeposit();
    expect(screen.queryByText("No Sandbox rehearsal for this one")).toBeNull();
  });

  it("never submits money on Enter", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(swapDeposit());
    renderDeposit();
    // Enter in the details step prepares the review, which signs and moves nothing.
    await user.type(screen.getByLabelText("Amount"), "10{Enter}");
    expect(mocks.deposit).toHaveBeenCalledOnce();
    expect(await screen.findByRole("button", { name: "Deposit 10 PYUSD" })).toBeDefined();
    await user.keyboard("{Enter}");
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("Earn deposit review", () => {
  function renderReview(operation: Operation = swapDeposit()) {
    return render(
      <EnglishTestI18n>
        <EarnOperationReview
          operation={operation}
          shareMint="steakhouse-shares"
          strategy={{ name: steakhouse.name, provider: steakhouse.provider }}
        />
      </EnglishTestI18n>
    );
  }

  it("reads a swap as its route, with no swap fee row, and deposits under the consent line", async () => {
    renderReview();
    const labels = [...document.querySelectorAll("dt")].map((label) => label.textContent);
    expect(labels).toEqual([
      "This step spends",
      "Route",
      "You get",
      "Slippage tolerance",
      "Minimum shares received",
      "Solana network fee",
      "Account rent",
    ]);
    const route = [...document.querySelectorAll("ol > li")].map((step) => step.textContent);
    expect(route).toEqual([
      "Swap 10 PYUSD to 9.99 USDC on Jupiter",
      "Deposit 9.98 USDC into Steakhouse USDC",
    ]);
    expect(
      screen.getByText(
        "Kamino runs this strategy, not SDP. By depositing, Acme confirms it is based in the United States and may hold this product there."
      )
    ).toBeDefined();
    mocks.submit.mockResolvedValue({ ...swapDeposit(), status: "queued", nextAction: null });
    await act(async () => screen.getByRole("button", { name: "Deposit 10 PYUSD" }).click());
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
  });

  it("words the consent generally when SDP has no country, and holds the deposit while it reads", () => {
    const consent = vi.spyOn(depositConsent, "useEarnDepositConsent");
    consent.mockReturnValue({ status: "ready", organization: undefined, country: undefined });
    const view = renderReview();
    expect(
      screen.getByText(
        "Kamino runs this strategy, not SDP. By depositing, your organization confirms it is based in the country it gave SDP and may hold this product there."
      )
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Deposit 10 PYUSD" }).hasAttribute("disabled")).toBe(
      false
    );
    consent.mockReturnValue({ status: "loading" });
    view.rerender(
      <EnglishTestI18n>
        <EarnOperationReview
          operation={swapDeposit()}
          shareMint="steakhouse-shares"
          strategy={{ name: steakhouse.name, provider: steakhouse.provider }}
        />
      </EnglishTestI18n>
    );
    expect(screen.getByRole("button", { name: "Deposit 10 PYUSD" }).hasAttribute("disabled")).toBe(
      true
    );
    expect(screen.getByText(/runs this strategy/).getAttribute("aria-hidden")).toBe("true");
  });
});
