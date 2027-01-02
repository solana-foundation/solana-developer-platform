// @vitest-environment jsdom

import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { EARN_DEPOSIT_INELIGIBLE } from "@sdp/types/earn-deposit-eligibility";
import { OPERATION_NETWORK_FEE_KIND, type Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import * as earnOperations from "@/lib/earn-operations";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import {
  stubFundingWallets,
  testFundingWallet,
  testTokenBalance,
} from "@/test/earn-funding-wallets";
import { stubResizeObserver } from "@/test/resize-observer";
import { EarnDepositSection } from "./earn-deposit-section";
import { EarnEstimateRow, EarnOperationReviewModal } from "./earn-operation-review";
import {
  type EarnSubmission,
  earnSubmissionsForTest,
  resetEarnSubmissionsForTest,
} from "./earn-submissions";

const mocks = vi.hoisted(() => ({
  deposit: vi.fn(),
  depositEligibility: vi.fn(),
  submit: vi.fn(),
  refresh: vi.fn(),
  foreground: vi.fn<(foreground?: boolean) => void>(),
  onClose: vi.fn(),
  onPendingChange: vi.fn(),
}));
const workspace = vi.hoisted(() => ({
  selectedProjectId: "project",
  sdpEnvironment: "sandbox",
  flags: { custody: true },
  dashboardAccess: { capabilities: { canManageCustody: true } },
}));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => workspace,
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
stubResizeObserver();

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const PYUSD = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
const DEVNET_USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;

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

/** A Devnet vault whose builder takes no tolerance, paid in its own token only. */
const devnetVault: typeof steakhouse = {
  ...steakhouse,
  id: "strategy-devnet",
  name: "Devnet USDC",
  depositMints: [DEVNET_USDC],
  depositSlippage: null,
  hostCluster: "devnet",
  shareMint: "devnet-shares",
  feeSponsored: false,
};

/** A fund whose issuer clears each wallet before it may deposit. */
const wisdomTree: typeof steakhouse = {
  ...steakhouse,
  ...earnStrategyParticipation("wisdomtree"),
  id: "strategy-wisdomtree",
  name: "WisdomTree Fund",
  provider: "wisdomtree",
  depositSlippage: null,
  feeSponsored: false,
  capabilities: {
    deposit: true,
    withdraw: true,
    // Provider data, not a dashboard provider table: the section links whatever destination
    // the strategy row publishes.
    depositEligibilityOnboarding: {
      label: "WisdomTree Connect",
      url: "https://www.wisdomtreeconnect.com",
    },
  },
};

/** Holds USDC, and PYUSD in two rows the section adds up. */
const treasury = testFundingWallet("wallet", "Treasury", [
  testTokenBalance(USDC, "1234.5"),
  testTokenBalance(PYUSD, "200"),
  testTokenBalance(PYUSD, "50"),
]);
/** Holds only the strategy's own token. */
const reserve = testFundingWallet("reserve", "Reserve", [testTokenBalance(USDC, "40")]);

function deposit(strategy: typeof steakhouse, { canImportFireblocks = false } = {}) {
  return (
    <EnglishTestI18n>
      <EarnDepositSection
        strategy={strategy}
        canImportFireblocks={canImportFireblocks}
        onClose={mocks.onClose}
        onPendingChange={mocks.onPendingChange}
      />
    </EnglishTestI18n>
  );
}

function renderDeposit(
  strategy: typeof steakhouse = steakhouse,
  options: { canImportFireblocks?: boolean } = {}
) {
  const cache = new Map();
  return render(deposit(strategy, options), {
    wrapper: ({ children }) => <SWRConfig value={{ provider: () => cache }}>{children}</SWRConfig>,
  });
}

/** The deposit Kamino prepares for 10 USDC, paid in the vault's own token. */
function directDeposit(changes: Partial<Operation> = {}): Operation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "prepared",
    environment: "production",
    intent: {
      kind: "earn.deposit",
      strategyId: steakhouse.id,
      source: { walletId: "wallet" },
      amount: { mint: USDC, value: "10" },
      slippageBps: 50,
    },
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: {
      expiresAt: null,
      estimate: { mint: "steakhouse-shares", value: "9.5" },
      minimum: { mint: "steakhouse-shares", value: "9.4" },
      fees: [{ kind: OPERATION_NETWORK_FEE_KIND.sponsored, mint: SOL_MINT, value: "0.000005" }],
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
    ...changes,
  };
}

