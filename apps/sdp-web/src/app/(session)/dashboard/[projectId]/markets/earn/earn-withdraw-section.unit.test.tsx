// @vitest-environment jsdom

import type { EarnVaultPosition } from "@sdp/types/earn";
import {
  OPERATION_NETWORK_FEE_KIND,
  type Operation,
  type OperationOption,
} from "@sdp/types/operations";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { formatDateTime } from "@/lib/date-format";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import * as earnOperations from "@/lib/earn-operations";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import { stubResizeObserver } from "@/test/resize-observer";
import {
  type EarnSubmission,
  earnSubmissionsForTest,
  resetEarnSubmissionsForTest,
} from "./earn-submissions";
import { EarnWithdrawSection } from "./earn-withdraw-section";
import type { EarnWithdrawStrategy } from "./earn-withdraw-summary";

const mocks = vi.hoisted(() => ({
  withdraw: vi.fn(),
  submit: vi.fn(),
  refresh: vi.fn(),
  onClose: vi.fn(),
}));
const workspace = vi.hoisted(() => ({ selectedProjectId: "project" }));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => workspace,
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
// Other ways to withdraw slides open through HeightReveal, which measures itself.
stubResizeObserver();

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
/** A par intermediate the token list doesn't know, as Hastra's wYLDS: the copy names it. */
const WYLDS = "wylds-mint";
const SHARES = "vault-shares";
const DAY = 86_400;
/** The client's clock for the dates a queued withdrawal states. */
const NOW = Date.parse("2026-12-10T12:00:00.000Z");

const strategy: EarnWithdrawStrategy = {
  name: "Prime USDC",
  provider: "veda",
  shareMint: SHARES,
  withdrawalSlippage: { quoteRequired: true, defaultToleranceBps: 50 },
};
const WALLETS = new Map([
  ["wallet", "Treasury"],
  ["reserve", "Reserve"],
]);
const walletName = (walletId: string) => WALLETS.get(walletId) ?? "Unnamed wallet";

/** Treasury's position: 10 shares worth 25 USDC, every one of them free to withdraw. */
function position(changes: Partial<EarnVaultPosition> = {}): EarnVaultPosition {
  return {
    id: "position",
    provider: "veda",
    providerReference: "vault",
    label: "Treasury holding",
    custodyWalletId: "wallet",
    tokenMint: USDC,
    shareMint: SHARES,
    feeSponsored: false,
    createdAt: "2026-12-01T00:00:00Z",
    closedAt: null,
    shares: "10",
    withdrawableShares: "10",
    tokenValue: "25",
    ...changes,
  };
}

/** Reserve's position in the same strategy: 16 shares worth 40 USDC. */
const reservePosition = () =>
  position({
    id: "position-reserve",
    custodyWalletId: "reserve",
    label: "Reserve holding",
    shares: "16",
    withdrawableShares: "16",
    tokenValue: "40",
  });

/** A position whose every share sits in a queued request's escrow. */
const escrowed = () => position({ shares: "0", withdrawableShares: "0", tokenValue: "0" });

/** A position that holds its par intermediate, `free` of it redeemable now. */
function intermediatePosition(free: string): EarnVaultPosition {
  return position({
    parIntermediate: { mint: WYLDS, amount: free, withdrawableAmount: free, tokenValue: free },
  });
}

