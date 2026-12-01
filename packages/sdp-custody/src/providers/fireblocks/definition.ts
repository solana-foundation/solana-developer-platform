import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { type Proposal, ProviderCallError, parseAnswer } from "#/outcome";
import type { CustodyProviderDefinition, ProposalRef, WalletRef } from "#/provider";
import {
  FIREBLOCKS_SIGN_ONLY_OPERATION,
  FIREBLOCKS_TRANSACTIONS_PATH,
  type FireblocksTransaction,
  fireblocksCancelAnswerSchema,
  fireblocksCancelPath,
  fireblocksSignOnlyBody,
  fireblocksTransactionPath,
  fireblocksTransactionSchema,
  fireblocksVaultAddressesAnswerSchema,
  fireblocksVaultAddressesPath,
} from "./api";
import { fireblocksProposal } from "./status";

/**
 * Fireblocks vault accounts. Custody Proposals only: every signature is a sign-only request that
 * is created, read until Fireblocks decides, and cancelled if SDP gives up on it. The wallet id
 * is the vault account id.
 */
export const fireblocksProvider = {
  id: "fireblocks",
  walletIdPrefix: "fb_",
  async getWallet(send, walletId): Promise<{ address: Address }> {
    const answer = parseAnswer(
      fireblocksVaultAddressesAnswerSchema,
      await send({
        method: "GET",
        path: fireblocksVaultAddressesPath(walletId, custodyClusterConfig().fireblocks.nativeAsset),
      })
    );
    // SAFETY: the schema requires at least one address.
    return { address: (answer.addresses[0] as (typeof answer.addresses)[number]).address };
  },
  proposal: {
    async create(send, { wallet, transaction, externalId }): Promise<Proposal> {
      return fireblocksProposal(
        parseAnswer(
          fireblocksTransactionSchema,
          await send({
            method: "POST",
            path: FIREBLOCKS_TRANSACTIONS_PATH,
            body: fireblocksSignOnlyBody({
              externalId,
              vaultAccountId: wallet.walletId,
              assetId: custodyClusterConfig().fireblocks.nativeAsset,
              transaction,
            }),
            idempotencyKey: externalId,
          })
        )
      );
    },
    async read(send, ref, wallet): Promise<Proposal | null> {
      const response = await send({ method: "GET", path: fireblocksTransactionPath(ref) });
      if (response.status === 404) return null;
      const transaction = parseAnswer(fireblocksTransactionSchema, response);
      if (!isSignOnlyRequestOf(transaction, ref, wallet)) {
        throw new ProviderCallError("conflict", response.status);
      }
      return fireblocksProposal(transaction);
    },
    async cancel(send, providerId): Promise<boolean> {
      return parseAnswer(
        fireblocksCancelAnswerSchema,
        await send({ method: "POST", path: fireblocksCancelPath(providerId) })
      ).success;
    },
  },
} as const satisfies CustodyProviderDefinition;

/** Whether a transaction Fireblocks returned is the sign-only request SDP created for this wallet. */
function isSignOnlyRequestOf(
  transaction: FireblocksTransaction,
  ref: ProposalRef,
  wallet: WalletRef
): boolean {
  return (
    (ref.by === "provider_id" ? transaction.id : transaction.externalTxId) === ref.id &&
    transaction.operation === FIREBLOCKS_SIGN_ONLY_OPERATION &&
    transaction.assetId === custodyClusterConfig().fireblocks.nativeAsset &&
    transaction.source?.type === "VAULT_ACCOUNT" &&
    transaction.source.id === wallet.walletId
  );
}