/** A Jupiter swap into USDC followed by a Kamino deposit. */
function swapDeposit({
  inputAmount = { mint: PYUSD, value: "10" },
  quotedOutput = "9.99",
  depositAmount = "9.98",
  slippageBps = 2,
}: {
  inputAmount?: NonNullable<Operation["terms"]["inputAmount"]>;
  quotedOutput?: string;
  depositAmount?: string;
  slippageBps?: number;
} = {}): Operation {
  return directDeposit({
    intent: {
      kind: "earn.deposit",
      strategyId: steakhouse.id,
      source: { walletId: "wallet" },
      amount: inputAmount,
      slippageBps,
    },
    terms: {
      expiresAt: null,
      inputAmount,
      swap: {
        quotedOutput: { mint: USDC, value: quotedOutput },
        depositAmount: { mint: USDC, value: depositAmount },
      },
      estimate: { mint: "steakhouse-shares", value: "9.5" },
      minimum: { mint: "steakhouse-shares", value: "9.4" },
      fees: [{ kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005" }],
      options: [],
    },
  });
}

async function choose(user: ReturnType<typeof userEvent.setup>, field: string, option: string) {
  await user.click(await screen.findByRole("combobox", { name: field }));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** The line under the amount, which the field says describes it. */
function amountHint(): string | null {
  const id = screen.getByLabelText("Amount").getAttribute("aria-describedby");
  return id === null ? null : (document.getElementById(id)?.textContent ?? null);
}

function depositForm(): HTMLFormElement {
  const form = screen.getByLabelText("Amount").closest("form");
  if (form === null) throw new Error("Expected the deposit form");
  return form;
}

/** What a submission says when its answer never comes: pressed again, it replays under its key. */
const UNCONFIRMED =
  "That may not have gone through. It’s safe to press again: it won’t be sent twice.";

const review = () => screen.getByRole("button", { name: "Review" });
const tolerance = () => screen.getByRole("button", { name: /^Slippage tolerance/ });
const eligibility = () => screen.getByRole("status").textContent;

beforeEach(() => {
  // The review shows the operation it was handed; the shared feed's reads are not under test.
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation(
    (_id, initial, _onUpdated, foreground) => {
      mocks.foreground(foreground);
      return {
        operation: initial,
        error: undefined,
        refresh: async () => undefined,
        update: async () => undefined,
      };
    }
  );
  vi.spyOn(earnDashboardClient, "deposit").mockImplementation(mocks.deposit);
  mocks.depositEligibility.mockImplementation(async ({ swapMints }: { swapMints?: string }) => ({
    eligible: true,
    swapMints: swapMints?.split(","),
  }));
  vi.spyOn(earnDashboardClient, "depositEligibility").mockImplementation(mocks.depositEligibility);
  vi.spyOn(earnDashboardClient, "submit").mockImplementation(mocks.submit);
  vi.spyOn(earnDashboardClient, "refresh").mockImplementation(mocks.refresh);
  stubFundingWallets(treasury, reserve);
  workspace.sdpEnvironment = "sandbox";
  workspace.dashboardAccess.capabilities.canManageCustody = true;
  sessionStorage.clear();
  resetIdempotencyKeyStoresForTests();
  resetDashboardNavigation();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
  resetEarnSubmissionsForTest();
});

/** The submission the section handed to its toast as it closed. */
function handedOff(): EarnSubmission {
  const [submission, ...others] = earnSubmissionsForTest();
  if (submission === undefined || others.length > 0) {
    throw new Error("Expected the section to hand one submission to its toast");
  }
  return submission;
}

describe("Earn deposit section", () => {
  it("names the strategy and checks routes only for spendable alternatives", async () => {
    renderDeposit();
    expect(screen.getByRole("region", { name: "Deposit into Steakhouse USDC" })).toBeDefined();
    expect(screen.getByRole("combobox", { name: "From" }).textContent).toBe("Treasury");
    expect((await screen.findByRole("combobox", { name: "Pay with" })).textContent).toBe("USDC");
    expect(mocks.depositEligibility).toHaveBeenCalledExactlyOnceWith({
      strategyId: steakhouse.id,
      walletId: "wallet",
      swapMints: PYUSD,
    });
    expect(amountHint()).toBe("$1,234.50 available");
    expect(screen.getByText("$")).toBeDefined();
  });

  it("fills Max with the chosen token's balance, its rows added up", async () => {
    const user = userEvent.setup();
    renderDeposit();
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(amount.value).toBe("1234.5");
    await choose(user, "Pay with", "PYUSD");
    expect(amountHint()).toBe("Enter $250.00 or less.");
    expect(review().hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(amount.value).toBe("250");
    expect(amountHint()).toBe("$250.00 available");
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("blocks more than the wallet holds and says how much it holds", async () => {
    const user = userEvent.setup();
    renderDeposit();
    const amount = screen.getByLabelText("Amount");
    await user.type(amount, "1234.51");
    expect(amountHint()).toBe("Enter $1,234.50 or less.");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(review().hasAttribute("disabled")).toBe(true);
    await user.keyboard("{Backspace}");
    expect(amountHint()).toBe("$1,234.50 available");
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("does not recommend a zero amount for an empty balance", () => {
    stubFundingWallets(testFundingWallet("wallet", "Treasury", []));
    renderDeposit();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "1" } });
    expect(amountHint()).toBe("No USDC available in this wallet.");
    expect(review().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
  });

  it("checks the wallet balance even with a long string of trailing zeros", async () => {
    renderDeposit();
    const amount = screen.getByLabelText("Amount");
    fireEvent.change(amount, { target: { value: `1234.51${"0".repeat(80)}` } });
    expect(review().hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.submit(depositForm()));
    expect(mocks.deposit).not.toHaveBeenCalled();

    fireEvent.change(amount, { target: { value: `1234.5${"0".repeat(80)}` } });
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("gates nothing on a balance that didn't load", async () => {
    const user = userEvent.setup();
    stubFundingWallets(testFundingWallet("wallet", "Treasury", undefined));
    renderDeposit();
    expect(amountHint()).toBe("Balance unavailable. We’ll check it at review.");
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
    await user.type(screen.getByLabelText("Amount"), "5000");
    expect(review().hasAttribute("disabled")).toBe(false);
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(mocks.depositEligibility).not.toHaveBeenCalled();
  });

  it("keeps direct review available when none of the wallet's tokens has a route", async () => {
    const pending = Promise.withResolvers<{ eligible: boolean; swapMints: string[] }>();
    mocks.depositEligibility.mockReturnValueOnce(pending.promise);
    renderDeposit();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(review().hasAttribute("disabled")).toBe(false);
    await act(async () => pending.resolve({ eligible: true, swapMints: [] }));
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(review().hasAttribute("disabled")).toBe(false);
    expect(mocks.deposit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "preserves the entered swap while rechecking balances (route remains %s)",
    async (available) => {
      const user = userEvent.setup();
      const wallet = (withPyusd: boolean) =>
        testFundingWallet("wallet", "Treasury", [
          testTokenBalance(USDC, "250"),
          testTokenBalance(USDT, "250"),
          ...(withPyusd ? [testTokenBalance(PYUSD, "250")] : []),
        ]);
      stubFundingWallets(wallet(false));
      const view = renderDeposit();
      await choose(user, "Pay with", "USDT");
      const amount = screen.getByLabelText<HTMLInputElement>("Amount");
      await user.type(amount, "100");

      const pending = Promise.withResolvers<{ eligible: boolean; swapMints: string[] }>();
      mocks.depositEligibility.mockReturnValueOnce(pending.promise);
      stubFundingWallets(wallet(true));
      view.rerender(deposit(steakhouse));
      expect(screen.getByLabelText("Pay with").textContent).toBe("USDT");
      expect(amount.value).toBe("100");
      expect(review().hasAttribute("disabled")).toBe(true);
      await act(async () => fireEvent.submit(depositForm()));
      expect(mocks.deposit).not.toHaveBeenCalled();

      await act(async () =>
        pending.resolve({ eligible: true, swapMints: available ? [USDT] : [] })
      );
      if (available) {
        expect(screen.getByLabelText("Pay with").textContent).toBe("USDT");
        expect(amount.value).toBe("100");
        expect(review().hasAttribute("disabled")).toBe(false);
        mocks.deposit.mockResolvedValue(swapDeposit({ inputAmount: { mint: USDT, value: "100" } }));
        await user.click(review());
        expect(mocks.deposit.mock.calls[0]?.[0]).toMatchObject({
          amount: { mint: USDT, value: "100" },
        });
      } else {
        expect(screen.queryByLabelText("Pay with")).toBeNull();
        expect(amount.value).toBe("");
      }
    }
  );

  it.each(["failed", "partial"] as const)(
    "keeps the swap amount through a %s eligibility poll",
    async (result) => {
      // Keep Base UI's shared animation frame scheduler on the real clock.
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date", "setTimeout", "clearTimeout"] });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      stubFundingWallets(
        testFundingWallet("wallet", "Treasury", [
          testTokenBalance(USDC, "6000"),
          testTokenBalance(USDT, "6000"),
          testTokenBalance(PYUSD, "6000"),
        ])
      );
      mocks.depositEligibility.mockResolvedValueOnce({ eligible: true, swapMints: [USDT, PYUSD] });
      if (result === "failed") {
        mocks.depositEligibility.mockRejectedValueOnce(new Error("Eligibility unavailable"));
      } else {
        mocks.depositEligibility.mockResolvedValueOnce({
          eligible: true,
          swapMints: [PYUSD],
          unverifiedSwapMints: [USDT],
        });
      }
      renderDeposit();
      await choose(user, "Pay with", "USDT");
      const amount = screen.getByLabelText<HTMLInputElement>("Amount");
      await user.type(amount, "5000");
      expect(review().hasAttribute("disabled")).toBe(false);

      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(mocks.depositEligibility).toHaveBeenCalledTimes(2);
      expect(screen.getByLabelText("Pay with").textContent).toBe("USDT");
      expect(amount.value).toBe("5000");
      expect(review().hasAttribute("disabled")).toBe(true);
      await act(async () => fireEvent.submit(depositForm()));
      expect(mocks.deposit).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(45_000));
      expect(screen.getByLabelText("Pay with").textContent).toBe("USDT");
      expect(amount.value).toBe("5000");
      expect(review().hasAttribute("disabled")).toBe(false);
    }
  );

  it("clears the amount without losing the refusal when the full transaction cannot fit", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockRejectedValueOnce(
      new EarnApiError(400, "BAD_REQUEST", "Route too large", undefined, {
        reason: "atomic_swap_deposit_too_large",
      })
    );
    renderDeposit();
    await choose(user, "Pay with", "PYUSD");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(await screen.findByText("Route too large")).toBeDefined();
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("");
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("explains excess digits on paste and accepts extra trailing zeros", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockRejectedValue(new Error("Try again."));
    renderDeposit();
    const input = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(input, "10");
    input.select();
    await user.paste("0.1234567");
    expect(input.value).toBe("0.1234567");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(amountHint()).toBe("Use up to 6 decimal places.");
    expect(review().hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.submit(depositForm()));
    expect(mocks.deposit).not.toHaveBeenCalled();
    await user.keyboard("{Backspace}0");
    expect(input.value).toBe("0.1234560");
    expect(review().hasAttribute("disabled")).toBe(false);
    await user.click(review());
    expect(mocks.deposit.mock.calls[0]?.[0]).toMatchObject({ amount: { value: "0.123456" } });
  });

  it("uses the same amount and retry key for equivalent decimal inputs", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockRejectedValue(new Error("Try again."));
    renderDeposit();
    const amount = screen.getByLabelText("Amount");
    await user.type(amount, " 2. ");
    await user.click(review());
    expect(mocks.deposit.mock.calls[0]?.[0]).toMatchObject({ amount: { value: "2" } });
    await user.clear(amount);
    await user.type(amount, "2.00");
    await user.click(review());
    expect(mocks.deposit.mock.calls[1]).toEqual(mocks.deposit.mock.calls[0]);
  });

  it.each([
    ["0", "Enter a number greater than zero."],
    ["1e2", "Enter a number greater than zero."],
    ["9".repeat(90), "Enter a smaller amount or use fewer decimal places."],
  ])("rejects %s at the field before storing a request", async (amount, message) => {
    renderDeposit();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: amount } });
    await act(async () => fireEvent.submit(depositForm()));
    expect(amountHint()).toBe(message);
    expect(mocks.deposit).not.toHaveBeenCalled();
  });

  it("names an amount left empty instead of preparing it", async () => {
    renderDeposit();
    await act(async () => fireEvent.submit(depositForm()));
    expect(amountHint()).toBe("Enter an amount");
    expect(document.activeElement).toBe(screen.getByLabelText("Amount"));
    expect(mocks.deposit).not.toHaveBeenCalled();
  });

  it("keeps a tolerance outside the allowed range open, unsendable and naming the range", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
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
    expect(await screen.findByText("Couldn’t complete that. Try again.")).toBeDefined();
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

  it("keeps fees out of the input step before and after a funding change", async () => {
    const user = userEvent.setup();
    renderDeposit();
    expect(screen.queryByText("Provider fee")).toBeNull();
    expect(screen.queryByText("Solana network fee")).toBeNull();
    await choose(user, "Pay with", "PYUSD");
    expect(screen.queryByText("Provider fee")).toBeNull();
    expect(screen.queryByText("Solana network fee")).toBeNull();
  });

  it.each(["0", "0.000004"])(
    "keeps a quoted provider fee of %s hidden beside sponsored network fees",
    async (fee) => {
      const user = userEvent.setup();
      const operation = directDeposit();
      operation.terms.providerFee = { mint: USDC, value: fee };
      mocks.deposit.mockResolvedValue(operation);
      renderDeposit();
      await user.type(screen.getByLabelText("Amount"), "10");
      await user.click(review());
      expect(await screen.findByText("Paid by SDP")).toBeDefined();
      expect(screen.queryByText("Provider fee")).toBeNull();
      expect(screen.queryByText("No fee")).toBeNull();
      expect(screen.getByText("0.000005 SOL")).toBeDefined();
      expect(screen.queryByText("Included in deposit")).toBeNull();
      await user.type(screen.getByLabelText("Amount"), "0");
      expect(screen.queryByText("No fee")).toBeNull();
    }
  );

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
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(screen.queryByText(/Jupiter swaps/)).toBeNull();
    expect(tolerance().textContent).toBe("0.5%");
    expect(amountHint()).toBe("$40.00 available");
  });

  it("drops an amount typed in a stablecoin the wallet stops holding, before Review sends it", async () => {
    const user = userEvent.setup();
    const { rerender } = renderDeposit();
    await choose(user, "Pay with", "PYUSD");
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(amount, "10");
    // A read without the PYUSD pays in USDC instead: 10 PYUSD is not 10 USDC.
    const spent = testFundingWallet("wallet", "Treasury", [testTokenBalance(USDC, "1234.5")]);
    stubFundingWallets(spent, reserve);
    rerender(deposit(steakhouse));
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(amount.value).toBe("");
    await act(async () => fireEvent.submit(depositForm()));
    expect(amountHint()).toBe("Enter an amount");
    expect(mocks.deposit).not.toHaveBeenCalled();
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

  it("says a project with no custody wallet has none, and where a manager makes one", () => {
    stubFundingWallets();
    const view = renderDeposit();
    expect(screen.getByText("No custody wallets yet")).toBeDefined();
    expect(screen.getByText("Create a wallet to deposit into a strategy.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Create wallet" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/wallets/setup"
    );
    expect(review().hasAttribute("disabled")).toBe(true);

    view.unmount();
    workspace.dashboardAccess.capabilities.canManageCustody = false;
    renderDeposit();
    expect(screen.getByText("Create a wallet to deposit into a strategy.")).toBeDefined();
    expect(screen.queryByRole("link", { name: "Create wallet" })).toBeNull();
  });

  it("prepares a deposit from the first eligible wallet in the strategy's own token", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit({ environment: "sandbox" }));
    stubFundingWallets(
      // A wallet SDP may not sign with is never offered.
      {
        ...testFundingWallet("cold", "Cold storage", [testTokenBalance(DEVNET_USDC, "500")]),
        isRuntimeExecutionAllowed: false,
      },
      testFundingWallet("wallet", "Treasury", [testTokenBalance(DEVNET_USDC, "1000")])
    );
    renderDeposit(devnetVault);
    expect(screen.getByRole("combobox", { name: "From" }).textContent).toBe("Treasury");
    // A builder that needs no floor takes no tolerance, so the section asks for none.
    expect(screen.queryByRole("button", { name: /^Slippage tolerance/ })).toBeNull();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      {
        strategyId: devnetVault.id,
        source: { walletId: "wallet" },
        amount: { mint: DEVNET_USDC, value: "10" },
      },
      expect.any(String)
    );
  });

  it("sends the strategy's default tolerance, or the preset chosen instead", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
    renderDeposit();
    expect(tolerance().textContent).toBe("0.5%");
    expect(tolerance().getAttribute("aria-expanded")).toBe("false");
    await user.click(tolerance());
    expect(tolerance().getAttribute("aria-expanded")).toBe("true");
    await user.click(screen.getByRole("radio", { name: "1%" }));
    expect(tolerance().textContent).toBe("1%");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slippageBps: 100 }),
      expect.any(String)
    );
  });

  it("keeps swap protection separate when the vault can't enforce a share minimum", async () => {
    const user = userEvent.setup();
    const swap = swapDeposit();
    mocks.deposit.mockResolvedValue({ ...swap, terms: { ...swap.terms, minimum: null } });
    renderDeposit({ ...steakhouse, depositSlippage: null });
    expect(screen.queryByText("Slippage tolerance")).toBeNull();
    await choose(user, "Pay with", "PYUSD");
    expect(tolerance().textContent).toBe("0.02%");
    const help = { name: /This only protects the Jupiter swap/ };
    expect(screen.getByRole("button", help)).toBeDefined();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.deposit.mock.calls[0]?.[0]).toMatchObject({ slippageBps: 2 });
    expect(await screen.findByRole("button", { name: "Confirm deposit" })).toBeDefined();
    expect(screen.queryByText("Minimum shares received")).toBeNull();
    expect(screen.getByRole("button", help)).toBeDefined();
  });

  it("reviews the documented USDT to USDC quote and vault deposit before signing", async () => {
    const user = userEvent.setup();
    const inputAmount = { mint: USDT, value: "100" };
    const prepared = swapDeposit({
      inputAmount,
      quotedOutput: "99.9097",
      depositAmount: "99.889719",
    });
    mocks.deposit.mockResolvedValue(prepared);
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true, swapMints: [USDT] });
    stubFundingWallets(
      testFundingWallet(
        "wallet",
        "Treasury",
        (["USDC", "USDG", "PYUSD", "USDT"] as const).map((symbol) =>
          testTokenBalance(WELL_KNOWN_TOKENS[symbol].mints["mainnet-beta"].address, "250")
        )
      )
    );
    const view = renderDeposit();
    await user.click(await screen.findByRole("combobox", { name: "Pay with" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["USDC", "USDT"]);
    await user.click(screen.getByRole("option", { name: "USDT" }));
    expect(
      screen.getByText("Jupiter swaps USDT to USDC in the deposit transaction.")
    ).toBeDefined();
    // A swap opens on Jupiter's default tolerance.
    expect(tolerance().textContent).toBe("0.02%");
    await user.type(screen.getByLabelText("Amount"), "100");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      {
        strategyId: steakhouse.id,
        source: { walletId: "wallet" },
        amount: inputAmount,
        slippageBps: 2,
      },
      expect.any(String)
    );
    // Both the in-place review and reopening the operation from Activity show the worked
    // example in Earn's Fees and rates guide: its rate and the amount set aside, never the
    // quoted output, which can exceed what enters the vault.
    async function expectQuote() {
      expect(await screen.findByText("USDT → USDC on Jupiter")).toBeDefined();
      expect(screen.getByText("1 USDT ≈ 0.999097 USDC")).toBeDefined();
      expect(screen.getByText("For $99.8897 USDC")).toBeDefined();
      expect(screen.queryByText(/99\.9097/)).toBeNull();
      expect(screen.getByRole("button", { name: "Confirm deposit" })).toBeDefined();
    }
    await expectQuote();
    view.unmount();
    render(
      <EnglishTestI18n>
        <EarnOperationReviewModal
          operation={prepared}
          rowId={prepared.id}
          name={steakhouse.name}
          provider={steakhouse.provider}
          shareMint={steakhouse.shareMint}
          canAct
          onClose={mocks.onClose}
        />
      </EnglishTestI18n>
    );
    await expectQuote();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each([
    { hostCluster: "devnet", provider: "kamino" },
    { hostCluster: "mainnet-beta", provider: "wisdomtree" },
  ] as const)(
    "offers direct funding for $provider on $hostCluster",
    ({ hostCluster, provider }) => {
      const usdc = WELL_KNOWN_TOKENS.USDC.mints[hostCluster].address;
      const pyusd = WELL_KNOWN_TOKENS.PYUSD.mints[hostCluster].address;
      stubFundingWallets(testFundingWallet("wallet", "Treasury", [testTokenBalance(pyusd, "20")]));
      renderDeposit({
        ...steakhouse,
        ...earnStrategyParticipation(provider),
        provider,
        hostCluster,
        depositMints: [usdc],
      });
      expect(screen.queryByLabelText("Pay with")).toBeNull();
      expect(mocks.depositEligibility).not.toHaveBeenCalled();
      expect(screen.queryByText(/Jupiter swaps/)).toBeNull();
    }
  );

  it("locks the deposit's choices while its preparation is in flight", async () => {
    const pending = Promise.withResolvers<Operation>();
    mocks.deposit.mockReturnValue(pending.promise);
    renderDeposit();
    await screen.findByLabelText("Pay with");
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    await act(async () => fireEvent.submit(depositForm()));
    for (const label of ["From", "Pay with"]) {
      expect(screen.getByLabelText(label).hasAttribute("disabled")).toBe(true);
    }
    // Read-only, not disabled: a browser would take the focus Enter was pressed with.
    expect(screen.getByLabelText<HTMLInputElement>("Amount").readOnly).toBe(true);
    expect(screen.getByLabelText("Amount").hasAttribute("disabled")).toBe(false);
    expect(tolerance().hasAttribute("disabled")).toBe(true);
    // Review spins in place, keeping its words.
    expect(screen.getByRole("button", { name: /^Review/ }).getAttribute("aria-busy")).toBe("true");
    await act(async () => pending.resolve(directDeposit()));
  });

  it.each([
    ["Review", review],
    ["Amount", () => screen.getByLabelText("Amount")],
  ] as const)(
    "never submits money on Enter, held on %s or pressed again",
    async (_from, control) => {
      const user = userEvent.setup();
      mocks.deposit.mockResolvedValue(swapDeposit());
      renderDeposit();
      await user.type(screen.getByLabelText("Amount"), "10");
      control().focus();
      // Enter in the details step prepares the review, which signs and moves nothing. Held down, it
      // still repeats once the terms are here.
      await user.keyboard("{Enter>30/}");
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Confirm deposit" })).toBeDefined();
      // The reader lands on the terms, which take no press.
      expect(document.activeElement).toBe(screen.getByLabelText("Terms"));
      await user.keyboard("{Enter}");
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.deposit).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ["Review", review],
    ["Amount", () => screen.getByLabelText("Amount")],
  ] as const)(
    "asks for terms once however long Enter is held on %s while SDP refuses them",
    async (_from, control) => {
      const user = userEvent.setup();
      mocks.deposit.mockRejectedValue(new EarnApiError(400, "BAD_REQUEST", "Below the minimum."));
      renderDeposit();
      await user.type(screen.getByLabelText("Amount"), "10");
      control().focus();
      await user.keyboard("{Enter>30/}");
      expect(screen.getByText("Below the minimum.")).toBeDefined();
      expect(mocks.deposit).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(control());
    }
  );

  it("blocks preparation when its retry key cannot be saved", async () => {
    const user = userEvent.setup();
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
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.deposit).not.toHaveBeenCalled();
    expect(screen.getByText(/Enable browser storage/)).toBeDefined();
  });

  it("shows the funding wallet without a Sandbox notice for mainnet-only strategies", () => {
    workspace.sdpEnvironment = "production";
    renderDeposit({ ...steakhouse, provider: "jupiter_lend", name: "Jupiter Lend USDC" });
    expect(screen.getByRole("combobox", { name: "From" }).textContent).toBe("Treasury");
    expect(depositForm().textContent).not.toMatch(/Sandbox rehearsal|runs on mainnet only/i);
  });
});

