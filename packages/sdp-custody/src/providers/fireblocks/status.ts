import { AmountError, parseTokenAmount } from "@sdp/solana/amount";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import {
  isFireblocksBroadcastStatus,
  isFireblocksPolicyRefusal,
  isFireblocksTransactionCancellable,
  isFireblocksTransactionCancelled,
  isFireblocksTransactionFailed,
} from "@sdp/types/fireblocks";
import { SOL_DECIMALS } from "@sdp/types/well-known-tokens";
import { getBase16Encoder, isSignature, signatureBytes } from "@solana/kit";
import {
  type AsyncTransaction,
  type Failed,
  type ProposalAnswer,
  type Transfer,
  UnattributedCallError,
} from "#/outcome";
import type { FireblocksTransaction } from "./api";

/**
 * What Fireblocks said about a sign-only request. A status that is not a verdict is pending only
 * when it is one a cancellation request may still stop; any other, an unrecognised one included,
 * is executing, so it never ends the request and never authorizes a cancellation. A transaction
 * hash or a broadcast status is reported as `submitted`, for the client to refuse.
 */
export function fireblocksProposal(transaction: FireblocksTransaction): ProposalAnswer {
  const { id: providerId, status: providerStatus } = transaction;
  if (
    (transaction.txHash !== undefined && transaction.txHash !== "") ||
    isFireblocksBroadcastStatus(providerStatus)
  )
    return { phase: "submitted", providerId, providerStatus };
  if (providerStatus === "SIGNED") {
    return {
      phase: "signed",
      providerId,
      providerStatus,
      signatures: (transaction.signedMessages ?? []).map((message) =>
        signatureBytes(getBase16Encoder().encode(message.signature.fullSig))
      ),
    };
  }
  if (isFireblocksTransactionCancelled(providerStatus)) {
    return { phase: "cancelled", providerId, providerStatus };
  }
  if (isFireblocksTransactionFailed(providerStatus)) {
    return { phase: "failed", providerId, providerStatus, reason: failureReason(transaction) };
  }
  return {
    phase: isFireblocksTransactionCancellable(providerStatus) ? "pending" : "executing",
    providerId,
    providerStatus,
  };
}

/** A provider-owned program call: SIGNED and broadcast statuses are still in flight. */
export function fireblocksProgramCall(transaction: FireblocksTransaction): AsyncTransaction {
  const { id: providerId, status: providerStatus, txHash } = transaction;
  const verdict = { providerId, providerStatus, providerSubStatus: transaction.subStatus ?? null };
  if (providerStatus === "COMPLETED") {
    if (txHash === undefined || !isSignature(txHash))
      throw new UnattributedCallError({ kind: "unreadable_answer" }, null);
    return { ...verdict, phase: "completed", signature: txHash };
  }
  if (isFireblocksTransactionCancelled(providerStatus)) return { ...verdict, phase: "cancelled" };
  if (isFireblocksTransactionFailed(providerStatus))
    return {
      ...verdict,
      phase: "failed",
      reason: failureReason(transaction),
      signature: txHash !== undefined && isSignature(txHash) ? txHash : null,
    };
  return {
    ...verdict,
    phase: isFireblocksTransactionCancellable(providerStatus) ? "pending" : "executing",
  };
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
    throw new UnattributedCallError({ kind: "unreadable_answer" }, null);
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
        networkFeeLamports: networkFeeLamports(feeCurrency, feeInfo?.networkFee),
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

/**
 * A network fee Fireblocks charged in SOL, under either cluster's name for it, in lamports. Null
 * for a fee in another asset, none reported, or an amount that is not exact lamports.
 */
function networkFeeLamports(asset: string | undefined, amount: string | undefined): bigint | null {
  if (asset === undefined || amount === undefined) return null;
  const isSol = Object.values(CUSTODY_CLUSTER_CONFIG).some(
    (cluster) => cluster.fireblocks.nativeAsset === asset
  );
  if (!isSol) return null;
  try {
    return parseTokenAmount(amount, SOL_DECIMALS);
  } catch (error) {
    if (error instanceof AmountError) return null;
    throw error;
  }
}

function failureReason(transaction: FireblocksTransaction): Failed["reason"] {
  if (isFireblocksPolicyRefusal(transaction)) return "policy";
  return transaction.status === "BLOCKED" ? "blocked" : "provider";
}
