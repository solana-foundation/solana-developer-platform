import { z } from "zod";
import { type AllowedEndpoint, digits, type ProviderDeclaration, token } from "./endpoint";

const ASSET = z.enum(["SOL", "SOL_TEST"]);

const readVaultAddresses: AllowedEndpoint = {
  method: "GET",
  path: "/v1/vault/accounts/{vault}/{asset}/addresses_paginated",
  parameters: { vault: digits, asset: ASSET },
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
  path: "/v1/supported_assets",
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
  parameters: { vault: digits, asset: ASSET },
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
  // Sign-only (SDP signs) and durable-nonce (the provider signs and broadcasts) program calls.
  // Sign-only (the provider signs and returns the signature) and the durable-nonce variant (the
  // provider signs and broadcasts itself) are the two program-call forms SDP sends.
  body: z.union([
    z.looseObject({
      operation: z.literal("PROGRAM_CALL"),
      extraParameters: z.looseObject({ signOnly: z.literal(true) }),
    }),
    z.looseObject({
      operation: z.literal("PROGRAM_CALL"),
      extraParameters: z.looseObject({
        signOnly: z.literal(false),
        useDurableNonce: z.literal(true),
      }),
    }),
  ]),
};

const createTransfer: AllowedEndpoint = {
  method: "POST",
  path: "/v1/transactions",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: ["idempotency-key"],
  body: z.looseObject({ operation: z.literal("TRANSFER") }),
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
  createTransfer,
  readActivePolicy,
];

export const FIREBLOCKS_GENERATED_KEY_ENDPOINTS: readonly AllowedEndpoint[] = [listVaults];

export const FIREBLOCKS = {
  hosts: { devnet: "sandbox-api.fireblocks.io", "mainnet-beta": "api.fireblocks.io" },
  endpoints,
} as const satisfies ProviderDeclaration;
