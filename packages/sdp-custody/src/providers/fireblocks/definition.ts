import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { type Proposal, ProviderCallError, parseAnswer, type Transfer } from "#/outcome";
import type {
  CustodyProviderDefinition,
  CustodyVault,
  ProposalRef,
  ProposalStatus,
  Send,
  VaultAddresses,
  WalletRef,
} from "#/provider";
import { SigningError } from "#/signing";
import {
  FIREBLOCKS_SIGN_ONLY_OPERATION,
  FIREBLOCKS_TRANSACTIONS_PATH,
  FIREBLOCKS_TRANSFER_OPERATION,
  FIREBLOCKS_VAULT_ACCOUNTS_PATH,
  type FireblocksTransaction,
  fireblocksAddressListSchema,
  fireblocksApiError,
  fireblocksCancelAnswerSchema,
  fireblocksCancelPath,
  fireblocksCreatedVaultSchema,
  fireblocksFirstAddressPath,
  fireblocksListedAddressSchema,
  fireblocksSignOnlyBody,
  fireblocksTransactionPath,
  fireblocksTransactionSchema,
  fireblocksTransferBody,
  fireblocksVault,
  fireblocksVaultAddressesAnswerSchema,
  fireblocksVaultAddressesPath,
  fireblocksVaultAssetPath,
  fireblocksVaultPath,
  fireblocksVaultSchema,
  isFireblocksSuccess,
} from "./api";
import { fireblocksProposal, fireblocksTransfer } from "./status";

/**
 * Fireblocks vault accounts. It has no Direct Signing: every signature is a sign-only request
 * that is created, read until Fireblocks decides, and cancelled if SDP gives up on it. A transfer
 * is built, signed and broadcast by Fireblocks. The wallet id is the vault account id. The vault
 * handlers throw a `FireblocksApiError` for an error status, which their callers branch on. An
 * empty success to `vaults.create` throws a `ProviderCallError`; a vault `vaults.read` cannot
 * read, or one that is another vault, throws a `SigningError`.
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
      const transaction = await signingRequest(send, ref, wallet);
      return transaction && fireblocksProposal(transaction);
    },
    async status(send, ref, wallet): Promise<ProposalStatus | null> {
      const transaction = await signingRequest(send, ref, wallet);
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
      if (!isRequestOf(transaction, ref, FIREBLOCKS_TRANSFER_OPERATION, assetId, wallet)) {
        throw new ProviderCallError("conflict", response.status);
      }
      return fireblocksTransfer(transaction);
    },
    cancel: cancelTransaction,
  },
  vaults: {
    async create(send, { name, customerRefId, idempotencyKey }): Promise<string | null> {
      const response = await send({
        method: "POST",
        path: FIREBLOCKS_VAULT_ACCOUNTS_PATH,
        idempotencyKey,
        body: { name, customerRefId },
      });
      if (!isFireblocksSuccess(response)) throw fireblocksApiError(response);
      // A success SDP cannot read may still have created the vault.
      if (response.body === null) throw new ProviderCallError("unreadable_answer", response.status);
      const created = fireblocksCreatedVaultSchema.safeParse(response.body);
      return created.success ? created.data.id : null;
    },
    async addAsset(send, { vaultId, assetId, idempotencyKey }): Promise<void> {
      const response = await send({
        method: "POST",
        path: fireblocksVaultAssetPath(vaultId, assetId),
        idempotencyKey,
        body: {},
      });
      // 409: the vault already holds the asset's wallet.
      if (!isFireblocksSuccess(response) && response.status !== 409) {
        throw fireblocksApiError(response);
      }
    },
    async addresses(send, vaultId, assetId): Promise<VaultAddresses> {
      const response = await send({
        method: "GET",
        path: fireblocksFirstAddressPath(vaultId, assetId),
      });
      if (!isFireblocksSuccess(response)) throw fireblocksApiError(response);
      const list = fireblocksAddressListSchema.safeParse(response.body);
      if (!list.success || list.data.addresses.length === 0) return { listed: false };
      const first = fireblocksListedAddressSchema.safeParse(list.data.addresses[0]);
      return { listed: true, first: first.success ? first.data.address : null };
    },
    async read(send, vaultId, assetId): Promise<CustodyVault> {
      const response = await send({ method: "GET", path: fireblocksVaultPath(vaultId) });
      if (!isFireblocksSuccess(response)) throw fireblocksApiError(response);
      const parsed = fireblocksVaultSchema.safeParse(response.body);
      if (!parsed.success)
        throw new SigningError("Invalid Fireblocks vault response", "PROVIDER_NOT_CONFIGURED");
      const vault = fireblocksVault(parsed.data, assetId);
      if (vault.id !== vaultId)
        throw new SigningError("Fireblocks vault identity mismatch", "CONFLICT");
      return vault;
    },
  },
} as const satisfies CustodyProviderDefinition;

/** The signing request SDP created for this wallet, or null when Fireblocks holds none. */
async function signingRequest(
  send: Send,
  ref: ProposalRef,
  wallet: WalletRef
): Promise<FireblocksTransaction | null> {
  const response = await send({ method: "GET", path: fireblocksTransactionPath(ref) });
  if (response.status === 404) return null;
  const transaction = parseAnswer(fireblocksTransactionSchema, response);
  const assetId = custodyClusterConfig().fireblocks.nativeAsset;
  if (!isRequestOf(transaction, ref, FIREBLOCKS_SIGN_ONLY_OPERATION, assetId, wallet)) {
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
  operation: string,
  assetId: string,
  wallet: WalletRef
): boolean {
  return (
    (ref.by === "provider_id" ? transaction.id : transaction.externalTxId) === ref.id &&
    transaction.operation === operation &&
    transaction.assetId === assetId &&
    transaction.source?.type === "VAULT_ACCOUNT" &&
    transaction.source.id === wallet.walletId
  );
}
