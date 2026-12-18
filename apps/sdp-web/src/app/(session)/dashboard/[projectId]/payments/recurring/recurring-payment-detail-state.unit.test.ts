import type { PaymentRecurringPaymentStatus } from "@sdp/types/payments";
import { describe, expect, it, vi } from "vitest";
import { IdempotencyOutcomeUnknownError } from "@/lib/idempotency";
import {
  formatScheduleAmount,
  getRecurringPaymentDetailState,
  recurringPaymentReadFailureOutcome,
  refreshIfOutcomeUnknown,
} from "./recurring-payment-detail-state";
import { RecurringPaymentChangedError } from "./recurring-payments.data";

describe("getRecurringPaymentDetailState", () => {
  it("allows pending edits and cancellation while signing is unavailable", () => {
    expect(
      getRecurringPaymentDetailState({
        sourceCustodyWalletId: "cwlt_source",
        selectedCustodyWalletId: "cwlt_source",
        status: "pending_activation",
        hasPendingAction: false,
        savingPayment: false,
        sourceWallet: { isRuntimeExecutionAllowed: false },
        selectedWallet: { isRuntimeExecutionAllowed: false },
      })
    ).toMatchObject({
      isEditable: true,
      saveDisabled: false,
      signingActionsDisabled: true,
      signingDisabled: true,
      cancelDisabled: false,
    });
  });

  it("locks editing of an active payment while its wallet cannot sign", () => {
    expect(
      getRecurringPaymentDetailState({
        sourceCustodyWalletId: "cwlt_source",
        selectedCustodyWalletId: "cwlt_source",
        status: "active",
        hasPendingAction: false,
        savingPayment: false,
        sourceWallet: { isRuntimeExecutionAllowed: false },
        selectedWallet: { isRuntimeExecutionAllowed: false },
      })
    ).toMatchObject({ isEditable: false, signingActionsDisabled: true, cancelDisabled: true });
  });

  it("keeps Save disabled when an active payment points at a restricted replacement", () => {
    // The picker no longer offers such a wallet; this gate stays as the safety net
    // for a wallet that was selected before its signing was restricted.
    expect(
      getRecurringPaymentDetailState({
        sourceCustodyWalletId: "cwlt_source",
        selectedCustodyWalletId: "cwlt_replacement",
        status: "active",
        hasPendingAction: false,
        savingPayment: false,
        sourceWallet: { isRuntimeExecutionAllowed: true },
        selectedWallet: { isRuntimeExecutionAllowed: false },
      })
    ).toMatchObject({ isEditable: true, editWalletUnavailable: true, saveDisabled: true });
  });

  it("does not report a signing restriction for a wallet it cannot see", () => {
    expect(
      getRecurringPaymentDetailState({
        sourceCustodyWalletId: "cwlt_source",
        selectedCustodyWalletId: "cwlt_source",
        status: "active",
        hasPendingAction: false,
        savingPayment: false,
        sourceWallet: undefined,
        selectedWallet: undefined,
      })
    ).toMatchObject({ signingUnavailable: true, signingDisabled: false });
  });

  it.each([
    [null, "active", false, false, true, false, true],
    ["cwlt_exact", "active", false, false, false, true, false],
    ["cwlt_exact", "pending_activation", false, false, false, true, false],
    ["cwlt_exact", "paused", false, false, false, false, false],
    ["cwlt_exact", "active", true, false, false, true, true],
    ["cwlt_exact", "active", false, true, false, true, true],
  ] satisfies [
    string | null,
    PaymentRecurringPaymentStatus,
    boolean,
    boolean,
    boolean,
    boolean,
    boolean,
  ][])(
    "maps source=%s status=%s pending=%s saving=%s to unresolved=%s editable=%s disabled=%s",
    (sourceCustodyWalletId, status, hasPendingAction, savingPayment, sourceWalletUnresolved, isEditable, controlsDisabled) => {
      expect(
        getRecurringPaymentDetailState({
          sourceCustodyWalletId,
          status,
          hasPendingAction,
          savingPayment,
          sourceWallet: { isRuntimeExecutionAllowed: true },
          selectedWallet: { isRuntimeExecutionAllowed: true },
          selectedCustodyWalletId: sourceCustodyWalletId ?? "",
        })
      ).toMatchObject({ sourceWalletUnresolved, isEditable, controlsDisabled });
    }
  );
});

describe("refreshIfOutcomeUnknown", () => {
  it("refreshes the page after an unknown outcome, and not after a refusal", () => {
    const refresh = vi.fn();

    refreshIfOutcomeUnknown(new Error("refused"), refresh);
    expect(refresh).not.toHaveBeenCalled();

    refreshIfOutcomeUnknown(new IdempotencyOutcomeUnknownError("check the list"), refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // Regression: a failed activation's reset moves the version, and without a
  // refresh every Activate retry was refused as stale until a manual reload.
  it("refreshes the page when the API refuses a version the page no longer shows", () => {
    const refresh = vi.fn();
    refreshIfOutcomeUnknown(new RecurringPaymentChangedError("changed"), refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("recurringPaymentReadFailureOutcome", () => {
  it("is not found when the API has no such schedule", () => {
    expect(recurringPaymentReadFailureOutcome(404)).toBe("not_found");
  });

  it.each([
    ["a server error", 500],
    ["a rate limit", 429],
    ["a failed request", null],
  ])("keeps the error boundary for %s", (_case, status) => {
    expect(recurringPaymentReadFailureOutcome(status)).toBe("failed");
  });
});

describe("formatScheduleAmount", () => {
  it("states a schedule awaiting Activate by the review rule, a running one by the display rule", () => {
    expect(
      formatScheduleAmount({ amount: "0.000123", status: "pending_activation" }, "en-US", "USDC")
    ).toBe("0.000123 USDC");
    expect(formatScheduleAmount({ amount: "0.000123", status: "active" }, "en-US", "USDC")).toBe(
      "<0.01 USDC"
    );
    expect(formatScheduleAmount({ amount: "25", status: "active" }, "en-US", "USDC")).toBe(
      "25.00 USDC"
    );
  });
});
