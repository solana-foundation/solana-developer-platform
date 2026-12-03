import type { ProposalStatus } from "@sdp/custody/provider";
import { proposalsOf } from "./admitted-signer";
import {
  neverCreates,
  type ProposalAccess,
  proposalClient,
  proposalWallet,
  refuseMismatchedAnswer,
} from "./admitted-transfer-proposer";

/**
 * Recovery for a recorded signing proposal: it reads the proposal's id and status and can ask
 * for its cancellation. It never creates a proposal and never receives a signature.
 */
export interface SigningProposalObserver {
  status(externalId: string): Promise<ProposalStatus | null>;
  /**
   * Resolves account-bound access before the caller claims the attempt: a setup failure proves
   * nothing was sent, so it surfaces while nothing is claimed instead of consuming one.
   */
  prepare(): Promise<ProposalAccess>;
  /**
   * Sends the cancellation with the access resolved via {@link prepare} once the attempt is
   * claimed. It never resolves access itself, so a claimed attempt's only uncertainty is the
   * provider call.
   */
  cancel(providerId: string, access: ProposalAccess): Promise<boolean>;
}

export function signingProposalObserver(
  loadAccess: () => Promise<ProposalAccess>
): SigningProposalObserver {
  const proposalsFor = async (access: ProposalAccess) =>
    proposalsOf(await proposalClient(access, neverCreates));
  return {
    async status(externalId) {
      const access = await loadAccess();
      return refuseMismatchedAnswer(
        (await proposalsFor(access)).status(
          { by: "external_id", id: externalId },
          proposalWallet(access)
        ),
        ["conflict"],
        "Fireblocks proposal identity changed"
      );
    },
    prepare: loadAccess,
    async cancel(providerId, access) {
      return (await proposalsFor(access)).cancel(providerId);
    },
  };
}
