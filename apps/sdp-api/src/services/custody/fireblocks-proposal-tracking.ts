import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import { FIREBLOCKS_SIGN_ONLY_OPERATION } from "@sdp/custody/providers/fireblocks/api";
import { fireblocksSigningPhase } from "@sdp/types/fireblocks";
import type { MovementId } from "@sdp/types/movements";
import type { DatabaseClient } from "@/db/client";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import type { FireblocksProposalScope } from "@/db/repositories/fireblocks-signing-proposal";
import { getLogContext, getLogger } from "@/runtime/logger";
import type { ProposalTracking } from "@/services/custody/signing/sign-with-wallet";

/** Records a BYOK Fireblocks wallet's signing proposals. No signing material is stored. */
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
): ProposalTracking {
  const proposals = new FireblocksProposalsRepository(db, scope);
  return {
    create: () =>
      proposals.create({
        ...wallet,
        operation: FIREBLOCKS_SIGN_ONLY_OPERATION,
        assetId: custodyClusterConfig().fireblocks.nativeAsset,
        deadline: new Date(Date.now() + wallet.signingTimeoutMs).toISOString(),
        requestId: getLogContext().request_id ?? null,
      }),
    // A sign-only verdict names no executing phase, so the recorded phase still comes from the
    // provider's status here.
    observe: (externalId, proposal) =>
      proposals.observe(externalId, {
        providerId: proposal.providerId,
        phase: fireblocksSigningPhase(proposal.providerStatus),
        providerStatus: proposal.providerStatus,
      }),
    stop: async (externalId) => {
      await proposals.requestCancellation(externalId, "request_ended");
    },
    withhold: (externalId) => proposals.withholdSignature(externalId),
    failUnaccepted: async (externalId) => {
      const closed = await proposals.failUnaccepted(externalId);
      if (closed)
        getLogger().warn(
          { event: "sdp_fireblocks_signing_proposal_failed", proposal_id: externalId },
          "Fireblocks signing proposal failed before acceptance"
        );
    },
    claimWithdrawal: (externalId, providerId) => proposals.claimWithdrawal(externalId, providerId),
    recordWithdrawal: (externalId, attempt, cancellation) =>
      proposals.recordCancellation(externalId, attempt, cancellation),
  };
}
