import type { EarnStrategy } from "@sdp/types/earn";
import type {
  EarnCorePosition,
  EarnCustomersResponse,
  EarnDiscoveryResponse,
  EarnPositionsResponse,
} from "@sdp/types/earn-core";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { VEDA_DEVNET_TEST_VAULT_ADDRESS } from "@sdp/types/veda-programs";
import { VEDA_DEVNET_USDC_SHARE_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { earnJurisdictionRulesFor } from "@/routes/earn/handlers/jurisdictions";

/** Stable identities shared by the core contract examples. */
export const EARN_EXAMPLE_IDS = {
  strategy: "earn_strategy_3b6a81ce-00b0-4c5a-9761-cb359932e97e",
  position: "earn_position_3b6a81ce-00b0-4c5a-9761-cb359932e97e",
};
const IDS = EARN_EXAMPLE_IDS;
export const EARN_OWNER_ADDRESS_EXAMPLE = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

/**
 * The example position's vault: Steakhouse USDC on devnet, the sandbox shelf's
 * Kamino pick. `shareMint` is that vault's receipt token, read on chain. A vault
 * receipt is not a well-known token, so it stays out of `WELL_KNOWN_TOKENS`,
 * whose entries become payment and DvP token options.
 */
export const EARN_EXAMPLE_VAULT = {
  providerReference: "7319GuA3DwpJV1SHKKbyLp9MZwiopfc9rUKqZqWJua7J",
  label: "Steakhouse USDC",
  shareMint: "F74v5TQDeAQB2rmS1dm6YTzPvaJ9pemd8aYVXaF9pcJs",
} as const;

/** Devnet USDC, the deposit token of the example strategy and positions. */
export const EARN_DEVNET_USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;

export const EARN_STRATEGY_EXAMPLE = {
  ...earnStrategyParticipation("kamino"),
  id: IDS.strategy,
  provider: "kamino",
  providerReference: EARN_EXAMPLE_VAULT.providerReference,
  name: EARN_EXAMPLE_VAULT.label,
  sourceKind: "defi",
  underlyingSource: "klend",
  depositMints: [EARN_DEVNET_USDC_MINT],
  shareMint: EARN_EXAMPLE_VAULT.shareMint,
  apyType: "variable",
  liquidityTerm: "instant",
  riskMetadata: {},
  status: "active",
  // Kamino cannot enforce a deposit share floor on devnet
  // (`KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT`), so the policy publishes none.
  depositSlippage: null,
  withdrawalSlippage: null,
  hostCluster: "devnet",
  fundable: true,
  feeSponsored: false,
  createdAt: "2026-11-04T00:17:15.491Z",
  updatedAt: "2026-11-06T17:52:10.042Z",
} satisfies EarnStrategy;

/**
 * The open position the example deposit created: 100 USDC bought 98.41 shares,
 * since worth 100.37 USDC, so 0.37 USDC earned. One state that can really
 * occur, unlike an example assembled field by field.
 */
export const EARN_POSITION_EXAMPLE = {
  id: IDS.position,
  provider: "kamino",
  providerReference: EARN_EXAMPLE_VAULT.providerReference,
  label: EARN_EXAMPLE_VAULT.label,
  tokenMint: EARN_DEVNET_USDC_MINT,
  shareMint: EARN_EXAMPLE_VAULT.shareMint,
  createdAt: "2026-11-20T15:00:41.000Z",
  closedAt: null,
  feeSponsored: false,
  shares: "98.41",
  withdrawableShares: "98.41",
  tokenValue: "100.37",
  source: { ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE },
  strategyId: IDS.strategy,
  costBasisKnown: true,
  costBasis: "100",
  earned: "0.37",
  periodStartedAt: "2026-11-20T15:00:41.000Z",
  attribution: {
    sdpShares: "98.41",
    externalShares: "0",
    sdpIntermediateAmount: "0",
    externalIntermediateAmount: "0",
    sdpTokenValue: "100.37",
    externalTokenValue: "0",
    lifetimeEarned: "0.37",
  },
} satisfies EarnCorePosition;

/** A tracked Veda position with all shares in the expired request's escrow. */
export const EARN_QUEUED_POSITION_EXAMPLE = {
  id: "earn_position_2a7b51b1-7880-44bf-bb66-bee5fcd8862c",
  provider: "veda",
  providerReference: VEDA_DEVNET_TEST_VAULT_ADDRESS,
  label: "Veda Test Vault",
  tokenMint: EARN_DEVNET_USDC_MINT,
  shareMint: VEDA_DEVNET_USDC_SHARE_MINT,
  createdAt: "2026-11-20T16:00:41.000Z",
  closedAt: null,
  feeSponsored: false,
  shares: "0",
  withdrawableShares: "0",
  tokenValue: "0",
  source: EARN_POSITION_EXAMPLE.source,
  costBasisKnown: true,
  costBasis: null,
  earned: null,
} satisfies EarnCorePosition;

/** The Kamino position read with the deposit's movement ID as `afterMovementIds`. */
export const EARN_POSITION_DETAIL_EXAMPLE = {
  ...EARN_POSITION_EXAMPLE,
  balanceReadContext: {
    afterMovementIds: ["earn_movement_9a1c3e5b-7d2f-4b8a-a6e0-1c3d5f7b9e21"],
    minimumSlot: 381245113,
    minimumSlotMovementId: "earn_movement_9a1c3e5b-7d2f-4b8a-a6e0-1c3d5f7b9e21",
  },
} satisfies EarnCorePosition;

/** One wallet's tracked positions, including the position with shares in escrow. */
export const EARN_POSITIONS_EXAMPLE = {
  positions: [EARN_QUEUED_POSITION_EXAMPLE, EARN_POSITION_EXAMPLE],
  hasMore: false,
  nextCursor: null,
  coverage: "sdp_tracked_positions",
} satisfies EarnPositionsResponse;

/** A one-strategy discovery page, with the rate and capabilities discovery adds. */
export const EARN_DISCOVERY_EXAMPLE = {
  strategies: [
    {
      ...EARN_STRATEGY_EXAMPLE,
      jurisdictionRules: earnJurisdictionRulesFor(
        "kamino",
        EARN_STRATEGY_EXAMPLE.providerReference
      ),
      rate: {
        value: null,
        measure: "apy",
        basis: "provider_reported",
        observedAt: null,
        source: {
          provider: EARN_STRATEGY_EXAMPLE.provider,
          providerReference: EARN_STRATEGY_EXAMPLE.providerReference,
        },
      },
      // Kamino applies no issuer eligibility gate of its own; a gated provider
      // (WisdomTree) would also carry `depositEligibilityOnboarding` here.
      capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
} satisfies EarnDiscoveryResponse;

export const EARN_CUSTOMERS_EXAMPLE = {
  customers: [
    {
      ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE,
      reference: "customer_4821",
      status: "active",
      strategies: [
        {
          provider: "kamino",
          providerReference: EARN_EXAMPLE_VAULT.providerReference,
          label: EARN_EXAMPLE_VAULT.label,
        },
      ],
      positions: [
        {
          id: IDS.position,
          ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE,
          provider: "kamino",
          providerReference: EARN_EXAMPLE_VAULT.providerReference,
          label: EARN_EXAMPLE_VAULT.label,
          tokenMint: EARN_DEVNET_USDC_MINT,
          shareMint: EARN_EXAMPLE_VAULT.shareMint,
          createdAt: EARN_POSITION_EXAMPLE.createdAt,
          closedAt: null,
          shares: "98.41",
          withdrawableShares: "98.41",
          tokenValue: "100.37",
        },
      ],
      history: [
        {
          id: IDS.position,
          tracked: true,
          ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE,
          provider: "kamino",
          providerReference: EARN_EXAMPLE_VAULT.providerReference,
          label: EARN_EXAMPLE_VAULT.label,
          tokenMint: EARN_DEVNET_USDC_MINT,
          deposits: "100",
          withdrawals: "0",
          earned: "0.37",
          pending: false,
          firstActivity: "2026-11-20T14:59:12.000Z",
          lastActivity: EARN_POSITION_EXAMPLE.createdAt,
        },
      ],
    },
  ],
  total: 1,
  nextCursor: null,
} satisfies EarnCustomersResponse;
