// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import { EarnSubmissionToasts } from "./earn-submission-toasts";
import {
  announceEarnSubmission,
  earnSubmissionsForTest,
  resetEarnSubmissionsForTest,
} from "./earn-submissions";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
// The watch itself is under test in its own file; here it never loads.
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("sonner", () => ({ toast: { dismiss: vi.fn() } }));

function follow(): void {
  announceEarnSubmission({
    projectId: "prj_test_sandbox",
    operation: testEarnOperation({ status: "submitted" }),
    names: { strategy: "USDC Prime", provider: "Kamino", wallet: "Treasury" },
    moving: true,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  resetEarnSubmissionsForTest();
});

describe("EarnSubmissionToasts", () => {
  it("closes the toasts no watch can finish once the shell stays gone", () => {
    follow();
    const shell = render(<EarnSubmissionToasts />);

    shell.unmount();
    expect(toast.dismiss).not.toHaveBeenCalled();
    vi.runAllTimers();

    expect(toast.dismiss).toHaveBeenCalledWith("earn-submission-deposit-1");
    expect(earnSubmissionsForTest()).toEqual([]);
  });

  it("keeps following when a shell mounts again within the task, as under StrictMode", () => {
    follow();
    render(<EarnSubmissionToasts />).unmount();
    render(<EarnSubmissionToasts />);

    vi.runAllTimers();

    expect(toast.dismiss).not.toHaveBeenCalled();
    expect(earnSubmissionsForTest()).toHaveLength(1);
  });
});
