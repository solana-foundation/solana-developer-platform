import { FIREBLOCKS_SUPPORTED_ASSETS_PATH } from "@sdp/types/fireblocks";
import { isAddress } from "@solana/addresses";
import { z } from "zod";
import {
  type AllowedEndpoint,
  digits,
  type ProviderDeclaration,
  token,
} from "@/endpoints/endpoint";

export const FIREBLOCKS_NATIVE_ASSET = z.enum(["SOL", "SOL_TEST"]);
const VAULT_SOURCE = z.looseObject({ type: z.literal("VAULT_ACCOUNT"), id: digits });

// Safe Proxy deploys before the API. Accept all positive decimal spellings the API validates.
const DECIMAL_AMOUNT = z
  .string()
  .regex(/^0*(?:[1-9][0-9]{0,99})?(?:\.[0-9]{0,100})?$/)
  .regex(/[1-9]/);

const readVaultAddresses: AllowedEndpoint = {
  method: "GET",
  path: "/v1/vault/accounts/{vault}/{asset}/addresses_paginated",
  parameters: { vault: digits, asset: FIREBLOCKS_NATIVE_ASSET },
  query: ["limit"],
  callers: ["api", "cron"],
  requestHeaders: [],
};

const listVaults: AllowedEndpoint = {
  method: "GET",
  path: "/v1/vault/accounts_paged",
  parameters: {},
  query: ["limit", "assetId", "after", "namePrefix"],
  callers: ["api"],
  requestHeaders: [],
};

const readVault: AllowedEndpoint = {
  method: "GET",
  path: "/v1/vault/accounts/{vault}",
  parameters: { vault: digits },
  query: [],
  callers: ["api"],
  requestHeaders: [],
};

const listSupportedAssets: AllowedEndpoint = {
  method: "GET",
  path: FIREBLOCKS_SUPPORTED_ASSETS_PATH,
  parameters: {},
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};

const listExternalWallets: AllowedEndpoint = {
  method: "GET",
  path: "/v1/external_wallets",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: [],
};

const listInternalWallets: AllowedEndpoint = {
  method: "GET",
  path: "/v1/internal_wallets",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: [],
};

const readTransaction: AllowedEndpoint = {
  method: "GET",
  path: "/v1/transactions/{transaction}",
  parameters: { transaction: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};

const readTransactionByExternalId: AllowedEndpoint = {
  method: "GET",
  path: "/v1/transactions/external_tx_id/{externalTxId}",
  parameters: { externalTxId: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};

const createVault: AllowedEndpoint = {
  method: "POST",
  path: "/v1/vault/accounts",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: ["idempotency-key"],
};

const activateVaultAsset: AllowedEndpoint = {
  method: "POST",
  path: "/v1/vault/accounts/{vault}/{asset}",
  parameters: { vault: digits, asset: FIREBLOCKS_NATIVE_ASSET },
  query: [],
  callers: ["api"],
  requestHeaders: ["idempotency-key"],
};

const cancelTransaction: AllowedEndpoint = {
  method: "POST",
  path: "/v1/transactions/{transaction}/cancel",
  parameters: { transaction: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};

const signProgramCall: AllowedEndpoint = {
  method: "POST",
  path: "/v1/transactions",
  parameters: {},
  query: [],
  callers: ["api", "cron"],
  requestHeaders: ["idempotency-key"],
  // Older clients request sign-only. Current clients require Fireblocks to use a durable nonce.
  body: z
    .looseObject({
      operation: z.literal("PROGRAM_CALL"),
      source: VAULT_SOURCE,
      extraParameters: z.discriminatedUnion("signOnly", [
        z.looseObject({ signOnly: z.literal(true) }),
        z.looseObject({ signOnly: z.literal(false), useDurableNonce: z.literal(true) }),
      ]),
    })
    .transform((body) => ({ vault: body.source.id })),
};

export const FIREBLOCKS_TRANSFER: AllowedEndpoint = {
  method: "POST",
  path: "/v1/transactions",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: ["idempotency-key"],
  body: z
    .strictObject({
      operation: z.literal("TRANSFER"),
      externalTxId: token,
      assetId: z.string().min(1).max(256),
      source: z.strictObject(VAULT_SOURCE.shape),
      destination: z.strictObject({
        type: z.literal("ONE_TIME_ADDRESS"),
        oneTimeAddress: z.strictObject({ address: z.string().refine(isAddress) }),
      }),
      amount: DECIMAL_AMOUNT,
      treatAsGrossAmount: z.literal(false),
      note: z.string(),
    })
    .transform((body) => ({ vault: body.source.id, transferAssetId: body.assetId })),
};

const readActivePolicy: AllowedEndpoint = {
  method: "GET",
  path: "/v1/tap/active_policy",
  parameters: {},
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};

const endpoints: readonly AllowedEndpoint[] = [
  readVaultAddresses,
  listVaults,
  readVault,
  listSupportedAssets,
  listExternalWallets,
  listInternalWallets,
  readTransaction,
  readTransactionByExternalId,
  createVault,
  activateVaultAsset,
  cancelTransaction,
  signProgramCall,
  FIREBLOCKS_TRANSFER,
  readActivePolicy,
];

export const FIREBLOCKS_GENERATED_KEY_ENDPOINTS: readonly AllowedEndpoint[] = [listVaults];

export const FIREBLOCKS = {
  hosts: { devnet: "sandbox-api.fireblocks.io", "mainnet-beta": "api.fireblocks.io" },
  endpoints,
} as const satisfies ProviderDeclaration;
