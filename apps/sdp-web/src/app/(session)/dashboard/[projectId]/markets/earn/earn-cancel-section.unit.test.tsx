// @vitest-environment jsdom

import type { EarnVaultPosition } from "@sdp/types/earn";
import { OPERATION_NETWORK_FEE_KIND, type Operation } from "@sdp/types/operations";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { formatDateTime } from "@/lib/date-format";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import * as earnOperations from "@/lib/earn-operations";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import {
  TEST_SHARE_MINT,
  testCancellation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { EarnCancelSection } from "./earn-cancel-section";
import { focusEarnSectionHeading } from "./earn-section-focus";
import { earnSubmissionsForTest, resetEarnSubmissionsForTest } from "./earn-submissions";

const mocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  submit: vi.fn(),
  onClose: vi.fn(),
  onPendingChange: vi.fn(),
}));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => ({ selectedProjectId: "project" }),
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));

/** A position whose every share is set aside for its withdrawal. */
const position: EarnVaultPosition = {
  id: "position-1",
  provider: "veda",
  providerReference: "vault",
  label: "Treasury holding",
  custodyWalletId: "wallet-1",
  tokenMint: requiredWellKnownMint("USDC", "mainnet-beta"),
  shareMint: TEST_SHARE_MINT,
  feeSponsored: false,
  createdAt: "2026-11-01T00:00:00Z",
  closedAt: null,
  shares: "0",
};

