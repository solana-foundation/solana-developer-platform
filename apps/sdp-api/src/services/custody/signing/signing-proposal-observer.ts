import { ProviderCallError } from "@sdp/custody/outcome";
import type { ProposalStatus } from "@sdp/custody/provider";
import { conflict } from "@/lib/errors";
import { neverCreates, type ProposalAccess, proposalWallet } from "./admitted-proposer";
import { createFireblocksProposalsFromCredential } from "./provider-adapter-factory";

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
  const proposalsOf = (access: ProposalAccess) =>
    createFireblocksProposalsFromCredential(
      { apiKey: access.apiKey, apiSecretPem: access.apiSecretPem },
      neverCreates
    );
  return {
    async status(externalId) {
      const access = await loadAccess();
      try {
        return await (await proposalsOf(access)).status(
          { by: "external_id", id: externalId },
          proposalWallet(access)
        );
      } catch (error) {
        // An answer about another request than the one recorded for this wallet.
        if (error instanceof ProviderCallError && error.kind === "conflict")
          throw conflict("Fireblocks proposal identity changed");
        throw error;
      }
    },
    prepare: loadAccess,
    async cancel(providerId, access) {
      return (await proposalsOf(access)).cancel(providerId);
    },
  };
}
