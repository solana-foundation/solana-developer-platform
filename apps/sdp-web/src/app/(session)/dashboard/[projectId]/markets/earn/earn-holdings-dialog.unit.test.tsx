// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import * as earnOperations from "@/lib/earn-operations";
import { testCancellation, testPendingWithdrawal } from "@/test/earn-operations";
import { EarnMovementReviewDialog } from "./earn-holdings-dialog";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useCanWrite: () => true,
  useOptionalDashboardWorkspace: () => ({ selectedProjectId: "project" }),
}));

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

it("links a pending withdrawal's review to where it is cancelled", async () => {
  const withdrawal = testPendingWithdrawal();
  renderReview(withdrawal, [withdrawal]);
  const cancel = await screen.findByRole("link", { name: "Cancel withdrawal" });
  // No shelf lists its strategy here, so Strategies holds the position.
  expect(cancel.getAttribute("href")).toBe(
    "/dashboard/prj_test_sandbox/markets/earn?cancel=withdrawal-1"
  );
});

it("shows settlement once, without a second progress line", async () => {
  const withdrawal = testPendingWithdrawal(
    { nextAction: { type: "wait", reason: "Waiting for provider settlement" } },
    "solver_queue"
  );
  renderReview(withdrawal, [withdrawal]);
  expect(await screen.findByText("Waiting for settlement")).toBeDefined();
  expect(screen.queryByText("Waiting for provider settlement")).toBeNull();
  expect(screen.queryByText("Waiting for the provider to confirm payment.")).toBeNull();
  expect(screen.queryByText(/Progress continues/)).toBeNull();
});

it("shows the full reason when a transaction expired before signing", async () => {
  const message = "The transaction expired before signing";
  const withdrawal = testPendingWithdrawal({
    status: "failed",
    error: { code: "TRANSACTION_EXPIRED", message },
    nextAction: null,
    resourceRef: null,
    result: null,
    canCancel: false,
  });
  renderReview(withdrawal, [withdrawal]);
  expect(await screen.findByText(message)).toBeDefined();
  expect(screen.queryByText("Failed")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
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
