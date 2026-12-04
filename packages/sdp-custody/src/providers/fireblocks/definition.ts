import type { FireblocksAddressStatus } from "@sdp/types/fireblocks";
import type { Address } from "@solana/kit";
import { z } from "zod";
import { custodyClusterConfig } from "#/cluster-config";
import { type Proposal, ProviderCallError, parseAnswer, type Transfer } from "#/outcome";
import type {
  CustodyProviderDefinition,
  CustodyVault,
  DestinationState,
  ProposalRef,
  ProposalStatus,
  Send,
  TransferAsset,
  WalletRef,
} from "#/provider";
import { SigningError } from "#/signing";
import {
  FIREBLOCKS_ADDRESS_BOOK_PATHS,
  FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
  FIREBLOCKS_SIGN_ONLY_OPERATION,
  FIREBLOCKS_SUPPORTED_ASSETS_PATH,
  FIREBLOCKS_TRANSACTIONS_PATH,
  FIREBLOCKS_TRANSFER_OPERATION,
  type FireblocksSupportedAsset,
  type FireblocksTransaction,
  fireblocksAddressBookSchema,
  fireblocksApiError,
  fireblocksCancelAnswerSchema,
  fireblocksCancelPath,
  fireblocksSignOnlyBody,
  fireblocksSupportedAssetsSchema,
  fireblocksTransactionPath,
  fireblocksTransactionSchema,
  fireblocksTransferBody,
  fireblocksVault,
  fireblocksVaultAddressesAnswerSchema,
  fireblocksVaultAddressesPath,
  fireblocksVaultPath,
  fireblocksVaultSchema,
  isFireblocksSuccess,
} from "./api";
import { createFireblocksVaultWallet } from "./provisioning";
import { fireblocksProposal, fireblocksTransfer } from "./status";

const VAULT_ACCOUNT_ID = /^\d{1,100}$/;

/** The vault account a proposal acts from. The asset it moves is bound beside it, not in it. */
const fireblocksAccountSchema = z.strictObject({
  vaultAccountId: z.string().regex(VAULT_ACCOUNT_ID),
});
type FireblocksAccount = z.infer<typeof fireblocksAccountSchema>;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Fireblocks vault accounts. It has no Direct Signing: every signature is a sign-only request
 * that is created, read until Fireblocks decides, and cancelled if SDP gives up on it. A transfer
 * is built, signed and broadcast by Fireblocks. The wallet id is the vault account id.
 * `vaults.read` throws a `FireblocksApiError` for an error status, which its callers branch on,
 * and a `SigningError` for a vault it cannot read or one that is another vault.
 */
export const fireblocksProvider = {
  id: "fireblocks",
  walletIdPrefix: "fb_",
  account: {
    schema: fireblocksAccountSchema,
    fromWallet(walletId): FireblocksAccount | null {
      const vaultAccountId = walletId.startsWith("fb_") ? walletId.slice("fb_".length) : null;
      return vaultAccountId !== null && VAULT_ACCOUNT_ID.test(vaultAccountId)
        ? { vaultAccountId }
        : null;
    },
    matches: (bound: FireblocksAccount, live: FireblocksAccount): boolean =>
      bound.vaultAccountId === live.vaultAccountId,
  },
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
      if (!transaction) return null;
      // The same verdict a read gives, without the signature: one reading of every status.
      const { providerId, phase, providerStatus } = fireblocksProposal(transaction);
      return { providerId, phase, providerStatus };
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
    async asset(send, { mint }): Promise<TransferAsset | null> {
      const nativeAsset = custodyClusterConfig().fireblocks.nativeAsset;
      if (mint === null) return { assetId: nativeAsset, decimals: 9 };
      const assets = parseAnswer(
        fireblocksSupportedAssetsSchema,
        await send({
          method: "GET",
          path: FIREBLOCKS_SUPPORTED_ASSETS_PATH,
          maxResponseBytes: FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
        })
      );
      return uniqueMintAsset(assets, nativeAsset, mint);
    },
    async destination(send, { assetId, address }): Promise<DestinationState> {
      const books = await Promise.all(
        FIREBLOCKS_ADDRESS_BOOK_PATHS.map(async (path) =>
          parseAnswer(
            fireblocksAddressBookSchema,
            await send({
              method: "GET",
              path,
              maxResponseBytes: FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
            })
          )
        )
      );
      const entries = books
        .flat()
        .flatMap((wallet) => wallet.assets)
        .filter((entry) => entry.id === assetId && entry.address === address);
      return destinationState(entries, Date.now());
    },
  },
  createWallet: (send, request) => createFireblocksVaultWallet(send, request, delay),
  vaults: {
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

/** The one Solana asset on this cluster issued under `mint`, or null for none or several. */
function uniqueMintAsset(
  assets: FireblocksSupportedAsset[],
  nativeAsset: string,
  mint: Address
): TransferAsset | null {
  const [match, ...others] = assets.filter(
    (asset) =>
      asset.type === "SOL_ASSET" &&
      asset.nativeAsset === nativeAsset &&
      asset.issuerAddress === mint
  );
  if (match?.decimals === undefined || others.length > 0 || match.decimals > 18) return null;
  return { assetId: match.id, decimals: match.decimals };
}

/**
 * Approved and active wins; an approved entry still in its activation delay, or one waiting for
 * approval, is pending; anything else (no entry, rejected) is not whitelisted. `entries` are the
 * address book's entries for exactly this asset and address.
 */
function destinationState(
  entries: { status: FireblocksAddressStatus; activationTime?: string | null }[],
  now: number
): DestinationState {
  const approved = entries.filter((entry) => entry.status === "APPROVED");
  if (
    approved.some(
      (entry) =>
        !entry.activationTime ||
        (Number.isFinite(Date.parse(entry.activationTime)) &&
          Date.parse(entry.activationTime) <= now)
    )
  )
    return "approved";
  if (approved.length > 0 || entries.some((entry) => entry.status === "WAITING_FOR_APPROVAL"))
    return "pending";
  return "not_whitelisted";
}
