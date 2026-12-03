import {
  isFireblocksBroadcastStatus,
  isFireblocksPolicyRefusal,
  isFireblocksTransactionCancellable,
  isFireblocksTransactionCancelled,
  isFireblocksTransactionFailed,
} from "@sdp/types/fireblocks";
import { getBase16Encoder, isSignature, signatureBytes } from "@solana/kit";
import { type Failed, type Proposal, ProviderCallError, type Transfer } from "#/outcome";
import type { FireblocksTransaction } from "./api";

/**
 * Fireblocks' verdict on a sign-only request. Its status set is open, so a status this does not
 * name stays pending: an unrecognised one never ends the request. A request Fireblocks went on
 * to broadcast is no verdict at all and throws.
 */
export function fireblocksProposal(transaction: FireblocksTransaction): Proposal {
  const { id: providerId, status: providerStatus } = transaction;
  if (transaction.txHash !== undefined && transaction.txHash !== "") throw broadcastConflict();
  switch (providerStatus) {
    case "SIGNED": {
      const [message, ...others] = transaction.signedMessages ?? [];
      // Signed, but not with the one signature a sign-only request yields: not a verdict to trust.
      if (message === undefined || others.length > 0) throw new ProviderCallError("conflict", null);
      return {
        phase: "signed",
        providerId,
        providerStatus,
        signature: signatureBytes(getBase16Encoder().encode(message.signature.fullSig)),
      };
    }
    default:
      if (isFireblocksBroadcastStatus(providerStatus)) throw broadcastConflict();
      if (isFireblocksTransactionCancelled(providerStatus)) {
        return { phase: "cancelled", providerId, providerStatus };
      }
      if (isFireblocksTransactionFailed(providerStatus)) {
        return {
          phase: "failed",
          providerId,
          providerStatus,
          reason: failureReason(transaction),
        };
      }
      return { phase: "pending", providerId, providerStatus };
  }
}

const SUB_STATUS_CODE = /^[A-Z0-9_]{1,100}$/;

/**
 * Fireblocks' verdict on a transfer it builds and broadcasts. A status this does not name is
 * past cancelling but not finished. Only `COMPLETED` under a transaction signature is settled:
 * a hash reported earlier can still be replaced.
 */
export function fireblocksTransfer(transaction: FireblocksTransaction): Transfer {
  const { id: providerId, status: providerStatus, txHash } = transaction;
  const providerSubStatus =
    transaction.subStatus !== undefined && SUB_STATUS_CODE.test(transaction.subStatus)
      ? transaction.subStatus
      : null;
  const verdict = { providerId, providerStatus, providerSubStatus };
  const signature = txHash === undefined || txHash === "" ? null : txHash;
  if (signature !== null && !isSignature(signature)) {
    throw new ProviderCallError("unreadable_answer", null);
  }
  if (providerStatus === "COMPLETED" && signature !== null) {
    const { amountInfo, feeCurrency, feeInfo } = transaction;
    return {
      ...verdict,
      phase: "completed",
      settlement: {
        signature,
        destinationAddress: transaction.destinationAddress ?? null,
        amount: amountInfo?.amount ?? null,
        netAmount: amountInfo?.netAmount ?? null,
        requestedAmount: amountInfo?.requestedAmount ?? null,
        networkFee:
          feeCurrency !== undefined && feeInfo?.networkFee !== undefined
            ? { asset: feeCurrency, amount: feeInfo.networkFee }
            : null,
      },
    };
  }
  if (isFireblocksTransactionCancelled(providerStatus)) return { ...verdict, phase: "cancelled" };
  if (isFireblocksTransactionFailed(providerStatus)) {
    return { ...verdict, phase: "failed", reason: failureReason(transaction) };
  }
  return {
    ...verdict,
    phase: isFireblocksTransactionCancellable(providerStatus) ? "pending" : "executing",
  };
}

function failureReason(transaction: FireblocksTransaction): Failed["reason"] {
  if (isFireblocksPolicyRefusal(transaction)) return "policy";
  return transaction.status === "BLOCKED" ? "blocked" : "provider";
}

function broadcastConflict(): ProviderCallError {
  return new ProviderCallError("conflict", null);
}
