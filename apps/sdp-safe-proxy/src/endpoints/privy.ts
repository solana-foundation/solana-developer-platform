import { privyProgramCallSchema } from "@sdp/types/custody-proposals";
import { z } from "zod";
import { type AllowedEndpoint, type ProviderDeclaration, token } from "./endpoint";

const listWallets: AllowedEndpoint = {
  method: "GET",
  path: "/v1/wallets",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: [],
};

const readWallet: AllowedEndpoint = {
  method: "GET",
  path: "/v1/wallets/{wallet}",
  parameters: { wallet: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};

export const createWallet: AllowedEndpoint = {
  method: "POST",
  path: "/v1/wallets",
  parameters: {},
  query: [],
  callers: ["api"],
  requestHeaders: ["privy-idempotency-key"],
};

export const signTransaction: AllowedEndpoint = {
  method: "POST",
  path: "/v1/wallets/{wallet}/rpc",
  parameters: { wallet: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
  body: z.looseObject({ method: z.literal("signTransaction") }).transform(() => ({})),
};

export const signMessage: AllowedEndpoint = {
  method: "POST",
  path: "/v1/wallets/{wallet}/rpc",
  parameters: { wallet: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
  body: z.looseObject({ method: z.literal("signMessage") }).transform(() => ({})),
};

const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
export const transferBody = z.strictObject({
  sdp_owner_id: token,
  sdp_address: address,
  reference_id: token,
  amount: z.string().regex(/^\d{1,20}(?:\.\d{1,9})?$/),
  source: z.union([
    z.strictObject({ chain: z.enum(["solana", "solana_devnet"]), asset: z.literal("sol") }),
    z.strictObject({ chain: z.enum(["solana", "solana_devnet"]), asset_address: address }),
  ]),
  destination: z.strictObject({ address }),
});
export const rpcBody = privyProgramCallSchema.extend({
  sdp_owner_id: token,
  sdp_address: address,
});
export const createRpcIntent: AllowedEndpoint = {
  method: "POST",
  path: "/v1/intents/wallets/{wallet}/rpc",
  parameters: { wallet: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
  body: rpcBody.transform(() => ({})),
};
export const createTransferIntent: AllowedEndpoint = {
  method: "POST",
  path: "/v1/intents/wallets/{wallet}/transfer",
  parameters: { wallet: token },
  query: [],
  callers: ["api"],
  requestHeaders: [],
  body: transferBody.transform(() => ({})),
};
export const rejectTransferIntent: AllowedEndpoint = {
  method: "POST",
  path: "/v1/intents/{transaction}/reject",
  parameters: { transaction: token },
  query: [],
  callers: ["cron"],
  requestHeaders: [],
};
export const readTransferIntent: AllowedEndpoint = {
  method: "GET",
  path: "/v1/intents/{transaction}",
  parameters: { transaction: token },
  query: [],
  callers: ["api", "cron"],
  requestHeaders: [],
};
export const listTransferIntents: AllowedEndpoint = {
  method: "GET",
  path: "/v1/intents",
  parameters: {},
  query: ["intent_type", "resource_id", "cursor"],
  callers: ["api", "cron"],
  requestHeaders: [],
};
export const readTransferAction: AllowedEndpoint = {
  method: "GET",
  path: "/v1/actions",
  parameters: {},
  query: ["reference_id", "include"],
  callers: ["api", "cron"],
  requestHeaders: [],
};
export const approvalEndpoints = [
  createRpcIntent,
  createTransferIntent,
  rejectTransferIntent,
  readTransferIntent,
  listTransferIntents,
  readTransferAction,
];

const endpoints: readonly AllowedEndpoint[] = [
  ...approvalEndpoints,
  listWallets,
  readWallet,
  createWallet,
  signTransaction,
  signMessage,
];

export const PRIVY = {
  hosts: { devnet: "api.privy.io", "mainnet-beta": "api.privy.io" },
  endpoints,
} as const satisfies ProviderDeclaration;
