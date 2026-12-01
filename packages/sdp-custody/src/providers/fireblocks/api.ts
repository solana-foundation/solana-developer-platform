import { getBase64EncodedWireTransaction, isAddress, type Transaction } from "@solana/kit";
import { z } from "zod";
import type { ProposalRef } from "#/provider";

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

/** Every operation SDP has ever used to ask Fireblocks for a signature. New requests are sign-only. */
export const FIREBLOCKS_SIGNING_OPERATIONS = [FIREBLOCKS_SIGN_ONLY_OPERATION, "RAW"] as const;

/** A transaction SDP compiled, for Fireblocks to sign and never broadcast. */
export function fireblocksSignOnlyBody(request: {
  externalId: string;
  vaultAccountId: string;
  assetId: string;
  transaction: Transaction;
}) {
  return {
    operation: FIREBLOCKS_SIGN_ONLY_OPERATION,
    externalTxId: request.externalId,
    assetId: request.assetId,
    source: { type: "VAULT_ACCOUNT", id: request.vaultAccountId },
    extraParameters: {
      programCallData: getBase64EncodedWireTransaction(request.transaction),
      signOnly: true,
      useDurableNonce: false,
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

/** A vault account holds one Solana address; an answer with none or several names no wallet. */
export const fireblocksVaultAddressesAnswerSchema = z.object({
  addresses: z.tuple([z.object({ address: z.string().refine(isAddress) })]),
});
