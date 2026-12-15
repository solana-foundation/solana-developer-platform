import { FIREBLOCKS_ADDRESS_STATUSES } from "@sdp/types/fireblocks";
import { getBase64EncodedWireTransaction, isAddress, type Transaction } from "@solana/kit";
import { z } from "zod";
import type { CustodyVault, ProposalRef, ProviderResponse } from "#/provider";
import { FireblocksApiError, fireblocksErrorCode } from "./http";

/** https://developers.fireblocks.com/reference/createtransaction */
export const FIREBLOCKS_TRANSACTIONS_PATH = "/v1/transactions";

/**
 * https://developers.fireblocks.com/reference/gettransaction and
 * https://developers.fireblocks.com/reference/gettransactionbyexternalid
 */
export function fireblocksTransactionPath(ref: ProposalRef): string {
  const id = encodeURIComponent(ref.id);
  switch (ref.by) {
    case "provider_id":
      return `${FIREBLOCKS_TRANSACTIONS_PATH}/${id}`;
    case "external_id":
      return `${FIREBLOCKS_TRANSACTIONS_PATH}/external_tx_id/${id}`;
    default: {
      const unhandled: never = ref.by;
      throw new Error(`Unhandled proposal reference: ${String(unhandled)}`);
    }
  }
}

/** https://developers.fireblocks.com/reference/canceltransaction */
export function fireblocksCancelPath(transactionId: string): string {
  return `${FIREBLOCKS_TRANSACTIONS_PATH}/${encodeURIComponent(transactionId)}/cancel`;
}

/** https://developers.fireblocks.com/reference/getvaultaccountassetaddressespaginated */
export function fireblocksVaultAddressesPath(vaultAccountId: string, assetId: string): string {
  return `/v1/vault/accounts/${encodeURIComponent(vaultAccountId)}/${encodeURIComponent(assetId)}/addresses_paginated`;
}

export const FIREBLOCKS_SIGN_ONLY_OPERATION = "PROGRAM_CALL";

/** Fireblocks owns the nonce, fee payment, signing and broadcast of this unsigned transaction. */
export function fireblocksProgramCallBody(request: {
  externalId: string;
  vaultAccountId: string;
  assetId: string;
  transaction: Transaction;
}) {
  return {
    operation: "PROGRAM_CALL",
    externalTxId: request.externalId,
    assetId: request.assetId,
    source: { type: "VAULT_ACCOUNT", id: request.vaultAccountId },
    extraParameters: {
      programCallData: getBase64EncodedWireTransaction(request.transaction),
      signOnly: false,
      useDurableNonce: true,
    },
  };
}

export const FIREBLOCKS_TRANSFER_OPERATION = "TRANSFER";

/** A transfer Fireblocks builds, signs and broadcasts to an address given with the request. */
export function fireblocksTransferBody(request: {
  externalId: string;
  vaultAccountId: string;
  assetId: string;
  destinationAddress: string;
  amount: string;
  note: string;
}) {
  return {
    operation: FIREBLOCKS_TRANSFER_OPERATION,
    externalTxId: request.externalId,
    assetId: request.assetId,
    source: { type: "VAULT_ACCOUNT", id: request.vaultAccountId },
    destination: {
      type: "ONE_TIME_ADDRESS",
      oneTimeAddress: { address: request.destinationAddress },
    },
    amount: request.amount,
    treatAsGrossAmount: false,
    note: request.note,
  };
}

const optionalText = z
  .string()
  .max(256)
  .nullish()
  .transform((value) => value ?? undefined);
const optionalAmount = z
  .string()
  .max(100)
  .regex(/^\d+(\.\d+)?$/)
  .nullish()
  .transform((value) => value ?? undefined);

/** One Fireblocks transaction, as its create and read calls answer. */
export const fireblocksTransactionSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9:_-]{1,128}$/),
  status: z.string().regex(/^[A-Z0-9_]{1,100}$/),
  subStatus: optionalText,
  txHash: optionalText,
  externalTxId: optionalText,
  operation: optionalText,
  assetId: optionalText,
  source: z
    .object({ type: z.string().max(256), id: z.string().max(256) })
    .nullish()
    .transform((value) => value ?? undefined),
  destinationAddress: optionalText,
  amountInfo: z
    .object({ amount: optionalAmount, requestedAmount: optionalAmount, netAmount: optionalAmount })
    .nullish()
    .transform((value) => value ?? undefined),
  feeCurrency: optionalText,
  feeInfo: z
    .object({ networkFee: optionalAmount })
    .nullish()
    .transform((value) => value ?? undefined),
  signedMessages: z
    .array(
      z.object({
        signature: z.object({ fullSig: z.string().regex(/^[a-fA-F0-9]{128}$/) }),
      })
    )
    .max(16)
    .nullish()
    .transform((value) => value ?? undefined)
    .optional(),
});
export type FireblocksTransaction = z.infer<typeof fireblocksTransactionSchema>;

