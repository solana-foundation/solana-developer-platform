import { PAYMENT_TRANSFER_STATUSES, type PaymentTransferStatus } from "@sdp/types/payments";
import {
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  type UnifiedTransaction,
} from "@sdp/types/unified-transactions";
import { describe, expect, it } from "vitest";
import { LEDGER_DVP_LEG, LEDGER_PAYMENT, PAYMENT_TRANSFER } from "@/test/transactions";
import { withTransferState } from "./transaction-detail.data";

/** A payment the ledger last listed while it was still processing, before it had a signature. */
const LISTED = {
  ...LEDGER_PAYMENT,
  moduleStatus: "processing",
  status: "pending",
  signature: null,
} satisfies UnifiedTransaction;

function shownWhenTransferIs(status: PaymentTransferStatus): UnifiedTransaction {
  return withTransferState(LISTED, { ...PAYMENT_TRANSFER, status, signature: "sig_transfer" });
}

describe("withTransferState", () => {
  it.each(PAYMENT_TRANSFER_STATUSES)(
    "shows a payment whose transfer is %s in the transfer's state, by the shared status contract",
    (status) => {
      expect(shownWhenTransferIs(status)).toEqual({
        ...LISTED,
        moduleStatus: status,
        signature: "sig_transfer",
        status: UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.status[status],
      });
    }
  );

  it.each([
    ["settling", "pending"],
    ["completed", "succeeded"],
    ["canceled", "canceled"],
    ["expired", "canceled"],
    ["failed", "failed"],
  ] as const)("shows a payment whose transfer is %s as %s", (transferStatus, shown) => {
    expect(shownWhenTransferIs(transferStatus).status).toBe(shown);
  });

  it("leaves another module's row as the ledger listed it", () => {
    expect(withTransferState(LEDGER_DVP_LEG, { ...PAYMENT_TRANSFER, status: "completed" })).toEqual(
      LEDGER_DVP_LEG
    );
  });
});
