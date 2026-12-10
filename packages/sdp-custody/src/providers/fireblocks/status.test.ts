import {
  FIREBLOCKS_BROADCAST_STATUSES,
  FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES,
  FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES,
  FIREBLOCKS_FAILED_TRANSACTION_STATUSES,
} from "@sdp/types/fireblocks";
import { getBase58Decoder, signature } from "@solana/kit";
import { assert, describe, expect, it } from "vitest";
import { type ProposalAnswer, type Transfer, UnattributedCallError } from "#/outcome";
import { fireblocksTransactionSchema } from "./api";
import { fireblocksProposal, fireblocksTransfer } from "./status";

const SIGNED_MESSAGE = { signature: { fullSig: "ab".repeat(64) } };
const OTHER_SIGNED_MESSAGE = { signature: { fullSig: "cd".repeat(64) } };
const BROADCAST_HASH = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz";
const TX_SIGNATURE = signature(getBase58Decoder().decode(new Uint8Array(64).fill(7)));
/** Transfer tx-1 as reported with no sub-status. */
const TX_1 = { providerId: "tx-1", providerSubStatus: null } as const;
const cancelled: ReadonlySet<string> = new Set(FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES);

/** What Fireblocks said about sign-only request tx-1. */
function verdictOn(answer: Record<string, unknown>): ProposalAnswer {
  return fireblocksProposal(fireblocksTransactionSchema.parse({ id: "tx-1", ...answer }));
}

/** SDP's verdict on Fireblocks' answer about transfer tx-1. */
function transferOn(answer: Record<string, unknown>): Transfer {
  return fireblocksTransfer(fireblocksTransactionSchema.parse({ id: "tx-1", ...answer }));
}

function failureOf(read: () => Transfer): UnattributedCallError {
  try {
    read();
  } catch (error) {
    assert.instanceOf(error, UnattributedCallError);
    return error;
  }
  throw new Error("Fireblocks' answer was read as a verdict");
}

describe("fireblocksProposal", () => {
  it.each<[string, Record<string, unknown>, readonly Uint8Array[]]>([
    ["no signed message as no signatures", { status: "SIGNED" }, []],
    [
      "two signed messages as both signatures, in order",
      { status: "SIGNED", signedMessages: [SIGNED_MESSAGE, OTHER_SIGNED_MESSAGE] },
      [new Uint8Array(64).fill(0xab), new Uint8Array(64).fill(0xcd)],
    ],
  ])("reads SIGNED with %s", (_case, answer, signatures) => {
    expect(verdictOn(answer)).toEqual({
      phase: "signed",
      providerId: "tx-1",
      providerStatus: "SIGNED",
      signatures,
    });
  });

  it.each<[string, Record<string, unknown>, ProposalAnswer]>([
    [
      "BLOCKED by policy as a policy refusal",
      { status: "BLOCKED", subStatus: "BLOCKED_BY_POLICY" },
      { phase: "failed", providerId: "tx-1", providerStatus: "BLOCKED", reason: "policy" },
    ],
    [
      "FAILED with the policy sub-status as the provider's failure",
      { status: "FAILED", subStatus: "BLOCKED_BY_POLICY" },
      { phase: "failed", providerId: "tx-1", providerStatus: "FAILED", reason: "provider" },
    ],
    [
      "BLOCKED without a sub-status as a block that is not a policy refusal",
      { status: "BLOCKED" },
      { phase: "failed", providerId: "tx-1", providerStatus: "BLOCKED", reason: "blocked" },
    ],
    [
      "BLOCKED with the policy sub-status in another case as a block that is not a policy refusal",
      { status: "BLOCKED", subStatus: "blocked_by_policy" },
      { phase: "failed", providerId: "tx-1", providerStatus: "BLOCKED", reason: "blocked" },
    ],
    [
      "an unrecognised status as executing",
      { status: "SOME_FUTURE_STATUS" },
      { phase: "executing", providerId: "tx-1", providerStatus: "SOME_FUTURE_STATUS" },
    ],
    [
      "an empty transaction hash as no broadcast",
      { status: "PENDING_SIGNATURE", txHash: "" },
      { phase: "pending", providerId: "tx-1", providerStatus: "PENDING_SIGNATURE" },
    ],
  ])("reads %s", (_case, answer, verdict) => {
    expect(verdictOn(answer)).toEqual(verdict);
  });

  it.each(
    FIREBLOCKS_FAILED_TRANSACTION_STATUSES.filter(
      (status) => !cancelled.has(status) && status !== "BLOCKED"
    )
  )("reads %s as the provider's failure", (status) => {
    expect(verdictOn({ status })).toEqual({
      phase: "failed",
      providerId: "tx-1",
      providerStatus: status,
      reason: "provider",
    });
  });

  it.each(FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES)("reads %s as cancelled", (status) => {
    expect(verdictOn({ status })).toEqual({
      phase: "cancelled",
      providerId: "tx-1",
      providerStatus: status,
    });
  });

  it.each(FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES)("keeps %s pending", (status) => {
    expect(verdictOn({ status })).toEqual({
      phase: "pending",
      providerId: "tx-1",
      providerStatus: status,
    });
  });

  it.each(FIREBLOCKS_BROADCAST_STATUSES)("reads %s as submitted by Fireblocks", (status) => {
    expect(verdictOn({ status, signedMessages: [SIGNED_MESSAGE] })).toEqual({
      phase: "submitted",
      providerId: "tx-1",
      providerStatus: status,
    });
  });

  it.each(["SIGNED", "PENDING_SIGNATURE"])(
    "reads %s with a transaction hash as submitted by Fireblocks",
    (status) => {
      expect(
        verdictOn({ status, signedMessages: [SIGNED_MESSAGE], txHash: BROADCAST_HASH })
      ).toEqual({ phase: "submitted", providerId: "tx-1", providerStatus: status });
    }
  );
});

