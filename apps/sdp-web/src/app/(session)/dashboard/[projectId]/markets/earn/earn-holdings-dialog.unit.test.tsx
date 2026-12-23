// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import * as earnOperations from "@/lib/earn-operations";
import { testCancellation, testPendingWithdrawal } from "@/test/earn-operations";
import { EarnMovementReviewDialog } from "./earn-holdings-dialog";
import { earnReviewModal } from "./earn-section-preload";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useCanWrite: () => true,
  useOptionalDashboardWorkspace: () => ({ selectedProjectId: "project" }),
}));

// Activity loads the review ahead too. Loaded on first open, it can outlast a query under load.
beforeAll(async () => {
  await earnReviewModal.preload();
});
beforeEach(() => {
  // The dialog follows the operations it is given; the shared feed's reads are not under test.
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation((_id, initial) => ({
    operation: initial,
    error: undefined,
    refresh: async () => undefined,
    update: async () => undefined,
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderReview(movement: Operation, operations: readonly Operation[]) {
  return render(
    <EnglishTestI18n>
      <EarnMovementReviewDialog
        movement={movement}
        onClose={() => {}}
        onUpdated={() => {}}
        operations={operations}
        positions={[]}
        strategies={[]}
      />
    </EnglishTestI18n>
  );
}

it("takes focus as it opens and hands it back to the row on close", async () => {
  // A frame can come before the dialog's second render, so the first one asked for runs at once.
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => {
    frame(0);
    return 0;
  });
  const row = document.body.appendChild(document.createElement("button"));
  row.focus();
  const withdrawal = testPendingWithdrawal();
  const view = renderReview(withdrawal, [withdrawal]);
  const heading = await screen.findByRole("heading", { name: "Withdrawal" });
  expect(document.activeElement).toBe(heading);
  view.unmount();
  expect(document.activeElement).toBe(row);
  row.remove();
});

it("links a pending withdrawal's review to where it is cancelled", async () => {
  const withdrawal = testPendingWithdrawal();
  renderReview(withdrawal, [withdrawal]);
  const cancel = await screen.findByRole("link", { name: "Cancel withdrawal" });
  // No shelf lists its strategy here, so Strategies holds the position.
  expect(cancel.getAttribute("href")).toBe(
    "/dashboard/prj_test_sandbox/markets/earn?cancel=withdrawal-1"
  );
});

it("says a withdrawal is pending in its row's word, with nothing about the wait beside it", async () => {
  const withdrawal = testPendingWithdrawal(
    { nextAction: { type: "wait", reason: "Waiting for provider settlement" } },
    "solver_queue"
  );
  renderReview(withdrawal, [withdrawal]);
  expect(await screen.findByText("Withdrawal pending")).toBeDefined();
  expect(screen.queryByText(/waiting/i)).toBeNull();
});

it.each([
  ["SIGNING_REJECTED", "Withdrawal failed", "The fee sponsor rejected this transaction."],
  // The program's own error reads as a code, so its line says what it means. The network fee was
  // still paid, so it never says nothing moved.
  ["TRANSACTION_FAILED", "Withdrawal failed", "Rejected on chain. No funds moved."],
  // Its word is the reason, so its line says what that means for the money.
  ["TRANSACTION_EXPIRED", "Expired", "No funds moved."],
])("says how a withdrawal that ended in %s ended, once", async (code, word, line) => {
  const withdrawal = testPendingWithdrawal({
    status: "failed",
    error: { code, message: "The fee sponsor rejected this transaction." },
    nextAction: null,
    resourceRef: null,
    result: null,
    canCancel: false,
  });
  renderReview(withdrawal, [withdrawal]);
  expect(await screen.findByText(word)).toBeDefined();
  expect(screen.getAllByText(line)).toHaveLength(1);
  expect(screen.queryByRole("link", { name: "Cancel withdrawal" })).toBeNull();
});

it("shows the cancellation in a withdrawal's place, so its approval can be acted on", async () => {
  const withdrawal = testPendingWithdrawal();
  const cancellation = testCancellation(withdrawal, {
    status: "awaiting_signature",
    nextAction: {
      type: "sign_in_provider",
      provider: "fireblocks",
      providerTransactionId: "proposal",
      instructions: "Approve it in Fireblocks",
      handoffUrl: null,
    },
  });
  renderReview(withdrawal, [cancellation, withdrawal]);
  expect(await screen.findByText("Approve it in Fireblocks")).toBeDefined();
  expect(screen.queryByRole("link", { name: "Cancel withdrawal" })).toBeNull();
});
