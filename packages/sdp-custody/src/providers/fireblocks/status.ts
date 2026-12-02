import {
  isFireblocksBroadcastStatus,
  isFireblocksPolicyRefusal,
  isFireblocksTransactionCancelled,
  isFireblocksTransactionFailed,
} from "@sdp/types/fireblocks";
import { getBase16Encoder, signatureBytes } from "@solana/kit";
import { type Failed, type Proposal, ProviderCallError } from "#/outcome";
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

function failureReason(transaction: FireblocksTransaction): Failed["reason"] {
  if (isFireblocksPolicyRefusal(transaction)) return "policy";
  return transaction.status === "BLOCKED" ? "blocked" : "provider";
}

function broadcastConflict(): ProviderCallError {
  return new ProviderCallError("conflict", null);
}
