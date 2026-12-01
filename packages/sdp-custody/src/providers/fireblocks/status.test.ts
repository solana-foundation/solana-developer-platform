import {
  FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES,
  FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES,
  FIREBLOCKS_FAILED_TRANSACTION_STATUSES,
} from "@sdp/types/fireblocks";
import { assert, describe, expect, it } from "vitest";
import { type Proposal, ProviderCallError, type ProviderCallFailure } from "#/outcome";
import { fireblocksTransactionSchema } from "./api";
import { fireblocksProposal } from "./status";

const SIGNED_MESSAGE = { signature: { fullSig: "ab".repeat(64) } };
const cancelled: ReadonlySet<string> = new Set(FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES);

/** SDP's verdict on Fireblocks' answer about transaction tx-1. */
function verdictOn(answer: Record<string, unknown>): Proposal {
  return fireblocksProposal(fireblocksTransactionSchema.parse({ id: "tx-1", ...answer }));
}

function failureOn(answer: Record<string, unknown>): ProviderCallError {
  try {
    verdictOn(answer);
  } catch (error) {
    assert.instanceOf(error, ProviderCallError);
    return error;
  }
  throw new Error("Fireblocks' answer was read as a verdict");
}

describe("fireblocksProposal", () => {
  it("reads SIGNED with one signed message as that signature", () => {
    expect(verdictOn({ status: "SIGNED", signedMessages: [SIGNED_MESSAGE] })).toEqual({
      phase: "signed",
      providerId: "tx-1",
      providerStatus: "SIGNED",
      signature: new Uint8Array(64).fill(0xab),
    });
  });

  it.each<[string, Record<string, unknown>, Proposal]>([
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
      "BLOCKED with the policy sub-status in another case as the provider's failure",
      { status: "BLOCKED", subStatus: "blocked_by_policy" },
      { phase: "failed", providerId: "tx-1", providerStatus: "BLOCKED", reason: "provider" },
    ],
    [
      "an unrecognised status as pending",
      { status: "SOME_FUTURE_STATUS" },
      { phase: "pending", providerId: "tx-1", providerStatus: "SOME_FUTURE_STATUS" },
    ],
    [
      "an empty transaction hash as no broadcast",
      { status: "PENDING_SIGNATURE", txHash: "" },
      { phase: "pending", providerId: "tx-1", providerStatus: "PENDING_SIGNATURE" },
    ],
  ])("reads %s", (_case, answer, verdict) => {
    expect(verdictOn(answer)).toEqual(verdict);
  });

  it.each(FIREBLOCKS_FAILED_TRANSACTION_STATUSES.filter((status) => !cancelled.has(status)))(
    "reads %s without a policy sub-status as the provider's failure",
    (status) => {
      expect(verdictOn({ status })).toEqual({
        phase: "failed",
        providerId: "tx-1",
        providerStatus: status,
        reason: "provider",
      });
    }
  );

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

  it.each<[string, Record<string, unknown>, ProviderCallFailure]>([
    ["SIGNED without a signed message", { status: "SIGNED" }, "unreadable_answer"],
    [
      "SIGNED with no signed messages",
      { status: "SIGNED", signedMessages: [] },
      "unreadable_answer",
    ],
    [
      "SIGNED with two signed messages",
      { status: "SIGNED", signedMessages: [SIGNED_MESSAGE, SIGNED_MESSAGE] },
      "unreadable_answer",
    ],
    ["BROADCASTING", { status: "BROADCASTING", signedMessages: [SIGNED_MESSAGE] }, "conflict"],
    ["CONFIRMING", { status: "CONFIRMING", signedMessages: [SIGNED_MESSAGE] }, "conflict"],
    ["COMPLETED", { status: "COMPLETED", signedMessages: [SIGNED_MESSAGE] }, "conflict"],
    [
      "SIGNED with a transaction hash",
      {
        status: "SIGNED",
        signedMessages: [SIGNED_MESSAGE],
        txHash: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz",
      },
      "conflict",
    ],
    [
      "a pending status with a transaction hash",
      { status: "PENDING_SIGNATURE", txHash: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz" },
      "conflict",
    ],
  ])("returns no verdict on %s", (_case, answer, kind) => {
    expect(failureOn(answer)).toMatchObject({ kind, httpStatus: null });
  });
});
