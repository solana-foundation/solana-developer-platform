import type { EarnProviderId } from "@sdp/types/provider-access";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";

// Split from `vault-exposure.ts` so tests can mock the caps without touching
// the enforcement, which stays the only consumer.

/**
 * SDP-wide exposure ceiling for one vault (ADR 0004, layer 1; PRO-1934).
 *
 * The cap applies to net deposits across organizations in one environment.
 * See earn_vault_deposit_exposure for how the ledger counts payouts.
 *
 * The share check compares deposit-token units with the last stored USD TVL
 * (`risk_metadata.tvlUsd`). This assumes a dollar peg. Other assets would
 * need price conversion. Only fresh figures count toward the TVL share, and
 * providers exempt from the mainnet TVL floor skip it (`isEarnTvlFloorExempt`).
 */
export interface VaultExposureCap {
  /** Maximum share of the vault's TVL for net deposits, in basis points. */
  maxShareOfTvlBps: number;
  /** Absolute ceiling in the vault's deposit-token units, decimal string. */
  maxAbsolute: string;
}

/**
 * The platform default: 10% of the vault's TVL, ceiling 5M token units. Both
 * are ADR 0004's placeholders until two weeks of shadow data
 * (`sdp_api_earn_volume_cap_evaluated`) set real ones.
 */
export const DEFAULT_VAULT_EXPOSURE_CAP: VaultExposureCap = {
  maxShareOfTvlBps: 1000,
  maxAbsolute: "5000000",
};

/**
 * Per-vault overrides of `DEFAULT_VAULT_EXPOSURE_CAP`, keyed by cluster, then
 * provider, then vault address: the Earn shelf's shape (`@sdp/types/earn-shelf`),
 * because a vault is its address and addresses are cluster-specific.
 *
 * Three states, and the difference is the point of the shape:
 * - ABSENT entry: the platform default applies. Nothing needs adding here for
 *   a vault to be capped.
 * - An explicit cap: replaces the default for that vault only.
 * - An explicit `null`: UNCAPPED. This is deliberately loud rather than
 *   expressed by omission, so a reviewer reading the diff sees "this vault
 *   has no ceiling" as a line someone wrote. Treat any `null` here as a
 *   deliberate exception that needs a comment naming who decided it and why;
 *   there is no legitimate reason for one on a mainnet vault in V1.
 *
 * Enforcement lives in `services/earn/vault-exposure.ts`, inside the single
 * money-in admission predicate; withdrawals never consult this (ADR 0002).
 */
export const VAULT_EXPOSURE_CAPS: {
  readonly [Cluster in SolanaCluster]?: {
    readonly [Provider in EarnProviderId]?: Readonly<Record<string, VaultExposureCap | null>>;
  };
} = {
  "mainnet-beta": {},
  devnet: {},
};