export const fireblocksCancelAnswerSchema = z.object({ success: z.boolean() });

/** https://developers.fireblocks.com/reference/getsupportedassets */
export const FIREBLOCKS_SUPPORTED_ASSETS_PATH = "/v1/supported_assets";

/**
 * The asset catalogue and address books are whole-workspace lists that Fireblocks does not page,
 * and a vault page carries every asset of each of its accounts.
 */
export const FIREBLOCKS_LIST_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export const fireblocksSupportedAssetsSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(256),
      type: z.string(),
      nativeAsset: optionalText,
      issuerAddress: optionalText,
      decimals: z.number().int().min(0).max(255).optional(),
    })
  )
  .max(100_000);
export type FireblocksSupportedAsset = z.infer<typeof fireblocksSupportedAssetsSchema>[number];

/**
 * https://developers.fireblocks.com/reference/getexternalwallets and
 * https://developers.fireblocks.com/reference/getinternalwallets: the workspace's address book.
 */
export const FIREBLOCKS_ADDRESS_BOOK_PATHS = [
  "/v1/external_wallets",
  "/v1/internal_wallets",
] as const;

export const fireblocksAddressBookSchema = z
  .array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      assets: z.array(
        z.object({
          id: z.string(),
          address: z.string(),
          status: z.enum(FIREBLOCKS_ADDRESS_STATUSES),
          activationTime: z.string().nullish(),
        })
      ),
    })
  )
  .max(10_000);

/** A vault account holds one Solana address; an answer with none or several names no wallet. */
export const fireblocksVaultAddressesAnswerSchema = z.object({
  addresses: z.tuple([z.object({ address: z.string().refine(isAddress) })]),
});

/** https://developers.fireblocks.com/reference/createvaultaccount */
export const FIREBLOCKS_VAULT_ACCOUNTS_PATH = "/v1/vault/accounts";

/**
 * https://developers.fireblocks.com/reference/getvaultaccount. The vault paths below carry their
 * ids unencoded, exactly as the token signs them.
 */
export function fireblocksVaultPath(vaultAccountId: string): string {
  return `${FIREBLOCKS_VAULT_ACCOUNTS_PATH}/${vaultAccountId}`;
}

/** https://developers.fireblocks.com/reference/createvaultaccountasset */
export function fireblocksVaultAssetPath(vaultAccountId: string, assetId: string): string {
  return `${fireblocksVaultPath(vaultAccountId)}/${assetId}`;
}

/** The first page of one address, read while a new asset wallet is still being given one. */
export function fireblocksFirstAddressPath(vaultAccountId: string, assetId: string): string {
  return `${fireblocksVaultAssetPath(vaultAccountId, assetId)}/addresses_paginated?limit=1`;
}

export const fireblocksCreatedVaultSchema = z.object({ id: z.string().min(1) });

export const fireblocksAddressListSchema = z.object({ addresses: z.array(z.unknown()) });

export const fireblocksListedAddressSchema = z.object({ address: z.string().refine(isAddress) });

export const fireblocksVaultSchema = z.object({
  id: z.string().regex(/^\d{1,100}$/),
  name: z.string(),
  assets: z.array(z.object({ id: z.string() })),
});

type FireblocksVaultAnswer = z.output<typeof fireblocksVaultSchema>;

/** One vault account as SDP shows it. */
export function fireblocksVault(item: FireblocksVaultAnswer, nativeAsset: string): CustodyVault {
  return {
    id: item.id,
    name: item.name.trim().slice(0, 256) || `Vault ${item.id}`,
    hasSolanaWallet: item.assets.some((asset) => asset.id === nativeAsset),
  };
}

export function isFireblocksSuccess(response: ProviderResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

/**
 * The error callers of the vault handlers branch on, for an answer that is not a success. It
 * keeps Fireblocks' numeric error code, never its text.
 */
export function fireblocksApiError(response: ProviderResponse): FireblocksApiError {
  return new FireblocksApiError(response.status, fireblocksErrorCode(response));
}