const WALLET_FEES: Operation["terms"]["fees"] = [
  { kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005" },
];

const directRoute: OperationOption = {
  id: "direct",
  label: "Instant withdrawal",
  settlement: "instant",
  estimatedSeconds: 0,
  mechanism: "direct",
  amount: { mint: USDC, value: "9.99" },
  minimum: { mint: USDC, value: "9.94" },
};

/** The vault's queue: a solver pays after 3 days at a 0.25% discount, with 5 days to fill. */
const queueRoute: OperationOption = {
  id: "solver_queue",
  label: "Queued withdrawal",
  settlement: "delayed",
  estimatedSeconds: 3 * DAY,
  mechanism: "solver_queue",
  amount: { mint: USDC, value: "9.97" },
  discountBps: 25,
  fillWindowSeconds: 5 * DAY,
};

/** The withdrawal of 10 USDC SDP prepares on its instant route, with the queue open beside it. */
function withdrawal(changes: Partial<Operation> = {}): Operation {
  return {
    id: "operation",
    kind: "earn.withdraw",
    status: "prepared",
    environment: "production",
    intent: {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "token", mint: USDC, value: "10" },
      slippageBps: 50,
    },
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: {
      expiresAt: null,
      estimate: { mint: USDC, value: "9.99" },
      minimum: { mint: USDC, value: "9.94" },
      fees: WALLET_FEES,
      options: [directRoute, queueRoute],
      selectedOptionId: directRoute.id,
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

/** The same withdrawal prepared on the queue. */
function queuedWithdrawal(changes: Partial<Operation> = {}): Operation {
  const { terms } = withdrawal();
  return withdrawal({
    terms: {
      ...terms,
      estimate: { mint: USDC, value: "9.97" },
      minimum: null,
      selectedOptionId: queueRoute.id,
    },
    ...changes,
  });
}

function withdraw(props: Partial<ComponentProps<typeof EarnWithdrawSection>> = {}) {
  const held = props.initialPosition ?? position();
  return (
    <EnglishTestI18n>
      <EarnWithdrawSection
        positions={[held]}
        initialPosition={held}
        source="shares"
        strategy={strategy}
        operations={[]}
        walletName={walletName}
        onClose={mocks.onClose}
        {...props}
      />
    </EnglishTestI18n>
  );
}

function renderWithdraw(props: Partial<ComponentProps<typeof EarnWithdrawSection>> = {}) {
  return render(withdraw(props));
}

async function choose(user: ReturnType<typeof userEvent.setup>, field: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: field }));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** The line under the amount, which the field says describes it. */
function amountHint(): string | null {
  const id = screen.getByLabelText("Amount").getAttribute("aria-describedby");
  return id === null ? null : (document.getElementById(id)?.textContent ?? null);
}

function withdrawForm(): HTMLFormElement {
  const form = screen.getByRole("region").closest("form");
  if (form === null) throw new Error("Expected the withdrawal form");
  return form;
}

/** The summary's labels, in order. */
const labels = () => [...document.querySelectorAll("dt")].map((label) => label.textContent);

/** The summary's value beside a label. */
function row(label: string): string | null {
  const term = [...document.querySelectorAll("dt")].find((dt) => dt.textContent === label);
  return term?.nextElementSibling?.textContent ?? null;
}

/** A withdrawal date as the section words it: in UTC, which v1 states every one in. */
const utc = (iso: string) => `${formatDateTime("en", "UTC", iso)} UTC`;

const review = () => screen.getByRole("button", { name: "Review" });
const tolerance = () => screen.getByRole("button", { name: /^Slippage tolerance/ });
const customTolerance = () =>
  screen.getByLabelText<HTMLInputElement>("Slippage tolerance, custom percentage");

beforeEach(() => {
  // The section shows the operation it holds; the shared feed's reads are not under test.
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation((_id, initial) => ({
    operation: initial,
    error: undefined,
    refresh: async () => undefined,
    update: async () => undefined,
  }));
  vi.spyOn(earnDashboardClient, "withdraw").mockImplementation(mocks.withdraw);
  vi.spyOn(earnDashboardClient, "submit").mockImplementation(mocks.submit);
  vi.spyOn(earnDashboardClient, "refresh").mockImplementation(mocks.refresh);
  sessionStorage.clear();
  resetIdempotencyKeyStoresForTests();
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

describe("Earn withdraw section", () => {
  it("hides and omits the tolerance when a vault can't enforce a minimum payout", async () => {
    const user = userEvent.setup();
    const { terms } = withdrawal();
    mocks.withdraw.mockResolvedValue(
      withdrawal({
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "token", mint: USDC, value: "10" },
        },
        terms: { ...terms, minimum: null, options: [{ ...directRoute, minimum: null }] },
      })
    );
    renderWithdraw({
      strategy: { ...strategy, provider: "kamino", withdrawalSlippage: null },
      initialPosition: position({ provider: "kamino" }),
    });
    expect(labels()).toEqual(["Paid to"]);
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "token", mint: USDC, value: "10" } },
      expect.any(String)
    );
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    expect(labels()).not.toContain("Slippage tolerance");
    expect(labels()).not.toContain("Minimum received");
    expect(row("Estimated proceeds")).toBe("9.99 USDC");
  });

  it("presets no tolerance for a vault exit that applies no minimum by default", async () => {
    const user = userEvent.setup();
    const { terms } = withdrawal();
    mocks.withdraw.mockResolvedValue(
      withdrawal({
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "token", mint: USDC, value: "10" },
        },
        terms: { ...terms, minimum: null, options: [{ ...directRoute, minimum: null }] },
      })
    );
    renderWithdraw({
      strategy: {
        ...strategy,
        withdrawalSlippage: { quoteRequired: true, defaultToleranceBps: null },
      },
    });
    expect(labels()).toEqual(["Paid to"]);
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).not.toHaveProperty("slippageBps");
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    expect(labels()).not.toContain("Slippage tolerance");
  });

  it("uses the provider default for an unlisted swap exit until the quote gives its terms", async () => {
    const user = userEvent.setup();
    const { terms } = withdrawal();
    mocks.withdraw.mockResolvedValue(
      withdrawal({
        terms: { ...terms, minimum: null, options: [{ ...directRoute, minimum: null }] },
      })
    );
    renderWithdraw({
      strategy: { ...strategy, provider: "ondo", withdrawalSlippage: undefined },
      initialPosition: position({ provider: "ondo" }),
    });
    expect(tolerance().textContent).toBe("0.5%");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).toMatchObject({ slippageBps: 50 });
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    expect(labels()).not.toContain("Slippage tolerance");
  });

  it("names the strategy in its title and what is free under the amount", () => {
    renderWithdraw();
    expect(screen.getByRole("region", { name: "Withdraw from Prime USDC" })).toBeDefined();
    expect(amountHint()).toBe(
      "Up to 25.00 USDC in shares. Fees and rounding can reduce the payout."
    );
    // One position needs no From field, so the summary names where the money goes.
    expect(screen.queryByLabelText("From the position of")).toBeNull();
    expect(labels()).toEqual(["Slippage tolerance", "Paid to"]);
    expect(row("Paid to")).toBe("Treasury");
    expect(tolerance().textContent).toBe("0.5%");
  });

  it("adds up what this position already has on its way out beside what is free", () => {
    const outgoing = (id: string, value: string, changes: Partial<Operation> = {}) =>
      withdrawal({
        id,
        status: "submitted",
        nextAction: { type: "wait", reason: "Confirming" },
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "token", mint: USDC, value },
          slippageBps: 50,
        },
        ...changes,
      });
    renderWithdraw({
      operations: [
        outgoing("first", "5"),
        outgoing("second", "2.5", { status: "queued" }),
        // Neither a finished withdrawal nor another wallet's counts.
        outgoing("finished", "100", { status: "completed", nextAction: null }),
        outgoing("other", "50", {
          intent: {
            kind: "earn.withdraw",
            positionId: "position-reserve",
            amount: { kind: "token", mint: USDC, value: "50" },
            slippageBps: 50,
          },
        }),
      ],
    });
    expect(amountHint()).toBe(
      "Already requested 7.50 USDC. Up to 25.00 USDC in shares. Fees and rounding can reduce the payout."
    );
  });

  it("keeps an overprecise paste in place and drops the previous quote", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw();
    const input = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(input, "10");
    await user.click(review());
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    await user.click(input);
    input.select();
    await user.paste("1.2345678");
    expect(input.value).toBe("1.2345678");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(amountHint()).toBe("Use up to 6 decimal places.");
    expect(review().hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    expect(mocks.submit).not.toHaveBeenCalled();
    await user.keyboard("{Backspace}");
    expect(review().hasAttribute("disabled")).toBe(false);
    expect(input.value).toBe("1.234567");
  });

  it("blocks more than is free and says how much is", async () => {
    const user = userEvent.setup();
    renderWithdraw();
    const amount = screen.getByLabelText("Amount");
    await user.type(amount, "25.01");
    expect(amountHint()).toBe("Enter 25.00 USDC or less.");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(review().hasAttribute("disabled")).toBe(true);
    // Submitting the form anyway sends nothing and takes the member back to the amount.
    amount.blur();
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(amount);
    await user.click(amount);
    await user.keyboard("{Backspace}");
    expect(amountHint()).toBe(
      "Up to 25.00 USDC in shares. Fees and rounding can reduce the payout."
    );
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("does not recommend a zero amount for an empty balance", () => {
    renderWithdraw({ initialPosition: position({ withdrawableShares: "0" }) });
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "1" } });
    expect(amountHint()).toBe("Nothing available to withdraw.");
    expect(review().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
  });

  it("checks the free amount even with a long string of trailing zeros", async () => {
    renderWithdraw();
    const amount = screen.getByLabelText("Amount");
    fireEvent.change(amount, { target: { value: `26.${"0".repeat(80)}` } });
    expect(review().hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).not.toHaveBeenCalled();

    fireEvent.change(amount, { target: { value: `25.${"0".repeat(80)}` } });
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("gates nothing on a free amount that didn't load", async () => {
    const user = userEvent.setup();
    renderWithdraw({ initialPosition: position({ withdrawableShares: undefined }) });
    expect(amountHint()).toBe("Balance unavailable. We’ll check it at review.");
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
    await user.type(screen.getByLabelText("Amount"), "5000");
    expect(review().hasAttribute("disabled")).toBe(false);
  });

  it("asks for the whole position on Max while every share is free, and a typed amount after it", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(
      withdrawal({
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "all" },
          slippageBps: 50,
        },
      })
    );
    renderWithdraw();
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(amount, "3");
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(amount.value).toBe("25");
    await user.click(review());
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    // Any edit lets Max go: the amount typed is what is asked for.
    await user.clear(amount);
    await user.type(amount, "20");
    await user.click(review());
    expect(mocks.withdraw.mock.calls.map(([body]) => body)).toEqual([
      { positionId: "position", amount: { kind: "all" }, slippageBps: 50 },
      {
        positionId: "position",
        amount: { kind: "token", mint: USDC, value: "20" },
        slippageBps: 50,
      },
    ]);
  });

  it.each([
    ["some shares lock", position(), position({ withdrawableShares: "4" })],
    ["the whole balance grows", position(), position({ shares: "12", withdrawableShares: "12" })],
    [
      "fewer shares are free",
      position({ withdrawableShares: "4" }),
      position({ withdrawableShares: "3" }),
    ],
    [
      "the same shares become the entire position",
      position({ withdrawableShares: "4" }),
      position({ shares: "4", withdrawableShares: "4", tokenValue: "10" }),
    ],
    [
      "more shares unlock without a token valuation",
      position({ tokenValue: undefined, withdrawableShares: "4" }),
      position({ tokenValue: undefined, withdrawableShares: "6" }),
    ],
    ["the valuation disappears", position(), position({ tokenValue: undefined })],
  ] as const)("clears an unprepared Max when %s", async (_reason, before, after) => {
    const user = userEvent.setup();
    const view = renderWithdraw({ initialPosition: before });
    await user.click(screen.getByRole("button", { name: "Max" }));
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    expect(amount.value).not.toBe("");
    view.rerender(withdraw({ initialPosition: after }));
    expect(amount.value).toBe("");
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).not.toHaveBeenCalled();
  });

  it("clears Max if the selected position disappears before Review", async () => {
    const user = userEvent.setup();
    const view = renderWithdraw();
    await user.click(screen.getByRole("button", { name: "Max" }));
    view.rerender(withdraw({ positions: [] }));
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("");
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).not.toHaveBeenCalled();
  });

  it("refreshes only the estimate while Max still selects the same shares", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockRejectedValue(new Error("Try again."));
    const view = renderWithdraw({ initialPosition: position({ withdrawableShares: "4" }) });
    await user.click(screen.getByRole("button", { name: "Max" }));
    view.rerender(
      withdraw({
        initialPosition: position({ withdrawableShares: "4.00", tokenValue: "26" }),
      })
    );
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("10.4");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).toMatchObject({
      amount: { kind: "shares", value: "4" },
    });
  });

  it("fills Max with only what is free while some shares are locked, and asks for those shares", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw({ initialPosition: position({ withdrawableShares: "4" }) });
    // 4 of the 10 shares are free: 4/10 of the 25 USDC they are worth.
    expect(amountHint()).toBe(
      "Up to 10.00 USDC in shares. Fees and rounding can reduce the payout."
    );
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("10");
    await user.click(review());
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "shares", value: "4" }, slippageBps: 50 },
      expect.any(String)
    );
  });

  it("keeps a fractional balance available when the whole position is worth 1 USDC", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockRejectedValue(new Error("Try again."));
    renderWithdraw({
      initialPosition: position({ shares: "2", withdrawableShares: "1", tokenValue: "1" }),
    });
    expect(amountHint()).toBe(
      "Up to 0.50 USDC in shares. Fees and rounding can reduce the payout."
    );
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(amount, ".4");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).toMatchObject({
      amount: { kind: "token", mint: USDC, value: "0.4" },
    });
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(amount.value).toBe("0.5");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[1]?.[0]).toMatchObject({
      amount: { kind: "shares", value: "1" },
    });
  });

  it("counts in shares when the position's value didn't read", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw({ initialPosition: position({ tokenValue: undefined }) });
    expect(amountHint()).toBe("10.00 shares available");
    expect(screen.getByText("shares")).toBeDefined();
    await user.type(screen.getByLabelText("Amount"), "2.5");
    await user.click(review());
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "shares", value: "2.5" }, slippageBps: 50 },
      expect.any(String)
    );
  });

  it("keeps a tolerance outside the API's range open and unsendable", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(tolerance());
    await user.click(screen.getByRole("radio", { name: "Custom" }));
    // Custom starts from the tolerance on screen.
    expect(customTolerance().value).toBe("0.5");
    await user.clear(customTolerance());
    await user.type(customTolerance(), "5.01");
    expect(screen.getByRole("alert").textContent).toBe("Enter a percentage from 0% to 5%.");
    expect(tolerance().textContent).toBe("Not set");
    expect(review().hasAttribute("disabled")).toBe(true);
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).not.toHaveBeenCalled();
    await user.clear(customTolerance());
    await user.type(customTolerance(), "1");
    await user.click(review());
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slippageBps: 100 }),
      expect.any(String)
    );
  });

  it("names an amount left empty before a tolerance out of range, and prepares nothing", async () => {
    const user = userEvent.setup();
    renderWithdraw();
    await user.click(tolerance());
    await user.click(screen.getByRole("radio", { name: "Custom" }));
    await user.clear(customTolerance());
    await user.type(customTolerance(), "6");
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(amountHint()).toBe("Enter an amount");
    expect(document.activeElement).toBe(screen.getByLabelText("Amount"));
    expect(mocks.withdraw).not.toHaveBeenCalled();
  });

  it("asks which wallet's position only when several hold the strategy, and clears the amount on a switch", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw({ positions: [position(), reservePosition()] });
    expect(screen.getByRole("combobox", { name: "From the position of" }).textContent).toBe(
      "Treasury"
    );
    // The From field names the wallet, so the summary doesn't repeat it.
    expect(labels()).toEqual(["Slippage tolerance"]);
    await user.click(screen.getByRole("combobox", { name: "From the position of" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Treasury", "Reserve"]);
    await user.keyboard("{Escape}");
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(amount, "10");
    await choose(user, "From the position of", "Reserve");
    // The amount asked of Treasury's position doesn't carry over to Reserve's.
    expect(amount.value).toBe("");
    expect(amountHint()).toBe(
      "Up to 40.00 USDC in shares. Fees and rounding can reduce the payout."
    );
    await user.type(amount, "12");
    await user.click(review());
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      {
        positionId: "position-reserve",
        amount: { kind: "token", mint: USDC, value: "12" },
        slippageBps: 50,
      },
      expect.any(String)
    );
  });

  it("drops an amount typed in USDC once the position counts in shares, before Review sends it", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    const { rerender } = renderWithdraw();
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(amount, "10");
    // A read without the token value counts the position in shares: 10 USDC is not 10 shares.
    const unpriced = position({ tokenValue: undefined });
    rerender(withdraw({ initialPosition: unpriced, positions: [unpriced] }));
    expect(amount.value).toBe("");
    expect(amountHint()).toBe("10.00 shares available");
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(amountHint()).toBe("Enter an amount");
    expect(mocks.withdraw).not.toHaveBeenCalled();
  });

  it("locks every input and Cancel while its preparation is in flight, and tells the page", async () => {
    const pending = Promise.withResolvers<Operation>();
    const onPendingChange = vi.fn();
    mocks.withdraw.mockReturnValue(pending.promise);
    renderWithdraw({ positions: [position(), reservePosition()], onPendingChange });
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    await act(async () => fireEvent.submit(withdrawForm()));
    for (const label of ["From the position of", "Amount"]) {
      expect(screen.getByLabelText(label).hasAttribute("disabled")).toBe(true);
    }
    expect(screen.getByRole("button", { name: "Max" }).hasAttribute("disabled")).toBe(true);
    expect(tolerance().hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
    // Review spins in place, keeping its words.
    expect(screen.getByRole("button", { name: /^Review/ }).getAttribute("aria-busy")).toBe("true");
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    await act(async () => pending.resolve(withdrawal()));
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
  });
});