describe("fireblocksTransfer", () => {
  it("reads COMPLETED under a transaction signature as completed with the settlement reported", () => {
    expect(
      transferOn({
        status: "COMPLETED",
        txHash: TX_SIGNATURE,
        destinationAddress: "recipient-address",
        amountInfo: { amount: "1.5", netAmount: "1.5", requestedAmount: "1.5" },
        feeCurrency: "SOL_TEST",
        feeInfo: { networkFee: "0.000005" },
      })
    ).toEqual({
      phase: "completed",
      providerId: "tx-1",
      providerStatus: "COMPLETED",
      providerSubStatus: null,
      settlement: {
        signature: TX_SIGNATURE,
        destinationAddress: "recipient-address",
        amount: "1.5",
        netAmount: "1.5",
        requestedAmount: "1.5",
        networkFeeLamports: 5000n,
      },
    });
  });

  it("reports no settlement detail Fireblocks left out", () => {
    expect(
      transferOn({ status: "COMPLETED", txHash: TX_SIGNATURE, feeCurrency: "SOL_TEST" })
    ).toEqual({
      phase: "completed",
      providerId: "tx-1",
      providerStatus: "COMPLETED",
      providerSubStatus: null,
      settlement: {
        signature: TX_SIGNATURE,
        destinationAddress: null,
        amount: null,
        netAmount: null,
        requestedAmount: null,
        networkFeeLamports: null,
      },
    });
  });

  it.each<[string, string, string, bigint | null]>([
    ["in SOL under mainnet's name", "SOL", "0.000005", 5000n],
    ["in another asset", "USDC_SOL_TEST", "0.000005", null],
    ["in SOL finer than a lamport", "SOL_TEST", "0.0000050001", null],
  ])(
    "reads the lamports of a network fee charged %s",
    (_case, feeCurrency, networkFee, lamports) => {
      expect(
        transferOn({
          status: "COMPLETED",
          txHash: TX_SIGNATURE,
          feeCurrency,
          feeInfo: { networkFee },
        })
      ).toMatchObject({ phase: "completed", settlement: { networkFeeLamports: lamports } });
    }
  );

  it.each<[string, Record<string, unknown>, Transfer]>([
    [
      "COMPLETED without a transaction signature as executing",
      { status: "COMPLETED" },
      { ...TX_1, phase: "executing", providerStatus: "COMPLETED" },
    ],
    [
      "COMPLETED with an empty transaction hash as executing",
      { status: "COMPLETED", txHash: "" },
      { ...TX_1, phase: "executing", providerStatus: "COMPLETED" },
    ],
    [
      "an unrecognised status as executing",
      { status: "SOME_FUTURE_STATUS" },
      { ...TX_1, phase: "executing", providerStatus: "SOME_FUTURE_STATUS" },
    ],
    [
      "a cancellation in progress as executing",
      { status: "CANCELLING" },
      { ...TX_1, phase: "executing", providerStatus: "CANCELLING" },
    ],
    [
      "BLOCKED by policy as a policy refusal",
      { status: "BLOCKED", subStatus: "BLOCKED_BY_POLICY" },
      {
        phase: "failed",
        providerId: "tx-1",
        providerStatus: "BLOCKED",
        providerSubStatus: "BLOCKED_BY_POLICY",
        reason: "policy",
      },
    ],
    [
      "BLOCKED with another sub-status as a block that is not a policy refusal",
      { status: "BLOCKED", subStatus: "AMOUNT_TOO_SMALL" },
      {
        phase: "failed",
        providerId: "tx-1",
        providerStatus: "BLOCKED",
        providerSubStatus: "AMOUNT_TOO_SMALL",
        reason: "blocked",
      },
    ],
    [
      "a sub-status that is not a bare code as none",
      { status: "FAILED", subStatus: "Insufficient funds" },
      {
        phase: "failed",
        providerId: "tx-1",
        providerStatus: "FAILED",
        providerSubStatus: null,
        reason: "provider",
      },
    ],
  ])("reads %s", (_case, answer, verdict) => {
    expect(transferOn(answer)).toEqual(verdict);
  });

  it.each(FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES)("keeps %s pending", (status) => {
    expect(transferOn({ status })).toEqual({ ...TX_1, phase: "pending", providerStatus: status });
  });

  it.each(FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES)("reads %s as cancelled", (status) => {
    expect(transferOn({ status })).toEqual({ ...TX_1, phase: "cancelled", providerStatus: status });
  });

  it.each(
    FIREBLOCKS_FAILED_TRANSACTION_STATUSES.filter(
      (status) => !cancelled.has(status) && status !== "BLOCKED"
    )
  )("reads %s as the provider's failure", (status) => {
    expect(transferOn({ status })).toEqual({
      ...TX_1,
      phase: "failed",
      providerStatus: status,
      reason: "provider",
    });
  });

  it("returns no verdict on a transaction hash that is not a signature", () => {
    expect(
      failureOf(() => transferOn({ status: "COMPLETED", txHash: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz" }))
    ).toMatchObject({ fault: { kind: "unreadable_answer" }, httpStatus: null });
  });
});
