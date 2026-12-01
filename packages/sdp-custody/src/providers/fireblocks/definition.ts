import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { type Proposal, ProviderCallError, parseAnswer, type Transfer } from "#/outcome";
import type {
  CustodyProviderDefinition,
  ProposalRef,
  ProposalStatus,
  Send,
  WalletRef,
} from "#/provider";
import {
  FIREBLOCKS_SIGN_ONLY_OPERATION,
  FIREBLOCKS_SIGNING_OPERATIONS,
  FIREBLOCKS_TRANSACTIONS_PATH,
  FIREBLOCKS_TRANSFER_OPERATION,
  type FireblocksTransaction,
  fireblocksCancelAnswerSchema,
  fireblocksCancelPath,
  fireblocksSignOnlyBody,
  fireblocksTransactionPath,
  fireblocksTransactionSchema,
  fireblocksTransferBody,
  fireblocksVaultAddressesAnswerSchema,
  fireblocksVaultAddressesPath,
} from "./api";
import { fireblocksProposal, fireblocksTransfer } from "./status";

/**
 * Fireblocks vault accounts. It has no Direct Signing: every signature is a sign-only request
 * that is created, read until Fireblocks decides, and cancelled if SDP gives up on it. A transfer
 * is built, signed and broadcast by Fireblocks. The wallet id is the vault account id.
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
    return { address: answer.addresses[0].address };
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
      const transaction = await signingRequest(send, ref, wallet, [FIREBLOCKS_SIGN_ONLY_OPERATION]);
      return transaction && fireblocksProposal(transaction);
    },
    async status(send, ref, wallet): Promise<ProposalStatus | null> {
      // A request recorded before sign-only program calls can still be followed to its end.
      const transaction = await signingRequest(send, ref, wallet, FIREBLOCKS_SIGNING_OPERATIONS);
      return transaction && { providerId: transaction.id, providerStatus: transaction.status };
    },
    cancel: cancelTransaction,
  },
  transfer: {
    async create(
      send,
      { wallet, externalId, assetId, destinationAddress, amount, note }
    ): Promise<Transfer> {
      return fireblocksTransfer(
        parseAnswer(
          fireblocksTransactionSchema,
          await send({
            method: "POST",
            path: FIREBLOCKS_TRANSACTIONS_PATH,
            body: fireblocksTransferBody({
              externalId,
              vaultAccountId: wallet.walletId,
              assetId,
              destinationAddress,
              amount,
              note,
            }),
            idempotencyKey: externalId,
          })
        )
      );
    },
    async read(send, ref, { wallet, assetId }): Promise<Transfer | null> {
      const response = await send({ method: "GET", path: fireblocksTransactionPath(ref) });
      if (response.status === 404) return null;
      const transaction = parseAnswer(fireblocksTransactionSchema, response);
      if (!isRequestOf(transaction, ref, [FIREBLOCKS_TRANSFER_OPERATION], assetId, wallet)) {
        throw new ProviderCallError("conflict", response.status);
      }
      return fireblocksTransfer(transaction);
    },
    cancel: cancelTransaction,
  },
} as const satisfies CustodyProviderDefinition;

/** The signing request SDP created for this wallet, or null when Fireblocks holds none. */
async function signingRequest(
  send: Send,
  ref: ProposalRef,
  wallet: WalletRef,
  operations: readonly string[]
): Promise<FireblocksTransaction | null> {
  const response = await send({ method: "GET", path: fireblocksTransactionPath(ref) });
  if (response.status === 404) return null;
  const transaction = parseAnswer(fireblocksTransactionSchema, response);
  const assetId = custodyClusterConfig().fireblocks.nativeAsset;
  if (!isRequestOf(transaction, ref, operations, assetId, wallet)) {
    throw new ProviderCallError("conflict", response.status);
  }
  return transaction;
}

/** One endpoint cancels a sign-only request and a transfer alike. */
async function cancelTransaction(send: Send, providerId: string): Promise<boolean> {
  return parseAnswer(
    fireblocksCancelAnswerSchema,
    await send({ method: "POST", path: fireblocksCancelPath(providerId) })
  ).success;
}

/** Whether a transaction Fireblocks returned is the request SDP created for this wallet. */
function isRequestOf(
  transaction: FireblocksTransaction,
  ref: ProposalRef,
  operations: readonly string[],
  assetId: string,
  wallet: WalletRef
): boolean {
  return (
    (ref.by === "provider_id" ? transaction.id : transaction.externalTxId) === ref.id &&
    transaction.operation !== undefined &&
    operations.includes(transaction.operation) &&
    transaction.assetId === assetId &&
    transaction.source?.type === "VAULT_ACCOUNT" &&
    transaction.source.id === wallet.walletId
  );
}
