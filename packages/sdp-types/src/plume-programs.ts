import type { SolanaCluster } from "./well-known-tokens";

/** Public mainnet program IDs from Plume's Solana integration guides. */
export const PLUME_API_BASE_URL = "https://api.nest.credit/v1";
export const PLUME_CHAIN_ID = 98866;
export const PLUME_CCTP_DOMAIN = 22;
export const PLUME_ENDPOINT_ID = 30370;
export const PLUME_SOLANA_ENDPOINT_ID = 30168;
export const PLUME_PROGRAMS = {
  // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
  oft: "ChEfPd3RzLeYiRwp1K9evimmaFSd6DV1S4Mv5q5Aj1th",
  // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
  endpoint: "76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6",
  // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
  tokenMessenger: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
  // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
  messageTransmitter: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
} as const;

/**
 * Programs the OFT `send` reaches through LayerZero's endpoint: the send library, its fee
 * quotes and the DVNs Plume's OApp configuration names. Kora checks inner instructions
 * against its allowlist, so a sponsored redemption needs every one. Read from finalized
 * mainnet nOPAL and nBND redemptions (2026-12-18); a DVN Plume adds later fails closed.
 */
export const PLUME_LAYERZERO_SEND_PROGRAMS = {
  // biome-ignore lint/security/noSecrets: public LayerZero program address.
  sendLibrary: "7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH",
  // biome-ignore lint/security/noSecrets: public LayerZero program address.
  executor: "6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn",
  // biome-ignore lint/security/noSecrets: public LayerZero program address.
  priceFeed: "8ahPGPjEbpgGaZx2NV1iG5Shj7TDwvsjkEDcGWjt94TP",
  // biome-ignore lint/security/noSecrets: public LayerZero program address.
  dvnA: "HtEYV4xB4wvsj5fgTkcfuChYpvGYzgzwvNhgDZQNh7wW",
  // biome-ignore lint/security/noSecrets: public LayerZero program address.
  dvnB: "4Z436PCb83Ft9dMRtwZ2mK7ZQtqVhbFEC3BYna9qB7B9",
  // biome-ignore lint/security/noSecrets: public LayerZero program address.
  dvnC: "4fs6aL12L18K5giDy9Dgxgrb3aNRYiuRV2a7JPPj3e7F",
} as const;

const PLUME_MAINNET_BRIDGE_ACCOUNTS = {
  // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
  relayer: "0x7de01896d36bea9cf072ac64e41685418941d8be",
  // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
  lookupTable: "2Hd1BW1xK5wPZB8zKm9Diu9zvadZJSpK47QyP6CbedM6",
} as const;

export interface PlumeVaultDeployment {
  cluster: SolanaCluster;
  slug: string;
  name: string;
  shareMint: string;
  shareDecimals: number;
  plumeShareDecimals: number;
  oftStore: string;
  tokenEscrow: string;
  mintComposer: string;
  redemptionComposer: string;
  relayer: string;
  lookupTable: string;
  standardRedemptionBuildPath:
    | "/solana/nest/async-redeem/build-tx"
    | "/solana/nest/async-redeem/request/build-tx";
}

/** Mainnet vault identities verified against Plume's deployment and Solana accounts. */
export const PLUME_VAULTS: readonly PlumeVaultDeployment[] = [
  {
    cluster: "mainnet-beta",
    slug: "nest-opal-vault",
    name: "Plume BlackOpal LiquidStone II (nOPAL)",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    shareMint: "GArhnnDj3GYhmQeApKVXaRv4TQFwhPcs3SNF6FXsTeXq",
    shareDecimals: 6,
    plumeShareDecimals: 6,
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    oftStore: "FmeHf1FQJhXUWHVfLACCHJ8KvAJ7jpiDvukz8ZHP7XLq",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    tokenEscrow: "HsxiyEkJgDRCspdyu9guUHsAN5xCwQBG13XGcsaYJQq",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    mintComposer: "0x8b5719c762519af58723efffbe1e47ff80ceb823",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    redemptionComposer: "0x9053e541c4bf3f44a8dbb7e25625639b6d0b62c9",
    ...PLUME_MAINNET_BRIDGE_ACCOUNTS,
    standardRedemptionBuildPath: "/solana/nest/async-redeem/build-tx",
  },
  {
    cluster: "mainnet-beta",
    slug: "nest-bnd-vault",
    name: "Plume Total Bond ETF (nBND)",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    shareMint: "uZT6MVt5iwrjYWnY1Ezsu3ftbxKGPkSYi6DshqcJ5iE",
    shareDecimals: 6,
    plumeShareDecimals: 6,
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    oftStore: "DBamCKpo6uVLpCw3hYUEnd5gZp1iuH882nKAi6TXf1ji",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    tokenEscrow: "DFwVR7kbD2vCwRQAyxt1q45qcVbZCBkFFNMyGrSnZN4c",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    mintComposer: "0x095e5ca474290701bda96c0da7b5c7828825490c",
    // biome-ignore lint/security/noSecrets: public pinned Plume deployment address.
    redemptionComposer: "0xef4e33371bc39d62ff93fbc79cf146d540e882ac",
    ...PLUME_MAINNET_BRIDGE_ACCOUNTS,
    standardRedemptionBuildPath: "/solana/nest/async-redeem/request/build-tx",
  },
];

/** References are share mints, not slugs: this also keeps cluster mirrors disjoint. */
export function plumeVault(
  cluster: SolanaCluster,
  reference: string
): PlumeVaultDeployment | undefined {
  return PLUME_VAULTS.find((vault) => vault.cluster === cluster && vault.shareMint === reference);
}