describe("Earn withdraw retries", () => {
  const unavailable = new EarnApiError(
    400,
    "BAD_REQUEST",
    "The vault can't pay this withdrawal now",
    undefined,
    { reason: "withdrawal_route_unavailable", route: "direct", routes: ["solver_queue"] }
  );

  it("retries a refused amount under the same key and clears the refusal on edit", async () => {
    const user = userEvent.setup();
    const message = "Try a different withdrawal amount.";
    mocks.withdraw.mockRejectedValue(new EarnApiError(400, "BAD_REQUEST", message));
    renderWithdraw();
    const amount = screen.getByLabelText("Amount");
    await user.type(amount, "4");
    await user.click(review());
    expect(await screen.findByText(message)).toBeDefined();
    await user.click(review());
    expect(mocks.withdraw.mock.calls[1]).toEqual(mocks.withdraw.mock.calls[0]);
    expect(await screen.findByText(message)).toBeDefined();
    await user.clear(amount);
    expect(screen.queryByText(message)).toBeNull();
    expect(mocks.withdraw).toHaveBeenCalledTimes(2);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("drops the refusal and its routes when a live read resets the amount to shares", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockRejectedValueOnce(unavailable);
    const { rerender } = renderWithdraw();
    await user.type(screen.getByLabelText("Amount"), "4");
    await user.click(review());
    expect(await screen.findByText(unavailable.message)).toBeDefined();
    const alternate = { name: "You can still withdraw another way:" };
    expect(screen.getByRole("group", alternate)).toBeDefined();
    rerender(withdraw({ initialPosition: position({ tokenValue: undefined }) }));
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("");
    expect(screen.queryByText(unavailable.message)).toBeNull();
    expect(screen.queryByRole("group", alternate)).toBeNull();
    expect(mocks.withdraw).toHaveBeenCalledOnce();
  });

  it("offers the routes still open when SDP's own pick can't pay, and prepares one under a new key", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockRejectedValueOnce(unavailable);
    mocks.withdraw.mockResolvedValueOnce(queuedWithdrawal());
    renderWithdraw();
    await user.click(screen.getByRole("button", { name: "Max" }));
    await user.click(review());
    expect(screen.getByText(unavailable.message)).toBeDefined();
    // The open routes become buttons; SDP's refused pick isn't offered again.
    const offered = within(
      screen.getByRole("group", { name: "You can still withdraw another way:" })
    );
    expect(offered.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Request withdrawal",
    ]);
    await user.click(offered.getByRole("button", { name: "Request withdrawal" }));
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
    // The queue's terms wait for their own review; nothing is submitted.
    expect(await screen.findByRole("button", { name: "Request withdrawal" })).toBeDefined();
    expect(screen.queryByText(unavailable.message)).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps a Redeem's amount and key through a live balance change and a remount", async () => {
    mocks.withdraw.mockRejectedValue(new Error("Response outcome unknown"));
    const redeem = (free: string) =>
      withdraw({ source: "intermediate", initialPosition: intermediatePosition(free) });
    const view = render(redeem("10"));
    expect(labels()).not.toContain("Slippage tolerance");
    expect(screen.getByRole("region", { name: "Redeem wYLDS from Prime USDC" })).toBeDefined();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "3" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Max" })));
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("10");
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw.mock.calls[0]?.[0]).toEqual({
      positionId: "position",
      amount: { kind: "intermediate", mint: WYLDS, value: "10" },
    });
    // A newer read changes what is free, never the amount asked or the key it retries under.
    view.rerender(redeem("12"));
    expect(amountHint()).toBe("12.00 wYLDS available");
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw.mock.calls[1]).toEqual(mocks.withdraw.mock.calls[0]);
    // The key outlives the page: after a remount, the same amount is the same request.
    view.unmount();
    resetIdempotencyKeyStoresForTests();
    render(redeem("14"));
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw.mock.calls[2]).toEqual(mocks.withdraw.mock.calls[0]);
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "5" } });
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw.mock.calls[3]?.[0]).toMatchObject({
      amount: { kind: "intermediate", mint: WYLDS, value: "5" },
    });
    expect(mocks.withdraw.mock.calls[3]?.[1]).not.toBe(mocks.withdraw.mock.calls[0]?.[1]);
  });

  it("does not rebuild a corrupted retained preparation", async () => {
    mocks.withdraw.mockRejectedValue(new Error("Response outcome unknown"));
    renderWithdraw({ source: "intermediate", initialPosition: intermediatePosition("10") });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Max" })));
    await act(async () => fireEvent.submit(withdrawForm()));
    const claimsKey = "sdp:idempotency-claims:v2:sdp:earn:core-actions:v1";
    const stored = sessionStorage.getItem(claimsKey);
    expect(stored).not.toBeNull();
    const entries = JSON.parse(stored ?? "[]") as Array<{ id: string; value: string }>;
    for (const entry of entries) entry.value = "corrupted";
    sessionStorage.setItem(claimsKey, JSON.stringify(entries));
    await act(async () => fireEvent.submit(withdrawForm()));
    expect(mocks.withdraw).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/saved preparation is unavailable/)).toBeDefined();
  });

  it("retires the saved preparation only after a successful response", async () => {
    mocks.withdraw.mockResolvedValue(withdrawal());
    const view = renderWithdraw({
      source: "intermediate",
      initialPosition: intermediatePosition("10"),
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Max" })));
    await act(async () => fireEvent.submit(withdrawForm()));
    view.unmount();
    renderWithdraw({ source: "intermediate", initialPosition: intermediatePosition("10") });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Max" })));
    await act(async () => fireEvent.submit(withdrawForm()));
    // SDP answered the first, so the same withdrawal asked again is a new request.
    expect(mocks.withdraw.mock.calls[1]?.[0]).toEqual(mocks.withdraw.mock.calls[0]?.[0]);
    expect(mocks.withdraw.mock.calls[1]?.[1]).not.toBe(mocks.withdraw.mock.calls[0]?.[1]);
  });

  it("keeps a submission's terms and key for a retry when its answer is lost and a read flips the unit", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    mocks.submit.mockRejectedValueOnce(new Error("Response outcome unknown"));
    const { rerender } = renderWithdraw();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm withdrawal" }));
    expect(screen.getByText("Response outcome unknown")).toBeDefined();
    // The next read stops valuing the position: the form still shows the quoted terms.
    rerender(withdraw({ initialPosition: position({ tokenValue: undefined }) }));
    expect(screen.getByLabelText<HTMLInputElement>("Amount").value).toBe("10");
    expect(screen.queryByText("shares")).toBeNull();
    const retry = screen.getByRole("button", { name: "Confirm withdrawal" });
    expect(retry.hasAttribute("disabled")).toBe(false);
    mocks.submit.mockResolvedValue(
      withdrawal({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
    );
    await user.click(retry);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    // The same request under the same key, so SDP answers with the one it already took.
    expect(mocks.submit.mock.calls[1]).toEqual(mocks.submit.mock.calls[0]);
  });

  it("keeps a retry's position under From when the read after its lost answer drops it", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    mocks.submit.mockRejectedValueOnce(new Error("Response outcome unknown"));
    // A third wallet keeps From on screen once Reserve's position leaves the read.
    const ops = position({ id: "position-ops", custodyWalletId: "ops", label: "Ops holding" });
    const { rerender } = renderWithdraw({ positions: [position(), reservePosition(), ops] });
    await choose(user, "From the position of", "Reserve");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm withdrawal" }));
    expect(screen.getByText("Response outcome unknown")).toBeDefined();
    // From must not settle on Treasury by itself: nobody chose it.
    rerender(withdraw({ positions: [position(), ops] }));
    expect(screen.getByRole("combobox", { name: "From the position of" }).textContent).toBe(
      "Reserve"
    );
    mocks.submit.mockResolvedValue(
      withdrawal({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
    );
    await user.click(screen.getByRole("button", { name: "Confirm withdrawal" }));
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.submit.mock.calls[1]).toEqual(mocks.submit.mock.calls[0]);
  });
});

describe("Earn withdraw review", () => {
  async function reviewTen(user: ReturnType<typeof userEvent.setup>, prepared: Operation) {
    mocks.withdraw.mockResolvedValue(prepared);
    renderWithdraw();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
  }

  it("shows a quoted amount in its unit after a read stops valuing the position, until an edit", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    const { rerender } = renderWithdraw();
    const amount = screen.getByLabelText<HTMLInputElement>("Amount");
    await user.type(amount, "10");
    await user.click(review());
    await screen.findByRole("button", { name: "Confirm withdrawal" });
    // The next read counts the position in shares, and nobody edited anything.
    const unpriced = position({ tokenValue: undefined });
    rerender(withdraw({ initialPosition: unpriced, positions: [unpriced] }));
    // The field still reads as the 10 USDC Withdraw sends; what's free in USDC is unknown now.
    expect(amount.value).toBe("10");
    expect(screen.queryByText("shares")).toBeNull();
    expect(screen.queryByRole("button", { name: "Max" })).toBeNull();
    expect(amountHint()).toBe("Balance unavailable. We’ll check it at review.");
    expect(
      screen.getByRole("button", { name: "Confirm withdrawal" }).hasAttribute("disabled")
    ).toBe(false);
    // Typing is an edit: the quote goes, and the digits typed in USDC go with the unit.
    await user.type(amount, "5");
    expect(review()).toBeDefined();
    expect(amount.value).toBe("");
    expect(screen.getByText("shares")).toBeDefined();
    expect(amountHint()).toBe("10.00 shares available");
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reviews a Redeem in wYLDS and USDC, never a shortened mint", async () => {
    const user = userEvent.setup();
    const parRoute: OperationOption = {
      id: "operator_redemption",
      label: "Redemption at par",
      settlement: "delayed",
      estimatedSeconds: null,
      mechanism: "operator_redemption",
      amount: { mint: USDC, value: "5" },
    };
    mocks.withdraw.mockResolvedValue(
      withdrawal({
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "intermediate", mint: WYLDS, value: "5" },
        },
        terms: {
          expiresAt: null,
          estimate: { mint: USDC, value: "5" },
          minimum: null,
          fees: WALLET_FEES,
          options: [parRoute],
          selectedOptionId: parRoute.id,
        },
      })
    );
    renderWithdraw({ source: "intermediate", initialPosition: intermediatePosition("10") });
    await user.type(screen.getByLabelText("Amount"), "5");
    await user.click(review());
    expect(await screen.findByRole("button", { name: "Request withdrawal" })).toBeDefined();
    const section = screen.getByRole("region", { name: "Redeem wYLDS from Prime USDC" });
    expect(within(section).getByText("5.00 USDC")).toBeDefined();
    // The mint is one the token list doesn't know: nothing names it by a shortened address.
    expect(section.textContent).not.toContain("wyld");
  });

  it("prepares SDP's instant route by default and folds the other routes away", async () => {
    const user = userEvent.setup();
    await reviewTen(user, withdrawal());
    // SDP picks the route: none is named.
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      {
        positionId: "position",
        amount: { kind: "token", mint: USDC, value: "10" },
        slippageBps: 50,
      },
      expect.any(String)
    );
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    expect(labels()).toEqual([
      "Estimated proceeds",
      "Slippage tolerance",
      "Minimum received",
      "Paid to",
      "Paid out",
      "Solana network fee",
      "Account rent",
    ]);
    expect(row("Estimated proceeds")).toBe("9.99 USDC");
    expect(tolerance().textContent).toBe("0.5%");
    expect(row("Minimum received")).toBe("9.94 USDC");
    expect(row("Paid to")).toBe("Treasury");
    expect(row("Paid out")).toBe("In the same transaction");
    expect(row("Provider fee")).toBeNull();
    expect(screen.getByText("0.000005 SOL")).toBeDefined();
    expect(screen.getByText("Paid by the source wallet")).toBeDefined();
    expect(row("Account rent")).toBe("May apply if this transaction creates accounts");
    // The queue sits one quiet step away, and none of it shows until asked for.
    expect(
      screen.getByRole("button", { name: "Other ways to withdraw" }).getAttribute("aria-expanded")
    ).toBe("false");
    expect(screen.queryByRole("button", { name: /^Withdraw now/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Request withdrawal/ })).toBeNull();
    // Cancel only closes the section: the preparation left on review moves nothing.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.onClose).toHaveBeenCalledOnce();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("shows proceeds by the review rule while hiding the fee and a below-minimum remainder", async () => {
    const prepared = withdrawal();
    prepared.terms.inputAmount = { mint: SHARES, value: "9.999065" };
    prepared.terms.minimumRemainingShares = { mint: SHARES, value: "0.00187" };
    prepared.terms.providerFee = { mint: USDC, value: "0.001" };
    prepared.terms.estimate = { mint: USDC, value: "9.990001" };
    await reviewTen(userEvent.setup(), prepared);
    await screen.findByRole("button", { name: "Confirm withdrawal" });
    expect(row("Estimated proceeds")).toBe("9.99 USDC");
    expect(row("Provider fee")).toBeNull();
    expect(screen.queryByText("Est. 0.001 USDC")).toBeNull();
    expect(screen.queryByText("Already deducted")).toBeNull();
    expect(screen.queryByText(/You may need at least/)).toBeNull();
    expect(screen.getByText("0.000005 SOL")).toBeDefined();
    expect(row("Account rent")).toBe("May apply if this transaction creates accounts");
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("shows the share input and estimated net proceeds on Max by the review rule", async () => {
    const user = userEvent.setup();
    const held = position({ shares: "6.538246", withdrawableShares: "6.538246", tokenValue: "7" });
    mocks.withdraw.mockResolvedValue(
      withdrawal({
        intent: { kind: "earn.withdraw", positionId: held.id, amount: { kind: "all" } },
        terms: {
          ...withdrawal().terms,
          inputAmount: { mint: SHARES, value: "6.538246" },
          estimate: { mint: USDC, value: "6.999001" },
          providerFee: { mint: USDC, value: "0.001" },
          minimumRemainingShares: { mint: SHARES, value: "0.00187" },
          minimum: null,
        },
      })
    );
    renderWithdraw({ initialPosition: held });
    await user.click(screen.getByRole("button", { name: "Max" }));
    await user.click(review());
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    expect(row("Shares to redeem")).toBe("6.53824 shares");
    expect(row("Estimated proceeds")).toBe("6.999 USDC");
    expect(row("Provider fee")).toBeNull();
    expect(screen.queryByText(/This leaves/)).toBeNull();
    expect(row("Minimum received")).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("leaves unquoted proceeds unknown on a route with no output floor", async () => {
    const user = userEvent.setup();
    const operation = withdrawal();
    operation.terms.estimate = null;
    operation.terms.minimum = null;
    operation.terms.options = [];
    await reviewTen(user, operation);
    await screen.findByRole("button", { name: "Confirm withdrawal" });
    expect(row("Estimated proceeds")).toBe("Quote unavailable");
    expect(row("Minimum received")).toBeNull();
    expect(row("Provider fee")).toBeNull();
    expect(screen.queryByText("No fee")).toBeNull();
  });

  it("uses the built queue amount in both review and route cards after repricing", async () => {
    const user = userEvent.setup();
    const operation = queuedWithdrawal();
    operation.terms.estimate = { mint: USDC, value: "9.969999" };
    await reviewTen(user, operation);
    await screen.findByRole("button", { name: "Request withdrawal" });
    expect(row("Estimated proceeds")).toBe("9.96999 USDC");
    await user.click(screen.getByRole("button", { name: "Other ways to withdraw" }));
    expect(screen.getByText("Est. 9.96999 USDC")).toBeDefined();
    // Cut, never rounded up.
    expect(screen.queryByText("Est. 9.97 USDC")).toBeNull();
    expect(row("Provider fee")).toBeNull();
  });

  it("states a small withdrawal's proceeds and minimum in token units, distinct where two places would match", async () => {
    const user = userEvent.setup();
    const { terms } = withdrawal();
    await reviewTen(
      user,
      withdrawal({
        intent: {
          kind: "earn.withdraw",
          positionId: "position",
          amount: { kind: "token", mint: USDC, value: "0.999999" },
          slippageBps: 50,
        },
        terms: {
          ...terms,
          estimate: { mint: USDC, value: "0.999999" },
          minimum: { mint: USDC, value: "0.994999" },
          options: [directRoute, { ...queueRoute, amount: { mint: USDC, value: "0.997499" } }],
        },
      })
    );
    expect(await screen.findByRole("button", { name: "Confirm withdrawal" })).toBeDefined();
    expect(row("Estimated proceeds")).toBe("0.999999 USDC");
    expect(row("Minimum received")).toBe("0.994999 USDC");
    await user.click(screen.getByRole("button", { name: "Other ways to withdraw" }));
    const queue = screen.getByRole("button", { name: /^Request withdrawal/ });
    expect(within(queue).getByText("Est. 0.997499 USDC")).toBeDefined();
  });

  it("lists every open exit under Other ways to withdraw, each in its own words", async () => {
    const user = userEvent.setup();
    const delayed = (id: string, label: string): OperationOption => ({
      id,
      label,
      settlement: "delayed",
      estimatedSeconds: null,
      mechanism: id,
    });
    const { terms } = withdrawal();
    await reviewTen(
      user,
      withdrawal({
        terms: {
          ...terms,
          options: [
            directRoute,
            delayed("provider_order", "Provider redemption"),
            delayed("operator_redemption", "Redemption at par"),
            queueRoute,
          ],
        },
      })
    );
    await user.click(await screen.findByRole("button", { name: "Other ways to withdraw" }));
    const routes = within(screen.getByRole("group", { name: "Other ways to withdraw" }));
    // The API's English labels never show: each route reads by the dashboard's copy for its id.
    expect(routes.getAllByRole("button").map((card) => card.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      "false",
      "false",
    ]);
    for (const name of [
      /^Withdraw now/,
      /^Provider redemption/,
      /^Redeem at par/,
      /^Request withdrawal/,
    ]) {
      expect(routes.getByRole("button", { name })).toBeDefined();
    }
    expect(routes.queryByText("Redemption at par")).toBeNull();
    expect(mocks.withdraw).toHaveBeenCalledOnce();
  });

  it("prepares another route only on a press of its card, then states the queue's dates in UTC", async () => {
    // Only the clock is pinned: setTimeout stays real, so user-event settles as usual.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const user = userEvent.setup();
    mocks.refresh.mockResolvedValue(queuedWithdrawal({ actionId: "queued", version: 2 }));
    const direct = withdrawal();
    direct.terms.providerFee = { mint: USDC, value: "0.000000" };
    await reviewTen(user, direct);
    await user.click(await screen.findByRole("button", { name: "Other ways to withdraw" }));
    expect(row("Provider fee")).toBeNull();
    const routes = within(screen.getByRole("group", { name: "Other ways to withdraw" }));
    expect(routes.getByRole("button", { name: /^Withdraw now/ }).getAttribute("aria-pressed")).toBe(
      "true"
    );
    const queue = routes.getByRole("button", { name: /^Request withdrawal/ });
    expect(queue.getAttribute("aria-pressed")).toBe("false");
    expect(mocks.refresh).not.toHaveBeenCalled();
    await user.click(queue);
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1, optionId: "solver_queue" },
      expect.any(String)
    );
    expect(await screen.findByRole("button", { name: "Request withdrawal" })).toBeDefined();
    expect(
      routes.getByRole("button", { name: /^Request withdrawal/ }).getAttribute("aria-pressed")
    ).toBe("true");
    // A queue takes no tolerance: a solver pays the amount quoted, after its discount.
    expect(labels()).toEqual([
      "Estimated proceeds",
      "You accept less",
      "Payment can start after",
      "Get shares back after",
      "Paid to",
      "Solana network fee",
      "Account rent",
    ]);
    expect(row("Estimated proceeds")).toBe("9.97 USDC");
    expect(row("You accept less")).toBe("0.25%");
    expect(row("Provider fee")).toBeNull();
    expect(screen.queryByText("No fee")).toBeNull();
    // Under review, the dates count from now: 3 days, then the 5-day window to fill.
    expect(row("Payment can start after")).toBe(utc("2026-12-13T12:00:00.000Z"));
    expect(row("Get shares back after")).toBe(utc("2026-12-18T12:00:00.000Z"));
    expect(
      screen.getByText(
        "Your shares are set aside while the provider completes the withdrawal. If it doesn't, you can get your shares back after the date shown."
      )
    ).toBeDefined();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("says Not published yet where the queue states no wait", async () => {
    const user = userEvent.setup();
    const { terms } = queuedWithdrawal();
    await reviewTen(
      user,
      queuedWithdrawal({
        terms: { ...terms, options: [{ ...queueRoute, estimatedSeconds: null }] },
      })
    );
    expect(await screen.findByRole("button", { name: "Request withdrawal" })).toBeDefined();
    expect(row("Payment can start after")).toBe("Not published yet");
    expect(row("Get shares back after")).toBe("Not published yet");
  });
});

describe("Earn get shares back", () => {
  const recovery: OperationOption = {
    id: "recover_expired_escrow:request",
    label: "Recover expired escrowed shares",
    settlement: "instant",
    estimatedSeconds: null,
    mechanism: "recover_expired_escrow",
    amount: { mint: SHARES, value: "10" },
    minimum: { mint: SHARES, value: "10" },
  };

  /** SDP's answer to Get shares back: the recovery on record beside the exit still open. */
  function recoveryChoice(options: OperationOption[] = [recovery, directRoute]): Operation {
    return withdrawal({
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
        slippageBps: 50,
      },
      nextAction: { type: "select_option" },
      terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options },
    });
  }

  it("prepares All as it opens, takes the lone recovery, then waits for its own press", async () => {
    const user = userEvent.setup();
    const choice = recoveryChoice();
    const prepared = withdrawal({
      ...choice,
      actionId: "recovery",
      version: 2,
      nextAction: { type: "submit" },
      terms: { ...choice.terms, fees: WALLET_FEES, selectedOptionId: recovery.id },
    });
    mocks.withdraw.mockResolvedValue(choice);
    mocks.refresh.mockResolvedValue(prepared);
    renderWithdraw({ recover: {}, initialPosition: escrowed() });
    expect(screen.getByRole("region", { name: "Get shares back" })).toBeDefined();
    // Nothing to fill in: SDP prepares All as the section opens.
    expect(screen.queryByLabelText("Amount")).toBeNull();
    expect(screen.getByText("Preparing the terms")).toBeDefined();
    expect(mocks.withdraw).toHaveBeenCalledExactlyOnceWith(
      { positionId: "position", amount: { kind: "all" }, slippageBps: 50 },
      expect.any(String)
    );
    // The member asked for the shares, so SDP's one recovery is prepared for review.
    expect(await screen.findByRole("button", { name: "Get shares back" })).toBeDefined();
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1, optionId: recovery.id },
      expect.any(String)
    );
    expect(row("You get back")).toBe("10.00 shares");
    expect(row("Returned to")).toBe("Treasury");
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.submit.mockResolvedValue(
      withdrawal({
        ...prepared,
        status: "submitted",
        nextAction: { type: "wait", reason: "Confirming" },
      })
    );
    await user.click(screen.getByRole("button", { name: "Get shares back" }));
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "recovery", version: 2 },
      expect.any(String)
    );
    // Its toast reads Returning shares from here; the section closes.
    expect(handedOff().operation.status).toBe("submitted");
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("keeps the terms it prepared when a later read stops valuing the position", async () => {
    const choice = recoveryChoice();
    mocks.withdraw.mockResolvedValue(choice);
    mocks.refresh.mockResolvedValue(
      withdrawal({
        ...choice,
        actionId: "recovery",
        version: 2,
        nextAction: { type: "submit" },
        terms: { ...choice.terms, fees: WALLET_FEES, selectedOptionId: recovery.id },
      })
    );
    const { rerender } = renderWithdraw({ recover: {}, initialPosition: escrowed() });
    expect(await screen.findByRole("button", { name: "Get shares back" })).toBeDefined();
    // A recovery asks for every share, so a read that counts in shares leaves its terms be.
    const unvalued = position({ shares: "0", withdrawableShares: "0", tokenValue: undefined });
    rerender(withdraw({ recover: {}, initialPosition: unvalued }));
    expect(screen.getByRole("button", { name: "Get shares back" })).toBeDefined();
    expect(row("You get back")).toBe("10.00 shares");
    expect(mocks.withdraw).toHaveBeenCalledOnce();
  });

  it("leaves the choice to the member when SDP offers more than one recovery", async () => {
    const release: OperationOption = {
      id: "release_current_redemption:request",
      label: "Release current pending redemption",
      settlement: "instant",
      estimatedSeconds: null,
      mechanism: "release_current_redemption",
    };
    mocks.withdraw.mockResolvedValue(recoveryChoice([recovery, release, directRoute]));
    renderWithdraw({ recover: {}, initialPosition: escrowed() });
    const routes = within(await screen.findByRole("group", { name: "Choose how to withdraw" }));
    await act(async () => {});
    expect(routes.getAllByRole("button")).toHaveLength(3);
    expect(mocks.refresh).not.toHaveBeenCalled();
    // A route still to be chosen names only where the money stands.
    expect(labels()).toEqual(["From"]);
    expect(row("From")).toBe("Treasury");
  });

  it("shows the API's refusal when nothing is recoverable yet, and retries the same request", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockRejectedValue(new Error("Withdrawals are unavailable right now."));
    renderWithdraw({ recover: {}, initialPosition: escrowed() });
    expect(await screen.findByText("Withdrawals are unavailable right now.")).toBeDefined();
    // The API stores no 400, so the same key prepares afresh once the escrow expires.
    await user.click(review());
    expect(mocks.withdraw).toHaveBeenCalledTimes(2);
    expect(mocks.withdraw.mock.calls[1]).toEqual(mocks.withdraw.mock.calls[0]);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("Earn withdraw outcome", () => {
  async function submitWithdrawal(
    user: ReturnType<typeof userEvent.setup>,
    prepared: Operation,
    submitted: Operation,
    submitLabel: string
  ) {
    mocks.withdraw.mockResolvedValue(prepared);
    mocks.submit.mockResolvedValue(submitted);
    renderWithdraw();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: submitLabel }));
  }

  it("keeps a submission's answer when a read during it stops valuing the position", async () => {
    const user = userEvent.setup();
    const submission = Promise.withResolvers<Operation>();
    mocks.withdraw.mockResolvedValue(withdrawal());
    mocks.submit.mockReturnValue(submission.promise);
    const { rerender } = renderWithdraw();
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm withdrawal" }));
    const unvalued = position({ tokenValue: undefined });
    rerender(withdraw({ initialPosition: unvalued }));
    await act(async () =>
      submission.resolve(
        withdrawal({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
      )
    );
    expect(handedOff().operation.status).toBe("submitted");
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("names the wallet it took from when the read during it drops that position", async () => {
    const user = userEvent.setup();
    const submission = Promise.withResolvers<Operation>();
    mocks.withdraw.mockResolvedValue(withdrawal());
    mocks.submit.mockReturnValue(submission.promise);
    // A third wallet keeps From on screen once Reserve's position leaves the read.
    const ops = position({ id: "position-ops", custodyWalletId: "ops", label: "Ops holding" });
    const { rerender } = renderWithdraw({ positions: [position(), reservePosition(), ops] });
    await choose(user, "From the position of", "Reserve");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await user.click(await screen.findByRole("button", { name: "Confirm withdrawal" }));
    // The select then settles on Treasury by itself; nobody chose it.
    rerender(withdraw({ positions: [position(), ops] }));
    await act(async () =>
      submission.resolve(
        withdrawal({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } })
      )
    );
    expect(handedOff().names.wallet).toBe("Reserve");
  });

  it("hands an instant withdrawal to its toast, naming the strategy and wallet, and closes", async () => {
    const user = userEvent.setup();
    await submitWithdrawal(
      user,
      withdrawal(),
      withdrawal({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } }),
      "Confirm withdrawal"
    );
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      "operation",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
    const submission = handedOff();
    expect(submission.names).toEqual({
      strategy: strategy.name,
      provider: strategy.provider,
      wallet: "Treasury",
    });
    // SDP is confirming it, so the toast loads and the record's Withdraw spins.
    expect(submission.moving).toBe(true);
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("hands a queued withdrawal request to its toast", async () => {
    const user = userEvent.setup();
    await submitWithdrawal(
      user,
      queuedWithdrawal(),
      queuedWithdrawal({ status: "submitted", nextAction: { type: "wait", reason: "Confirming" } }),
      "Request withdrawal"
    );
    expect(handedOff().operation.status).toBe("submitted");
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("hands work that waits on the custody provider to its toast, which does not load", async () => {
    const user = userEvent.setup();
    await submitWithdrawal(
      user,
      withdrawal(),
      withdrawal({
        status: "awaiting_signature",
        nextAction: {
          type: "sign_in_provider",
          provider: "Fireblocks",
          providerTransactionId: "provider-transaction",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          instructions: "Approve the withdrawal in the Fireblocks console.",
          handoffUrl: "https://custody.example/transactions/provider-transaction",
        },
      }),
      "Confirm withdrawal"
    );
    // A person approves it elsewhere: the toast says so and stays, and Withdraw stays pressable.
    expect(handedOff().moving).toBe(false);
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("hands a withdrawal that failed on submission to its toast too, which says why", async () => {
    const user = userEvent.setup();
    await submitWithdrawal(
      user,
      withdrawal(),
      withdrawal({
        status: "failed",
        nextAction: null,
        error: { code: "SUBMISSION_FAILED", message: "The vault paid less than the minimum." },
      }),
      "Confirm withdrawal"
    );
    expect(handedOff().operation.status).toBe("failed");
    expect(handedOff().moving).toBe(false);
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });
});

describe("payout stablecoin", () => {
  const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
  const mainnet = { ...strategy, cluster: "mainnet-beta" } as const;
  const menu = () => screen.queryByRole("button", { name: "More options" });
  /** Receive as, where the position read says payout swaps are offered, naming its choice. */
  async function receiveAs(token: string) {
    const field = await screen.findByRole("combobox", { name: "Receive as" });
    await waitFor(() => expect(field.textContent).toBe(token));
    return field;
  }
  /** Opens More options, which holds Receive as while the payout is the position's token. */
  async function openMoreOptions(user: ReturnType<typeof userEvent.setup>) {
    const toggle = await screen.findByRole("button", { name: "More options" });
    await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Receive as" })).toBeNull());
    await user.click(toggle);
  }

  /** A position as the holdings read returns it, carrying the payout SDP suggests. */
  function suggesting(
    suggestedPayoutMint: string | null,
    changes: Partial<EarnVaultPosition> = {}
  ): EarnVaultPosition {
    return position({ ...changes, suggestedPayoutMint });
  }
  /** Reserve, as the holdings read returns it, carrying the payout SDP suggests. */
  function reserveSuggesting(id: string, suggestedPayoutMint: string | null) {
    return { ...reservePosition(), id, suggestedPayoutMint };
  }

  it("keeps the unit plain where no swap can pay out", () => {
    renderWithdraw();
    expect(menu()).toBeNull();
    renderWithdraw({ strategy: { ...strategy, cluster: "devnet" } });
    expect(menu()).toBeNull();
  });

  it("keeps the unit plain where the deployment doesn't offer payout swaps", () => {
    // The positions read leaves suggestedPayoutMint out where payout swaps aren't offered.
    renderWithdraw({ strategy: mainnet, initialPosition: position({ id: "position-off" }) });
    expect(menu()).toBeNull();
  });

  it("offers the stablecoins apart from the amount, defaulting to the one deposits were swapped from", async () => {
    const user = userEvent.setup();
    const read = vi.spyOn(earnDashboardClient, "position");
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw({ strategy: mainnet, initialPosition: suggesting(USDT) });
    // A suggested payout other than the position's token opens More options on its own, so the
    // swap is never chosen out of sight.
    await receiveAs("USDT");
    expect(menu()?.getAttribute("aria-expanded")).toBe("true");
    // The suggestion comes with the position: the form reads no position detail of its own.
    expect(read).not.toHaveBeenCalled();
    // The amount stays in the position's token.
    expect(screen.getByLabelText("Amount").closest("div")?.parentElement?.textContent).toContain(
      "USDC"
    );

    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).toMatchObject({
      amount: { kind: "token", mint: USDC, value: "10" },
      payoutMint: USDT,
    });
  });

  it("follows the suggestion a refreshed positions read brings, since a later deposit can change it", async () => {
    const user = userEvent.setup();
    const props = {
      strategy: mainnet,
      initialPosition: suggesting(USDT, { id: "position-refreshed" }),
    };
    const view = renderWithdraw(props);
    await receiveAs("USDT");

    // A USDC-funded deposit landed since: deposits no longer share one funding token.
    const refreshed = suggesting(null, { id: "position-refreshed" });
    view.rerender(withdraw({ ...props, initialPosition: refreshed, positions: [refreshed] }));
    await openMoreOptions(user);
    await receiveAs("USDC");
  });

  it("pays a position without a suggestion in its own token after From switches", async () => {
    const user = userEvent.setup();
    const treasury = suggesting(USDT, { id: "position-treasury" });
    const reserve = { ...reservePosition(), id: "position-switched" };
    mocks.withdraw.mockResolvedValue(withdrawal());
    render(
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>
        {withdraw({ strategy: mainnet, initialPosition: treasury, positions: [treasury, reserve] })}
      </SWRConfig>
    );
    await receiveAs("USDT");
    await choose(user, "From the position of", "Reserve");
    // Reserve's read carries no suggestion field, so its withdrawal pays in its own token.
    await waitFor(() => expect(menu()).toBeNull());
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).not.toHaveProperty("payoutMint");
  });

  it("reopens More options when another position's payout would swap, after it was closed", async () => {
    const user = userEvent.setup();
    const treasury = suggesting(null, { id: "position-closed-plain" });
    const reserve = reserveSuggesting("position-closed-swap", USDT);
    renderWithdraw({
      strategy: mainnet,
      initialPosition: treasury,
      positions: [treasury, reserve],
    });
    await openMoreOptions(user);
    await receiveAs("USDC");
    await user.click(screen.getByRole("button", { name: "More options" }));
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Receive as" })).toBeNull());

    await choose(user, "From the position of", "Reserve");
    // Reserve's deposits were swapped from USDT: its payout swaps, so the choice shows.
    await receiveAs("USDT");
    expect(menu()?.getAttribute("aria-expanded")).toBe("true");
  });

  it("drops a payout chosen for one position when From switches to another", async () => {
    const user = userEvent.setup();
    const treasury = suggesting(null, { id: "position-chose-usdg" });
    const reserve = reserveSuggesting("position-suggests-usdt", USDT);
    renderWithdraw({
      strategy: mainnet,
      initialPosition: treasury,
      positions: [treasury, reserve],
    });
    await openMoreOptions(user);
    await user.click(await receiveAs("USDC"));
    await user.click(await screen.findByRole("option", { name: "USDG" }));
    await receiveAs("USDG");

    await choose(user, "From the position of", "Reserve");
    // Reserve's own suggestion applies, not the payout chosen for Treasury.
    await receiveAs("USDT");
  });

  it("pays in the position's token until another is chosen", async () => {
    const user = userEvent.setup();
    mocks.withdraw.mockResolvedValue(withdrawal());
    renderWithdraw({ strategy: mainnet, initialPosition: suggesting(null) });
    // Paying in the position's token keeps Receive as folded under More options.
    await openMoreOptions(user);
    await user.click(await receiveAs("USDC"));
    expect((await screen.findAllByRole("option")).map((item) => item.textContent)).toEqual([
      "USDC",
      "USDG",
      "PYUSD",
      "USDT",
    ]);
    await user.click(screen.getByRole("option", { name: "USDC" }));
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    expect(mocks.withdraw.mock.calls[0]?.[0]).not.toHaveProperty("payoutMint");
  });

  it("shows the payout swap, what it is quoted to pay and the least it pays", async () => {
    const user = userEvent.setup();
    const prepared = withdrawal();
    prepared.terms.payout = {
      swapInput: { mint: USDC, value: "9.94" },
      quotedOutput: { mint: USDT, value: "9.938" },
      minimumOutput: { mint: USDT, value: "9.918" },
    };
    mocks.withdraw.mockResolvedValue(prepared);
    renderWithdraw({ strategy: mainnet, initialPosition: suggesting(USDT) });
    await receiveAs("USDT");
    await user.type(screen.getByLabelText("Amount"), "10");
    await user.click(review());
    await screen.findByRole("button", { name: "Confirm withdrawal" });
    expect(labels()).toEqual([
      "Estimated proceeds",
      "Slippage tolerance",
      "Minimum received",
      "Swap",
      "You receive",
      "Minimum USDT received",
      "Paid to",
      "Paid out",
      "Solana network fee",
      "Account rent",
    ]);
    expect(row("Swap")).toBe("9.94 USDC to USDT, in the same transaction");
    expect(row("You receive")).toBe("9.938 USDT");
    expect(row("Minimum USDT received")).toBe("9.918 USDT");
  });
});
