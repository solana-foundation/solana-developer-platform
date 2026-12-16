import {
  type Address,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  isAddress,
  type SignatureBytes,
  type SignaturesMap,
  signatureBytes,
  type Transaction,
} from "@solana/kit";
import { z } from "zod";
import type { ProviderResponse } from "#/provider";

/** https://docs.privy.io/api-reference/wallets/get */
export function privyWalletPath(walletId: string): string {
  return `/wallets/${encodeURIComponent(walletId)}`;
}

/** https://docs.privy.io/api-reference/wallets/solana/sign-transaction */
export function privyRpcPath(walletId: string): string {
  return `/wallets/${encodeURIComponent(walletId)}/rpc`;
}

export const privyWalletAnswerSchema = z.object({
  chain_type: z.literal("solana"),
  address: z.string().refine(isAddress),
});

/** https://docs.privy.io/api-reference/wallets/create */
export const PRIVY_WALLETS_PATH = "/wallets";

/** A wallet looked up by the external id SDP created it under. */
export function privyExternalWalletPath(externalId: string): string {
  return `/wallets/ext_wal_${encodeURIComponent(externalId)}`;
}

export function privyCreateWalletBody(externalId: string | null, ownerId?: string) {
  if (ownerId)
    return {
      chain_type: "solana",
      owner_id: ownerId,
      ...(externalId && { external_id: externalId }),
    };
  return externalId ? { chain_type: "solana", external_id: externalId } : { chain_type: "solana" };
}

/** The fields SDP reads from a Privy wallet. Its callers check them, so each may be absent. */
export const privyWalletRecordSchema = z
  .object({
    id: z.string().nullish(),
    address: z.string().nullish(),
    owner_id: z.string().nullish(),
    additional_signers: z.array(z.unknown()).optional(),
    archived_at: z.unknown().optional(),
    // An absent or malformed advisory field must never invalidate a created wallet.
    policy_ids: z.unknown().optional(),
    chain_type: z.string().nullish(),
    external_id: z.string().nullish(),
  })
  .transform((wallet) => ({
    ownerId: wallet.owner_id,
    additionalSigners: wallet.additional_signers,
    walletId: wallet.id ?? undefined,
    address: wallet.address ?? undefined,
    externalId: wallet.external_id ?? undefined,
    chain: wallet.chain_type ?? undefined,
    archived: wallet.archived_at != null,
    policyIds: wallet.policy_ids,
  }));

/** Privy answers a wrong secret or an unknown app ID with this 400 code, never with 401. */
const PRIVY_INVALID_CREDENTIALS_CODE = "missing_or_invalid_privy_app_id";
const privyErrorBodySchema = z.object({ code: z.string() });

/** Whether a 400 answer is Privy refusing the credential, rather than refusing the request. */
export function isPrivyCredentialRefusal(response: ProviderResponse): boolean {
  const error = privyErrorBodySchema.safeParse(response.body);
  return error.success && error.data.code === PRIVY_INVALID_CREDENTIALS_CODE;
}

export const privyWalletListAnswerSchema = z.object({ data: z.array(z.unknown()) });

export const privyWalletPolicyAnswerSchema = z.object({
  id: z.string(),
  policy_ids: z.array(z.string().min(1)),
});

export function privySignTransactionBody(transaction: Transaction): Record<string, unknown> {
  return {
    chain_type: "solana",
    method: "signTransaction",
    params: { encoding: "base64", transaction: getBase64EncodedWireTransaction(transaction) },
  };
}

export const privySignTransactionAnswerSchema = z.object({
  method: z.literal("signTransaction"),
  data: z.object({ encoding: z.literal("base64").optional(), signed_transaction: z.base64() }),
});

/**
 * The signature `address` holds in a signed transaction Privy returned, or null when it holds
 * none or is not a transaction. The rest of the returned transaction, its message included, is not used.
 */
export function signatureFromSignedTransaction(
  signedTransaction: string,
  address: Address
): SignatureBytes | null {
  let signatures: SignaturesMap;
  try {
    signatures = getTransactionDecoder().decode(
      getBase64Encoder().encode(signedTransaction)
    ).signatures;
  } catch {
    return null;
  }
  const signature = signatures[address];
  return signature ? signatureBytes(new Uint8Array(signature)) : null;
}
