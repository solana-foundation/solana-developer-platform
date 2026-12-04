import {
  isFireblocksBroadcastStatus,
  isFireblocksPolicyRefusal,
  isFireblocksTransactionCancellable,
  isFireblocksTransactionCancelled,
  isFireblocksTransactionFailed,
} from "@sdp/types/fireblocks";
import {
  getBase16Encoder,
  isSignature,
  isSolanaError,
  SOLANA_ERROR__FIXED_POINTS__STRICT_MODE_PRECISION_LOSS,
  SOLANA_ERROR__FIXED_POINTS__VALUE_OUT_OF_RANGE,
  signatureBytes,
  sol,
  solToLamports,
} from "@solana/kit";
import { CUSTODY_CLUSTER_CONFIG } from "#/cluster-config";
import { type Failed, type Proposal, ProviderCallError, type Transfer } from "#/outcome";
import type { FireblocksTransaction } from "./api";

/**
 * Fireblocks' verdict on a sign-only request. A status that is not a verdict is pending only when
 * it is one a cancellation request may still stop; any other, an unrecognised one included, is
 * executing, so it never ends the request and never authorizes a cancellation. A request
 * Fireblocks went on to broadcast is no verdict at all and throws.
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
      return {
        phase: isFireblocksTransactionCancellable(providerStatus) ? "pending" : "executing",
        providerId,
        providerStatus,
      };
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
    return solToLamports(sol(amount));
  } catch (error) {
    if (
      isSolanaError(error, SOLANA_ERROR__FIXED_POINTS__STRICT_MODE_PRECISION_LOSS) ||
      isSolanaError(error, SOLANA_ERROR__FIXED_POINTS__VALUE_OUT_OF_RANGE)
    )
      return null;
    throw error;
  }
}

function failureReason(transaction: FireblocksTransaction): Failed["reason"] {
  if (isFireblocksPolicyRefusal(transaction)) return "policy";
  return transaction.status === "BLOCKED" ? "blocked" : "provider";
}

function broadcastConflict(): ProviderCallError {
  return new ProviderCallError("conflict", null);
}