describe("Earn deposit eligibility", () => {
  const frozenMessage =
    "This wallet can’t receive shares because its account for this fund is frozen. Contact WisdomTree Connect for help.";
  const unavailable =
    "We couldn't verify this wallet's approval. Deposits are paused until verification succeeds.";

  function depositConflict(reason: string) {
    return new EarnApiError(409, "CONFLICT", "Deposit refused", undefined, { reason });
  }

  async function prepareWithFailure(error: Error) {
    mocks.deposit.mockRejectedValueOnce(error);
    renderDeposit(wisdomTree);
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    await act(async () => {});
    await act(async () => fireEvent.submit(depositForm()));
  }

  it("explains a freeze for this wallet and fund, and offers a recheck without onboarding", async () => {
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: false, restriction: "fund_frozen" });
    renderDeposit(wisdomTree);
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    await act(async () => {});

    expect(eligibility()).toBe(frozenMessage);
    expect(screen.queryByRole("link", { name: /Start onboarding/ })).toBeNull();
    expect(review().hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.submit(depositForm()));
    expect(mocks.deposit).not.toHaveBeenCalled();

    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(screen.queryByText(frozenMessage)).toBeNull();
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("rechecks a stale approval on a deposit eligibility refusal before allowing another Review", async () => {
    const pending = Promise.withResolvers<{ eligible: false; restriction: "fund_frozen" }>();
    mocks.depositEligibility
      .mockResolvedValueOnce({ eligible: true })
      .mockReturnValueOnce(pending.promise);
    await prepareWithFailure(depositConflict(EARN_DEPOSIT_INELIGIBLE));

    expect(mocks.depositEligibility).toHaveBeenCalledTimes(2);
    expect(mocks.depositEligibility.mock.calls[1]).toEqual(mocks.depositEligibility.mock.calls[0]);
    expect(screen.getByText("Checking this wallet's approval with the issuer…")).toBeDefined();
    await act(async () => fireEvent.submit(depositForm()));
    expect(mocks.deposit).toHaveBeenCalledOnce();
    await act(async () => pending.resolve({ eligible: false, restriction: "fund_frozen" }));

    expect(eligibility()).toBe(frozenMessage);
    expect(screen.queryByText("Deposit refused")).toBeNull();
    expect(review().hasAttribute("disabled")).toBe(true);
  });

  it("blocks Review without guessing a restriction when the recheck fails", async () => {
    mocks.depositEligibility
      .mockResolvedValueOnce({ eligible: true })
      .mockRejectedValueOnce(new Error("Unavailable"));
    await prepareWithFailure(depositConflict(EARN_DEPOSIT_INELIGIBLE));

    expect(eligibility()).toBe(unavailable);
    expect(screen.queryByText("Deposit refused")).toBeNull();
    expect(review().hasAttribute("disabled")).toBe(true);
  });

  it.each([
    ["an unrelated conflict", depositConflict("limit"), "Deposit refused"],
    [
      "a non-API error with matching fields",
      Object.assign(new Error("Local failure"), {
        status: 409,
        code: "CONFLICT",
        details: { reason: EARN_DEPOSIT_INELIGIBLE },
      }),
      "Couldn’t complete that. Try again.",
    ],
  ] as const)("keeps %s without rechecking eligibility", async (_, error, says) => {
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true });
    await prepareWithFailure(error);

    expect(mocks.depositEligibility).toHaveBeenCalledOnce();
    expect(screen.getByText(says)).toBeDefined();
  });

  it("offers issuer onboarding before a funding wallet is available", () => {
    stubFundingWallets();
    renderDeposit(wisdomTree);

    expect(eligibility()).toBe(
      "Deposits require an approved account and funding wallet with WisdomTree Connect."
    );
    expect(
      screen
        .getByRole("link", { name: "Start onboarding with WisdomTree Connect" })
        .getAttribute("href")
    ).toBe("https://www.wisdomtreeconnect.com");
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(mocks.depositEligibility).not.toHaveBeenCalled();
  });

  it("blocks preparation while checking and when unapproved, and allows an explicit recheck", async () => {
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    mocks.depositEligibility.mockReturnValueOnce(pending.promise);
    renderDeposit(wisdomTree);
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    expect(review().hasAttribute("disabled")).toBe(true);
    expect(eligibility()).toBe("Checking this wallet's approval with the issuer…");
    await act(async () => fireEvent.submit(depositForm()));
    expect(mocks.deposit).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ eligible: false }));
    expect(eligibility()).toBe(
      "Complete onboarding with WisdomTree Connect and register this wallet with them, then check again."
    );
    expect(review().hasAttribute("disabled")).toBe(true);
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(review().hasAttribute("disabled")).toBe(false);
    expect(
      screen.queryByRole("link", { name: "Start onboarding with WisdomTree Connect" })
    ).toBeNull();
    mocks.deposit.mockResolvedValueOnce(directDeposit());
    await act(async () => fireEvent.submit(depositForm()));
    expect(mocks.deposit).toHaveBeenCalledOnce();
  });

  it("links the issuer's own onboarding destination from the strategy's capability data", async () => {
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: false });
    renderDeposit(wisdomTree);
    await act(async () => {});
    expect(eligibility()).toBe(
      "Complete onboarding with WisdomTree Connect and register this wallet with them, then check again."
    );
    const link = screen.getByRole("link", { name: "Start onboarding with WisdomTree Connect" });
    expect(link.getAttribute("href")).toBe("https://www.wisdomtreeconnect.com");
  });

  it("drops the first wallet's approval immediately on switching and fails closed on an outage", async () => {
    const user = userEvent.setup();
    mocks.depositEligibility.mockResolvedValueOnce({ eligible: true });
    renderDeposit(wisdomTree);
    await act(async () => {});
    expect(review().hasAttribute("disabled")).toBe(false);
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    mocks.depositEligibility.mockReturnValueOnce(pending.promise);
    await choose(user, "From", "Reserve");
    expect(review().hasAttribute("disabled")).toBe(true);
    expect(mocks.depositEligibility).toHaveBeenLastCalledWith({
      strategyId: wisdomTree.id,
      walletId: "reserve",
    });
    await act(async () => pending.reject(new Error("RPC unavailable")));
    expect(eligibility()).toBe(unavailable);
    expect(review().hasAttribute("disabled")).toBe(true);
    mocks.depositEligibility.mockRejectedValueOnce(new Error("Still unavailable"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(eligibility()).toBe(unavailable);
    expect(review().hasAttribute("disabled")).toBe(true);
    expect(mocks.deposit).not.toHaveBeenCalled();
  });
});

