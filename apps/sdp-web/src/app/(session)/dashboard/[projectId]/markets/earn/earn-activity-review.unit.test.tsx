// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import * as earnOperations from "@/lib/earn-operations";
import { testEarnOperationsFeed, testPendingWithdrawal } from "@/test/earn-operations";
import { EarnMovementReviewDialog } from "./earn-holdings-dialog";
import { EarnMovements } from "./earn-movements";

// In a file of its own: once any test loads the review's code it stays loaded, which would hide
// an Activity that no longer loads it ahead.

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useCanWrite: () => true,
}));

const feed = testEarnOperationsFeed({ operations: [testPendingWithdrawal()] });

/** Activity and its one dialog, as the holdings workspace mounts them. */
function Activity() {
  const [reviewed, setReviewed] = useState<Operation | null>(null);
  return (
    <EnglishTestI18n>
      <EarnMovements
        link={{ movementId: null, operation: undefined }}
        onReview={setReviewed}
        positions={[]}
        shelf={[]}
        strategies={[]}
        wallets={[]}
      />
      <EarnMovementReviewDialog
        movement={reviewed}
        onClose={() => setReviewed(null)}
        onUpdated={() => undefined}
        operations={feed.operations}
        positions={[]}
        strategies={[]}
      />
    </EnglishTestI18n>
  );
}

it("opens a row's review at once, never its loading dialog, after a moment idle", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(earnOperations, "useEarnOperations").mockReturnValue(feed);
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation((_id, initial) => ({
    operation: initial,
    error: undefined,
    refresh: async () => undefined,
    update: async () => undefined,
  }));
  render(<Activity />);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.dynamicImportSettled();

  fireEvent.click(screen.getByRole("button", { name: "Review Withdrawal" }));
  expect(screen.queryByRole("dialog", { name: "Loading…" })).toBeNull();
  expect(screen.getByRole("dialog", { name: "Withdrawal" })).toBeDefined();
});
