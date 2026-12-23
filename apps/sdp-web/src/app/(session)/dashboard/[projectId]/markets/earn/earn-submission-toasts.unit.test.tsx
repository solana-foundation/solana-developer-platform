// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import * as earnOperations from "@/lib/earn-operations";
import { testEarnOperation } from "@/test/earn-operations";
import { EarnSubmissionToasts } from "./earn-submission-toasts";
import {
  announceEarnSubmission,
  earnSubmissionsForTest,
  resetEarnSubmissionsForTest,
} from "./earn-submissions";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const TOAST_ID = "earn-submission-deposit-1";

function follow(): void {
  announceEarnSubmission({
    projectId: "prj_test_sandbox",
    operation: testEarnOperation({
      status: "submitted",
      nextAction: { type: "wait", reason: "Confirming" },
    }),
    names: { strategy: "USDC Prime", provider: "Kamino", wallet: "Treasury" },
    moving: true,
  });
}

/** Mounts the shell and lets it load its watch, as it does on first use. */
async function renderShell() {
  const shell = render(
    <EnglishTestI18n>
      <EarnSubmissionToasts />
    </EnglishTestI18n>
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return shell;
}

beforeEach(() => {
  vi.useFakeTimers();
  // sonner keeps its toasts in module state; here each call only records what the toaster shows.
  vi.spyOn(toast, "loading").mockReturnValue(TOAST_ID);
  vi.spyOn(toast, "dismiss").mockReturnValue(TOAST_ID);
  // The shared feed is not under test: the watch reads the work as SDP accepted it.
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation((_id, initial) => ({
    operation: initial,
    error: undefined,
    refresh: async () => undefined,
    update: async () => undefined,
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetEarnSubmissionsForTest();
});

describe("EarnSubmissionToasts", () => {
  it("closes the toasts no watch can finish once the shell stays gone", async () => {
    follow();
    const shell = await renderShell();
    expect(toast.loading).toHaveBeenCalledWith(
      "Deposit of $250.00 USDC requested",
      expect.objectContaining({ id: TOAST_ID })
    );

    shell.unmount();
    expect(toast.dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);

    expect(toast.dismiss).toHaveBeenCalledWith(TOAST_ID);
    expect(earnSubmissionsForTest()).toEqual([]);
  });

  it("keeps following when a shell mounts again within the task, as under StrictMode", async () => {
    follow();
    (await renderShell()).unmount();
    await renderShell();

    // The next task's timer only, not the mounted watch's two-minute one.
    vi.advanceTimersByTime(0);

    expect(toast.dismiss).not.toHaveBeenCalled();
    expect(earnSubmissionsForTest()).toHaveLength(1);
  });
});