describe("Earn deposit review", () => {
  async function reviewSwap(user: ReturnType<typeof userEvent.setup>) {
    mocks.deposit.mockResolvedValue(swapDeposit());
    const view = renderDeposit();
    await choose(user, "Pay with", "PYUSD");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await screen.findByRole("button", { name: "Confirm deposit" });
    return view;
  }

  it("keeps the swap deposit estimate and network fee separate from the hidden provider fee", async () => {
    const user = userEvent.setup();
    const operation = swapDeposit();
    operation.terms.providerFee = { mint: USDC, value: "0.000004" };
    mocks.deposit.mockResolvedValue(operation);
    renderDeposit();
    await choose(user, "Pay with", "PYUSD");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(await screen.findByRole("button", { name: "Confirm deposit" })).toBeDefined();
    expect(screen.queryByText("Provider fee")).toBeNull();
    expect(screen.queryByText("Included in deposit")).toBeNull();
    expect(screen.getByText("0.000005 SOL")).toBeDefined();
    expect(screen.getByText("9.50 shares")).toBeDefined();
  });

  it.each([
    { reading: "with an unknown share mint", shareMint: undefined, quoted: true },
    { reading: "without a quote", shareMint: steakhouse.shareMint, quoted: false },
  ])("keeps what a swap sets aside beside its estimate $reading", ({ shareMint, quoted }) => {
    const operation = swapDeposit();
    if (!quoted) operation.terms.estimate = null;
    render(
      <EnglishTestI18n>
        <EarnEstimateRow operation={operation} shareMint={shareMint} />
      </EnglishTestI18n>
    );
    // The Swap row names only tokens, so the amount entering the vault shows here.
    expect(screen.getByText("For $9.98 USDC")).toBeDefined();
  });

  it("reads a swap as one row, with no swap fee row, and names the provider above Confirm deposit", async () => {
    const user = userEvent.setup();
    await reviewSwap(user);
    const labels = [...document.querySelectorAll("dt")].map((label) => label.textContent);
    expect(labels).toEqual([
      "Swap",
      "Quoted rate",
      "Estimated shares",
      "Slippage tolerance",
      "Minimum shares received",
      "Solana network fee",
      "Account rent",
      "Withdrawal",
    ]);
    expect(screen.queryByText("Unavailable")).toBeNull();
    expect(screen.queryByText("No fee")).toBeNull();
    expect(screen.getByText("PYUSD → USDC on Jupiter")).toBeDefined();
    // The quoted output, which can exceed what enters the vault, isn't shown.
    expect(screen.queryByText(/9\.99 USDC/)).toBeNull();
    expect(screen.getByText("9.50 shares")).toBeDefined();
    expect(screen.getByText("For $9.98 USDC")).toBeDefined();
    expect(screen.getByText("9.40 shares")).toBeDefined();
    const provider = screen.getByText("Kamino runs this strategy.");
    const submit = screen.getByRole("button", { name: "Confirm deposit" });
    expect(
      provider.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    mocks.submit.mockResolvedValue({ ...swapDeposit(), status: "queued", nextAction: null });
    await user.click(submit);
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
  });

  it("names the provider before review without an organization declaration", () => {
    renderDeposit();
    expect(screen.getByText("Kamino runs this strategy.")).toBeDefined();
    expect(screen.queryByText(/By depositing/)).toBeNull();
  });

  it("keeps a swap's submission when the wallet's next read no longer lists the token it spent", async () => {
    const user = userEvent.setup();
    const submission = Promise.withResolvers<Operation>();
    mocks.submit.mockReturnValue(submission.promise);
    const view = await reviewSwap(user);
    await user.click(screen.getByRole("button", { name: "Confirm deposit" }));
    // The submission spends the PYUSD, so the wallet reads without it before SDP answers.
    const spent = testFundingWallet("wallet", "Treasury", [testTokenBalance(USDC, "1234.5")]);
    stubFundingWallets(spent, reserve);
    view.rerender(deposit(steakhouse));
    await act(async () =>
      submission.resolve({
        ...swapDeposit(),
        status: "submitted",
        nextAction: { type: "wait", reason: "Confirming" },
      })
    );
    expect(handedOff().operation.status).toBe("submitted");
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("keeps a swap's terms and key for a retry when its answer is lost and the read spent the token", async () => {
    const user = userEvent.setup();
    mocks.submit.mockRejectedValueOnce(new Error("Response outcome unknown"));
    const view = await reviewSwap(user);
    await user.click(screen.getByRole("button", { name: "Confirm deposit" }));
    expect(screen.getByText(UNCONFIRMED)).toBeDefined();
    // SDP took the submission after all, so the wallet reads without the PYUSD it spent.
    const spent = testFundingWallet("wallet", "Treasury", [testTokenBalance(USDC, "1234.5")]);
    stubFundingWallets(spent, reserve);
    view.rerender(deposit(steakhouse));
    // The form still shows the quoted swap the retry sends.
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("10");
    expect(screen.getByRole("combobox", { name: "Pay with" }).textContent).toBe("PYUSD");
    const retry = screen.getByRole("button", { name: "Confirm deposit" });
    expect(retry.hasAttribute("disabled")).toBe(false);
    mocks.submit.mockResolvedValue({ ...swapDeposit(), status: "queued", nextAction: null });
    await user.click(retry);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.submit.mock.calls[1]).toEqual(mocks.submit.mock.calls[0]);
  });

  it("shows a quoted swap's token, amount and tolerance after a read takes the token, until an edit", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(swapDeposit({ slippageBps: 500 }));
    const view = renderDeposit();
    await choose(user, "Pay with", "PYUSD");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(tolerance());
    await user.click(screen.getByRole("radio", { name: "Custom" }));
    const custom = screen.getByLabelText<HTMLInputElement>("Slippage tolerance, custom percentage");
    await user.clear(custom);
    await user.type(custom, "5");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: { mint: PYUSD, value: "10" }, slippageBps: 500 }),
      expect.any(String)
    );
    await screen.findByRole("button", { name: "Confirm deposit" });
    // The wallet's next read holds no PYUSD, and nobody edited anything.
    const spent = testFundingWallet("wallet", "Treasury", [testTokenBalance(USDC, "1234.5")]);
    stubFundingWallets(spent, reserve);
    view.rerender(deposit(steakhouse));
    // The form still reads as the swap Deposit sends.
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    expect(screen.getByRole("combobox", { name: "Pay with" }).textContent).toBe("PYUSD");
    expect(amount.value).toBe("10");
    expect(tolerance().textContent).toBe("5%");
    expect(
      screen.getByText("Jupiter swaps PYUSD to USDC in the deposit transaction.")
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Confirm deposit" }).hasAttribute("disabled")).toBe(
      false
    );
    // Typing is an edit: the quote goes, and the digits typed in PYUSD go with the token.
    await user.type(amount, "5");
    expect(review()).toBeDefined();
    expect(screen.queryByRole("button", { name: "Confirm deposit" })).toBeNull();
    expect(screen.queryByLabelText("Pay with")).toBeNull();
    expect(amount.value).toBe("");
    expect(tolerance().textContent).toBe("0.5%");
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps a retry's wallet under From when the read after its lost answer drops the wallet", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
    mocks.submit.mockRejectedValueOnce(new Error("Response outcome unknown"));
    const view = renderDeposit();
    await choose(user, "From", "Reserve");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm deposit" }));
    expect(screen.getByText(UNCONFIRMED)).toBeDefined();
    // The next read lists Treasury alone; From must not settle on it by itself.
    stubFundingWallets(treasury);
    view.rerender(deposit(steakhouse));
    expect(screen.getByRole("combobox", { name: "From" }).textContent).toBe("Reserve");
    const retry = screen.getByRole("button", { name: "Confirm deposit" });
    mocks.submit.mockResolvedValue(directDeposit({ status: "queued", nextAction: null }));
    await user.click(retry);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.submit.mock.calls[1]).toEqual(mocks.submit.mock.calls[0]);
  });

  it("prepares live terms, then submits them only on a press of their own", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledTimes(1);
    expect(mocks.submit).not.toHaveBeenCalled();
    // The quoted terms read beside the fields, which stay as entered.
    expect(await screen.findByText("9.50 shares")).toBeDefined();
    expect(screen.queryByText("For $10.00 USDC")).toBeNull();
    expect(screen.getByRole("button", { name: /One share can be worth/ })).toBeDefined();
    expect(screen.getByText("9.40 shares")).toBeDefined();
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("10");
    mocks.submit.mockResolvedValue(
      directDeposit({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
    );
    await user.click(screen.getByRole("button", { name: "Confirm deposit" }));
    expect(mocks.submit).toHaveBeenCalledWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
    expect(handedOff().operation.status).toBe("submitted");
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("lets the quoted terms go when an input changes, so Review prepares again", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(await screen.findByText("9.50 shares")).toBeDefined();
    await user.type(screen.getByLabelText("Amount"), "0");
    expect(screen.queryByText("9.50 shares")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Confirm deposit/ })).toBeNull();
    await user.click(review());
    expect(mocks.deposit).toHaveBeenCalledTimes(2);
    expect(mocks.deposit.mock.calls[1]?.[0]).toMatchObject({ amount: { value: "100" } });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  /** A review left open, its Confirm focused, with SDP's answer to its renewal still to come. */
  async function openReview() {
    // Plain fake timers: the renewal is pinned to the millisecond, so only fireEvent drives it.
    vi.useFakeTimers();
    mocks.deposit.mockResolvedValue(directDeposit());
    const renewal = Promise.withResolvers<Operation>();
    mocks.refresh.mockReturnValue(renewal.promise);
    renderDeposit();
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    fireEvent.change(amount, { target: { value: "10" } });
    await act(async () => fireEvent.submit(depositForm()));
    const confirm = screen.getByRole("button", { name: "Confirm deposit" });
    confirm.focus();
    mocks.onPendingChange.mockClear();
    return {
      amount,
      confirm,
      renewed: () =>
        act(async () => renewal.resolve(directDeposit({ actionId: "renewed", version: 2 }))),
    };
  }

  it("holds only the submission while the terms renew by themselves, and leaves focus on it", async () => {
    const { amount, confirm, renewed } = await openReview();
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    expect(mocks.refresh).toHaveBeenCalledOnce();
    // Held, never natively disabled: a browser would drop the focus it has.
    expect(confirm.matches(":disabled")).toBe(false);
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(confirm);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(amount.readOnly).toBe(false);
    expect(screen.getByLabelText("From").hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
    expect(mocks.onPendingChange).not.toHaveBeenCalled();

    await renewed();
    expect(document.activeElement).toBe(confirm);
    expect(confirm.hasAttribute("aria-disabled")).toBe(false);
  });

  it("lets the terms go on an edit while they renew, whatever SDP answers after", async () => {
    const { amount, renewed } = await openReview();
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    fireEvent.change(amount, { target: { value: "20" } });
    expect(review()).toBeDefined();
    await renewed();
    expect(amount.value).toBe("20");
    expect(review()).toBeDefined();
    expect(screen.queryByRole("button", { name: "Confirm deposit" })).toBeNull();
  });

  it("renews overdue terms on Confirm instead of sending them, and lands on the new ones", async () => {
    // A tab in the background renews nothing, so its terms are overdue when the viewer is back.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { confirm, renewed } = await openReview();
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    expect(mocks.refresh).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    expect(mocks.refresh).toHaveBeenCalledOnce();
    // Pressed, so it spins until SDP answers.
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    await renewed();
    expect(document.activeElement).toBe(screen.getByLabelText("Terms"));
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("refreshes the visible review once and submits only the replacement action", async () => {
    // Plain fake timers: the renewal is pinned to the millisecond, so only fireEvent drives it.
    vi.useFakeTimers();
    const initial = directDeposit();
    initial.terms.fees = [
      { kind: OPERATION_NETWORK_FEE_KIND.sponsored, mint: SOL_MINT, value: "0.000005001" },
    ];
    mocks.deposit.mockResolvedValue(initial);
    const renewal = Promise.withResolvers<Operation>();
    mocks.refresh.mockReturnValue(renewal.promise);
    renderDeposit();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    await act(async () => fireEvent.submit(depositForm()));
    expect(screen.getByText("0.000005001 SOL")).toBeDefined();
    expect(screen.getByText("Paid by SDP")).toBeDefined();
    expect(screen.getByText("May apply if this transaction creates accounts")).toBeDefined();
    // The open review joins the shared observation batch.
    expect(mocks.foreground).toHaveBeenLastCalledWith(true);

    await act(async () => vi.advanceTimersByTimeAsync(24_999));
    expect(mocks.refresh).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
    expect(
      screen.getByRole("button", { name: "Confirm deposit" }).getAttribute("aria-disabled")
    ).toBe("true");
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    await act(async () =>
      renewal.resolve(
        directDeposit({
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
    expect(screen.getByText("Paid by the source wallet")).toBeDefined();
    mocks.submit.mockResolvedValue(
      directDeposit({ actionId: "renewed", version: 2, status: "queued" })
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Confirm deposit" })));
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "renewed", version: 2 },
      expect.any(String)
    );
  });
});

describe("Earn deposit outcome", () => {
  async function submitDeposit(user: ReturnType<typeof userEvent.setup>, submitted: Operation) {
    mocks.deposit.mockResolvedValue(directDeposit());
    mocks.submit.mockResolvedValue(submitted);
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm deposit" }));
  }

  it("hands the accepted deposit to its toast, naming the strategy, and closes", async () => {
    const user = userEvent.setup();
    await submitDeposit(
      user,
      directDeposit({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
    );
    const submission = handedOff();
    expect(submission.operation.id).toBe("operation");
    expect(submission.strategy).toBe("Steakhouse USDC");
    expect(submission.projectId).toBe("prj_test_sandbox");
    // SDP is confirming it, so the toast loads and the record's Deposit spins.
    expect(submission.moving).toBe(true);
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("hands a deposit that failed on submission to its toast too, which says why", async () => {
    const user = userEvent.setup();
    await submitDeposit(
      user,
      directDeposit({
        status: "failed",
        nextAction: null,
        error: {
          code: "SUBMISSION_FAILED",
          message: "The custody provider rejected the transaction.",
        },
      })
    );
    expect(handedOff().operation.status).toBe("failed");
    expect(handedOff().moving).toBe(false);
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["its answer is lost", new Error("Response outcome unknown"), UNCONFIRMED],
    [
      "the API refuses it",
      new EarnApiError(409, "CONFLICT", "The deposit is no longer available."),
      "The deposit is no longer available.",
    ],
  ] as const)("keeps the section open and says so when %s", async (_case, error, says) => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
    mocks.submit.mockRejectedValueOnce(error);
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm deposit" }));
    expect(screen.getByText(says)).toBeDefined();
    expect(earnSubmissionsForTest()).toEqual([]);
    expect(mocks.onClose).not.toHaveBeenCalled();
  });

  it("sends a deposit once however long Enter is held, then the same request on the next press", async () => {
    const user = userEvent.setup();
    mocks.deposit.mockResolvedValue(directDeposit());
    mocks.submit.mockRejectedValue(new TypeError("Failed to fetch"));
    renderDeposit();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    screen.getByRole("button", { name: "Confirm deposit" }).focus();
    await user.keyboard("{Enter>30/}");
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(screen.getByText(UNCONFIRMED)).toBeDefined();
    await user.keyboard("{Enter}");
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.submit.mock.calls[1]).toEqual(mocks.submit.mock.calls[0]);
  });
});
