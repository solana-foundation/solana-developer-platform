import type { FireblocksProposalTracking } from "@sdp/custody/providers/fireblocks/proposals";
import { SigningError } from "@sdp/custody/signing";
import { isFireblocksSignatureAccepted } from "@sdp/types/fireblocks";
import type { MovementId } from "@sdp/types/movements";
import type { DatabaseClient } from "@/db/client";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import type { FireblocksProposalScope } from "@/db/repositories/fireblocks-signing-proposal";
import { getLogContext, getLogger } from "@/runtime/logger";

/** Persist before proposing; a failed write prevents any provider POST. No signing material is stored. */
export function trackFireblocksProposals(
  db: DatabaseClient,
  scope: FireblocksProposalScope,
  wallet: {
    connectionId: string;
    walletId: string;
    sourceAddress: string;
    accountFingerprint: string;
    movement: MovementId;
    signingTimeoutMs: number;
  }
): FireblocksProposalTracking {
  const proposals = new FireblocksProposalsRepository(db, scope);
  return {
    createExternalTxId: (request) =>
      proposals.create({
        ...wallet,
        ...request,
        deadline: new Date(Date.now() + wallet.signingTimeoutMs).toISOString(),
        requestId: getLogContext().request_id ?? null,
      }),
    onSigningStatus: async ({ externalTxId, providerTransactionId, status }) => {
      const accepted = await proposals.observe(externalTxId, providerTransactionId, status);
      if (!accepted && isFireblocksSignatureAccepted(status)) {
        throw new SigningError(
          "Cancellation was requested for this Fireblocks proposal",
          "INVALID_REQUEST"
        );
      }
    },
    onSigningFailure: async ({ externalTxId }) => {
      // The keychain calls this only after an authenticated 404. An accepted
      // transaction remains with reconciliation even if the request itself failed.
      const closed = await proposals.failUnaccepted(externalTxId);
      if (closed)
        getLogger().warn(
          { event: "sdp_fireblocks_signing_proposal_failed", proposal_id: externalTxId },
          "Fireblocks signing proposal failed before acceptance"
        );
    },
    onSigningCleanup: async ({ externalTxId, providerTransactionId, cancelRequested }) => {
      // A create response lost before its status arrives leaves the proposal in
      // submitting although the provider accepted it. Record the status the
      // create would have reported, with the identity the unchanged keychain
      // hook found, so the cancellation below keeps its acknowledgement instead
      // of reconciliation sending the same cancellation again.
      const current = await proposals.get(externalTxId);
      if (providerTransactionId !== undefined && current?.state.providerTransactionId === null)
        await proposals.observe(externalTxId, providerTransactionId, "SUBMITTED");
      await proposals.requestCancellation(externalTxId, "request_ended");
      // The unchanged keychain hook reports its own cleanup attempt after I/O.
      // Retain that evidence so the worker does not immediately send a duplicate.
      const claimed = await proposals.claimCancellation(externalTxId);
      if (claimed)
        await proposals.recordCancellation(
          externalTxId,
          claimed.state.cancelAttempt,
          cancelRequested ? "cancel_accepted" : "cancel_ambiguous"
        );
    },
  };
}