/** The cancellation as SDP prepares it for a custody wallet: reviewed, and nothing sent. */
function prepared(withdrawal: Operation): Operation {
  const cancellation = testCancellation(withdrawal, {
    status: "prepared",
    nextAction: { type: "submit" },
    resourceRef: null,
  });
  return {
    ...cancellation,
    terms: {
      ...cancellation.terms,
      fees: [{ kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005" }],
    },
  };
}

function cancelSection(
  withdrawal: Operation,
  provider = "veda",
  listed = withdrawal,
  wallet = "Treasury"
) {
  return (
    <EnglishTestI18n>
      <EarnCancelSection
        withdrawal={withdrawal}
        operations={[listed]}
        position={position}
        strategy={{ name: "Prime USDC", provider, shareMint: TEST_SHARE_MINT }}
        walletName={() => wallet}
        headingRef={focusEarnSectionHeading}
        onClose={mocks.onClose}
        onPendingChange={mocks.onPendingChange}
      />
    </EnglishTestI18n>
  );
}

const renderCancel = (withdrawal: Operation, provider?: string) =>
  render(cancelSection(withdrawal, provider));

/** The summary's rows, in order, each as its label and value. */
const rows = () =>
  Object.fromEntries(
    [...document.querySelectorAll("dt")].map((label) => [
      label.textContent,
      label.nextElementSibling?.textContent,
    ])
  );

const cancelButton = () => screen.getByRole("button", { name: /^Cancel withdrawal/ });
const closeButton = () => screen.getByRole("button", { name: "Keep withdrawal" });

beforeEach(() => {
  // The section shows the operation it holds; the shared feed's reads are not under test.
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation((_id, initial) => ({
    operation: initial,
    error: undefined,
    refresh: async () => undefined,
    update: async () => undefined,
  }));
  vi.spyOn(earnDashboardClient, "cancel").mockImplementation(mocks.cancel);
  vi.spyOn(earnDashboardClient, "submit").mockImplementation(mocks.submit);
  sessionStorage.clear();
  resetIdempotencyKeyStoresForTests();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
  resetEarnSubmissionsForTest();
});

describe("Earn cancel section", () => {
  it("keeps the fee together and lets a long wallet label wrap below it", async () => {
    const withdrawal = testUnpaidWithdrawal();
    const label = "Treasury".repeat(12);
    mocks.cancel.mockResolvedValue(prepared(withdrawal));
    render(cancelSection(withdrawal, "veda", withdrawal, label));
    const payer = await screen.findByText(`Paid by ${label}`);
    expect(payer.classList.contains("wrap-anywhere")).toBe(true);
    expect(payer.classList.contains("whitespace-normal")).toBe(true);
    expect(screen.getByText("0.000005 SOL").classList.contains("whitespace-nowrap")).toBe(true);
  });

  it("prepares as it opens, says what comes back, and sends it only on its own press", async () => {
    const user = userEvent.setup();
    const withdrawal = testUnpaidWithdrawal();
    const preparation = Promise.withResolvers<Operation>();
    mocks.cancel.mockReturnValue(preparation.promise);
    renderCancel(withdrawal);
    // Nothing to fill in: the whole section is drawn, waiting only on SDP's figures.
    expect(screen.getByRole("region", { name: "Cancel withdrawal" })).toBeDefined();
    expect(screen.getByText("Your shares return to this position.")).toBeDefined();
    // What comes back is SDP's to say, so its row holds a place until then.
    expect(rows()).toMatchObject({
      Amount: "$100.00 USDC",
      Requested: formatDateTime(
        "en",
        Intl.DateTimeFormat().resolvedOptions().timeZone,
        withdrawal.createdAt
      ),
      "You get back": "\u00a0",
      Wallet: "Treasury",
    });
    expect(cancelButton().getAttribute("aria-busy")).toBe("true");
    expect(closeButton().matches(":disabled, [aria-disabled=true]")).toBe(true);
    expect(mocks.onPendingChange).toHaveBeenLastCalledWith(true);
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("withdrawal-1", expect.any(String));

    await act(async () => preparation.resolve(prepared(withdrawal)));
    // The section prepared by itself, so the reader stays on the heading they are reading.
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Cancel withdrawal" }));
    expect(rows()["You get back"]).toBe("95.00 shares");
    expect(rows()["Solana network fee"]).toContain("0.000005 SOL");
    expect(screen.getByText("Paid by Treasury")).toBeTruthy();
    expect(mocks.onPendingChange).toHaveBeenLastCalledWith(false);
    expect(mocks.submit).not.toHaveBeenCalled();

    const submitted = testCancellation(withdrawal);
    mocks.submit.mockResolvedValue(submitted);
    await user.click(cancelButton());
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      "cancel-withdrawal-1",
      { actionId: "action", version: 1 },
      expect.any(String)
    );
    // A toast follows it from here, and the section closes.
    expect(earnSubmissionsForTest()).toEqual([
      expect.objectContaining({
        operation: submitted,
        strategy: "Prime USDC",
        moving: true,
      }),
    ]);
    expect(mocks.onClose).toHaveBeenCalledOnce();
  });

  it("says a redemption leaves its own token here, and states no amount for it", async () => {
    const withdrawal = testPendingWithdrawal();
    mocks.cancel.mockResolvedValue(prepared(withdrawal));
    renderCancel(withdrawal, "hastra");
    expect(
      await screen.findByText("You keep wYLDS in your wallet. Redeem it again in a few minutes.")
    ).toBeDefined();
    expect(screen.getByRole("button", { name: /wYLDS.*restore PRIME/ })).toBeTruthy();
    expect(rows()).toMatchObject({ Amount: "$100.00 USDC", Wallet: "Treasury" });
    expect(rows()).not.toHaveProperty("You get back");
    await act(async () => {});
  });

  it("says why SDP refused, and tries again under the same key", async () => {
    const user = userEvent.setup();
    const withdrawal = testUnpaidWithdrawal();
    mocks.cancel.mockRejectedValueOnce(
      new EarnApiError(409, "CONFLICT", "The request is already closed.")
    );
    renderCancel(withdrawal);
    expect(await screen.findByText("The request is already closed.")).toBeDefined();
    expect(rows()).not.toHaveProperty("You get back");
    expect(screen.queryByRole("button", { name: "Cancel withdrawal" })).toBeNull();
    expect(closeButton().matches(":disabled, [aria-disabled=true]")).toBe(false);
    mocks.cancel.mockResolvedValueOnce(prepared(withdrawal));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Cancel withdrawal" })).toBeDefined();
    expect(screen.queryByText("The request is already closed.")).toBeNull();
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
    expect(mocks.cancel.mock.calls[1]).toEqual(mocks.cancel.mock.calls[0]);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("never cancels on Enter held on Try again", async () => {
    const user = userEvent.setup();
    const withdrawal = testUnpaidWithdrawal();
    mocks.cancel.mockRejectedValueOnce(
      new EarnApiError(409, "CONFLICT", "The request is already closed.")
    );
    mocks.cancel.mockResolvedValueOnce(prepared(withdrawal));
    renderCancel(withdrawal);
    (await screen.findByRole("button", { name: "Try again" })).focus();
    await user.keyboard("{Enter>30/}");
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(cancelButton()).toBeDefined();
    expect(document.activeElement).toBe(screen.getByLabelText("Terms"));
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
  });

  it("closes once its provider pays the withdrawal, never while SDP is answering", async () => {
    const withdrawal = testPendingWithdrawal();
    const preparation = Promise.withResolvers<Operation>();
    mocks.cancel.mockReturnValue(preparation.promise);
    const { rerender } = renderCancel(withdrawal, "hastra");
    const paid = testPendingWithdrawal({ status: "completed", canCancel: false });
    rerender(cancelSection(withdrawal, "hastra", paid));
    expect(mocks.onClose).not.toHaveBeenCalled();
    await act(async () => preparation.reject(new Error("The request is already closed.")));
    expect(mocks.onClose).toHaveBeenCalledOnce();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("closes without moving anything", async () => {
    const user = userEvent.setup();
    const withdrawal = testUnpaidWithdrawal();
    mocks.cancel.mockResolvedValue(prepared(withdrawal));
    renderCancel(withdrawal);
    await act(async () => {});
    await user.click(closeButton());
    expect(mocks.onClose).toHaveBeenCalledOnce();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(earnSubmissionsForTest()).toEqual([]);
  });
});
