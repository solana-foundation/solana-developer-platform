// @vitest-environment jsdom

import type { Operation } from "@sdp/types/operations";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ExternalToast, Toaster, toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { EARN_OPERATION_WATCH_WINDOW_MS } from "@/lib/earn-operation-observer";
import * as earnOperations from "@/lib/earn-operations";
import { dashboardRouter } from "@/test/dashboard-navigation";
import {
  testCancellation,
  testEarnOperation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import { stubMatchMedia } from "@/test/media-queries";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { EarnSubmissionToastWatch } from "./earn-submission-toast-watch";
import {
  announceEarnSubmission,
  type EarnSubmission,
  earnSubmissionsForTest,
  resetEarnSubmissionsForTest,
} from "./earn-submissions";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const PROJECT = "prj_test_sandbox";
const TOAST_ID = "earn-submission-deposit-1";
const CONFIRMING = { type: "wait", reason: "Confirming" } as const;

const depositing = () => testEarnOperation({ status: "submitted", nextAction: CONFIRMING });

/** What the shared feed reads for the operation now; the feed itself is not under test. */
let observed: Operation = depositing();
/** The read error the shared observer reports for it, if any. */
let readError: Error | undefined;
const watched = vi.fn<(id: string | undefined, foreground: boolean | undefined) => void>();

beforeEach(() => {
  observed = depositing();
  readError = undefined;
  // sonner keeps its toasts in module state; here each call only records what the toaster shows.
  vi.spyOn(toast, "loading").mockReturnValue(TOAST_ID);
  vi.spyOn(toast, "info").mockReturnValue(TOAST_ID);
  vi.spyOn(toast, "success").mockReturnValue(TOAST_ID);
  vi.spyOn(toast, "warning").mockReturnValue(TOAST_ID);
  vi.spyOn(toast, "error").mockReturnValue(TOAST_ID);
  vi.spyOn(toast, "dismiss").mockReturnValue(TOAST_ID);
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation(
    (id, _initial, _onUpdated, foreground) => {
      watched(id, foreground);
      return {
        operation: observed,
        error: readError,
        refresh: async () => undefined,
        update: async () => undefined,
      };
    }
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetEarnSubmissionsForTest();
});

const submission: EarnSubmission = {
  projectId: PROJECT,
  operation: depositing(),
  names: { strategy: "Prime USDC", provider: "veda", wallet: "Treasury" },
  moving: true,
};

function watch(projectId = PROJECT) {
  return (
    <EnglishTestI18n>
      <EarnSubmissionToastWatch projectId={projectId} submission={submission} />
    </EnglishTestI18n>
  );
}

function renderWatch() {
  announceEarnSubmission(submission);
  return render(watch());
}

/** What a toast's description reads, its lines run together. */
function descriptionText(description: ExternalToast["description"]): string | null {
  const shown = typeof description === "function" ? description() : description;
  return render(<>{shown}</>).container.textContent;
}

describe("Earn submission toast", () => {
  it("loads in the design's words while SDP moves the deposit, then confirms it with its transaction", () => {
    const { rerender } = renderWatch();
    expect(watched).toHaveBeenLastCalledWith("deposit-1", true);
    expect(toast.loading).toHaveBeenCalledExactlyOnceWith(
      "Deposit of $250.00 USDC requested",
      expect.objectContaining({
        id: TOAST_ID,
        description: "Waiting for Veda to confirm your deposit. You can leave this page.",
        duration: Number.POSITIVE_INFINITY,
        action: undefined,
      })
    );

    // A read with the same words tells sonner nothing new.
    observed = depositing();
    rerender(watch());
    expect(toast.loading).toHaveBeenCalledOnce();

    observed = testEarnOperation({
      status: "completed",
      result: {
        positionId: "position-1",
        signature: "5ignature",
        source: { walletId: "wallet-1" },
        settledAmount: { mint: requiredWellKnownMint("USDC", "mainnet-beta"), value: "250" },
        settlementOutcome: "delivered",
      },
    });
    rerender(watch());
    // The same toast turns into the confirmation, on the toaster's own timer.
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Deposit confirmed",
      expect.objectContaining({
        id: TOAST_ID,
        description: "Deposited $250.00 USDC into Prime USDC from Treasury.",
        duration: undefined,
        action: expect.objectContaining({ label: "View transaction" }),
      })
    );
    expect(earnSubmissionsForTest()).toEqual([]);
  });

  it.each([
    [testPendingWithdrawal(), "You can redeem your funds again in a few minutes."],
    [testUnpaidWithdrawal(), "Your shares have been restored."],
  ] as const)("links a cancellation to the wallet position (%s)", (withdrawal, description) => {
    observed = testCancellation(withdrawal, {
      status: "completed",
      nextAction: null,
      result: withdrawal.result,
    });
    render(
      <EnglishTestI18n>
        <EarnSubmissionToastWatch
          projectId={PROJECT}
          submission={{ ...submission, operation: observed }}
        />
      </EnglishTestI18n>
    );
    expect(toast.success).toHaveBeenCalledWith(
      "Withdrawal cancelled",
      expect.objectContaining({
        description,
        action: expect.objectContaining({ label: "View position" }),
      })
    );
    const action = vi.mocked(toast.success).mock.calls[0]?.[1]?.action;
    if (!action || typeof action !== "object" || !("onClick" in action))
      throw new Error("Missing action");
    render(
      <button type="button" onClick={action.onClick}>
        {action.label}
      </button>
    );
    fireEvent.click(screen.getByRole("button", { name: "View position" }));
    expect(dashboardRouter.push).toHaveBeenCalledWith(
      `/dashboard/${PROJECT}/markets/earn?position=position-1`
    );
  });

  it("stops loading once its watch goes cold, and the record's verb stops spinning", () => {
    vi.useFakeTimers();
    renderWatch();
    expect(earnSubmissionsForTest()[0]?.moving).toBe(true);
    act(() => vi.advanceTimersByTime(EARN_OPERATION_WATCH_WINDOW_MS));
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      "Deposit of $250.00 USDC requested",
      expect.objectContaining({ id: TOAST_ID, duration: Number.POSITIVE_INFINITY })
    );
    expect(earnSubmissionsForTest()[0]?.moving).toBe(false);
  });

  it("stops loading once the observer stops reading the work, says so, and frees the verb", () => {
    const { rerender } = renderWatch();
    expect(earnSubmissionsForTest()[0]?.moving).toBe(true);

    // Three reads that omit the work end its watch: the observer reports it unavailable.
    readError = new Error("An operation observation is unavailable");
    rerender(watch());
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "Deposit of $250.00 USDC requested",
      expect.objectContaining({
        id: TOAST_ID,
        description: "Couldn’t refresh. Showing the last known status.",
        duration: Number.POSITIVE_INFINITY,
      })
    );
    expect(earnSubmissionsForTest()[0]?.moving).toBe(false);
  });

  it("keeps the toast after opening custody and times out the confirmation on the toaster's timer", () => {
    vi.useFakeTimers();
    stubMatchMedia();
    vi.mocked(toast.info).mockRestore();
    vi.mocked(toast.success).mockRestore();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const handoffUrl = "https://custody.example/transactions/provider-transaction";
    observed = testEarnOperation({
      status: "awaiting_signature",
      nextAction: {
        type: "sign_in_provider",
        provider: "Fireblocks",
        providerTransactionId: "provider-transaction",
        instructions: "Approve the deposit in the Fireblocks console.",
        handoffUrl,
      },
    });
    announceEarnSubmission(submission);
    const { rerender } = render(watch(), {
      wrapper: ({ children }) => (
        <>
          <Toaster duration={1_500} />
          {children}
        </>
      ),
    });
    act(() => vi.advanceTimersByTime(0));
    fireEvent.click(screen.getByRole("button", { name: "Open Fireblocks" }));
    expect(open).toHaveBeenCalledWith(handoffUrl, "_blank", "noopener,noreferrer");
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByText("Approve the deposit in the Fireblocks console.")).toBeDefined();
    expect(earnSubmissionsForTest()[0]?.moving).toBe(false);

    observed = testEarnOperation({ status: "completed" });
    rerender(watch());
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByText("Deposit confirmed")).toBeDefined();
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.queryByText("Deposit confirmed")).toBeNull();
    expect(earnSubmissionsForTest()).toEqual([]);
  });

  it("dates the custody approval, then closes it at its deadline by the clock alone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-15T17:00:00.000Z"));
    observed = testEarnOperation({
      status: "awaiting_signature",
      nextAction: {
        type: "sign_in_provider",
        provider: "Fireblocks",
        providerTransactionId: "provider-transaction",
        expiresAt: "2026-12-15T17:01:00.000Z",
        instructions: "Approve the deposit in the Fireblocks console.",
        handoffUrl: "https://custody.example/transactions/provider-transaction",
      },
    });
    renderWatch();
    const open = vi.mocked(toast.info).mock.lastCall?.[1];
    expect(open?.action).toEqual(expect.objectContaining({ label: "Open Fireblocks" }));
    expect(descriptionText(open?.description)).toMatch(
      /^Approve the deposit in the Fireblocks console\.Approve by .+\.$/
    );

    // No read changes the work: the browser's clock alone closes the window.
    const renders = watched.mock.calls.length;
    act(() => vi.advanceTimersByTime(59_999));
    expect(watched).toHaveBeenCalledTimes(renders);
    act(() => vi.advanceTimersByTime(1));
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "Deposit of $250.00 USDC requested",
      expect.objectContaining({
        id: TOAST_ID,
        description: "The approval window has closed. SDP is checking the original request.",
        action: undefined,
      })
    );
    expect(earnSubmissionsForTest()[0]?.moving).toBe(false);
  });

  it("ends quietly once the tab leaves the project", () => {
    const { rerender } = renderWatch();
    rerender(watch("prj_other"));
    expect(toast.dismiss).toHaveBeenCalledWith(TOAST_ID);
    expect(watched).toHaveBeenLastCalledWith(undefined, false);
    expect(earnSubmissionsForTest()).toEqual([]);
  });

  it("stops following the work once its toast is dismissed", () => {
    renderWatch();
    const options = vi.mocked(toast.loading).mock.calls[0]?.[1];
    act(() => options?.onDismiss?.({ id: TOAST_ID }));
    expect(earnSubmissionsForTest()).toEqual([]);
  });
});
