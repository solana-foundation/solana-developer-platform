import { z } from "zod";
import type { EarnStrategyRiskMetadata } from "./earn";
import { HASTRA_DEPLOYMENTS } from "./hastra-programs";
import { EARN_PROVIDERS, type EarnProviderId } from "./provider-access";
import { VEDA_DEPLOYMENTS, VEDA_MAINNET_VAULTS } from "./veda-programs";
import { SOLANA_CLUSTERS, type SolanaCluster, WELL_KNOWN_TOKENS } from "./well-known-tokens";

/** Mainnet new deposits require at least this much provider-reported USD TVL. */
export const EARN_MIN_DEPOSIT_TVL_USD = 10_000_000;

// The metadata bag is open JSON. Never coerce strings, null or other values
// into a deposit decision. The upper bound also keeps SQL and JS in agreement
// for JSON numbers outside JavaScript's finite range.
const depositTvlSchema = z.number().min(EARN_MIN_DEPOSIT_TVL_USD).max(Number.MAX_SAFE_INTEGER);

/**
 * Providers whose mainnet strategies skip the $10M floor. Everything else still applies: the
 * strategy must be on the shelf and report a fresh, valid, non-negative USD figure.
 * - `plume`: launches below $10M (2026-12-21); its Nest vaults are reviewed by reference.
 */
export const EARN_TVL_FLOOR_EXEMPT_PROVIDERS: readonly EarnProviderId[] = ["plume"];

/**
 * Providers whose mainnet strategies skip the TVL check entirely: no figure, freshness or floor.
 * The strategy must still be on the shelf, and every other deposit check still applies.
 * - `veda`: its PRIME vaults launch small (2026-12-21). It moves to the floor exemption once
 *   the partner API's TVL has refreshed both mainnet rows.
 */
export const EARN_TVL_FIGURE_EXEMPT_PROVIDERS: readonly EarnProviderId[] = ["veda"];

/**
 * Whether this provider is exempt from the $10M floor, by either list. Its vaults launch small, so
 * the exposure cap applies only its absolute ceiling, never its share of TVL.
 */
export function isEarnTvlFloorExempt(provider: string): boolean {
  return (
    EARN_TVL_FLOOR_EXEMPT_PROVIDERS.some((exempt) => exempt === provider) ||
    isEarnTvlFigureExempt(provider)
  );
}

/** Whether a mainnet strategy of this provider skips the TVL figure, freshness and floor. */
export function isEarnTvlFigureExempt(provider: string): boolean {
  return EARN_TVL_FIGURE_EXEMPT_PROVIDERS.some((exempt) => exempt === provider);
}

const exemptDepositTvlSchema = z.number().min(0).max(Number.MAX_SAFE_INTEGER);

// A figure the floor can compare against, before the floor is applied: a
// finite number the stored schema could hold. Values outside this range are
// metadata errors rather than balances, so classification reads them as no
// figure at all — the same upper bound the SQL listing filter and deposit
// admission agree on.
const comparableTvlUsdSchema = z.number().finite().max(Number.MAX_SAFE_INTEGER);

/** Whether a stored `tvlUsd` is a figure the floor can compare against. */
export function isComparableEarnTvlUsd(tvlUsd: unknown): boolean {
  return comparableTvlUsdSchema.safeParse(tvlUsd).success;
}

/**
 * Uses the latest successful catalogue/metrics snapshot, without provider I/O.
 * Checks the figure only: the API also refuses one older than its refresh
 * bound (`stale_tvl`, `earnShelfAdmission` in sdp-api).
 * Devnet test vaults are exempt; a mainnet preview still uses the mainnet rule.
 * Missing or invalid USD TVL never establishes eligibility. Exits never call it.
 */
export function hasEarnDepositTvl(strategy: {
  hostCluster: SolanaCluster;
  provider: string;
  riskMetadata: EarnStrategyRiskMetadata;
}): boolean {
  if (strategy.hostCluster === "devnet" || isEarnTvlFigureExempt(strategy.provider)) return true;
  const schema = EARN_TVL_FLOOR_EXEMPT_PROVIDERS.some((provider) => provider === strategy.provider)
    ? exemptDepositTvlSchema
    : depositTvlSchema;
  return schema.safeParse(strategy.riskMetadata.tvlUsd).success;
}

/**
 * ── THE EARN SHELF ──────────────────────────────────────────────────────────
 * Every strategy SDP lists in discovery and accepts NEW deposits into, per
 * cluster and provider. No other list decides what is shown or offered:
 * discovery and deposit admission (prepare, submit and the operation worker)
 * read it, and the dashboard follows discovery's answer. Deposits can still
 * stop for other reasons, including the mainnet USD TVL floor documented here.
 *
 * - Surface a strategy: add its `providerReference` (as discovery returns it)
 *   under its cluster and provider, with a one-line reason.
 * - Hide one: delete its line. Existing positions keep reading and exiting.
 * - Offer a new provider: give it entries. A provider with no entries on any
 *   cluster is not offered at all (discovery, deposits, holding discovery,
 *   `GET /v1/integrations` and its public document).
 * - Takes effect on the next request after deploy: no sync, migration or cache.
 *
 * Rules:
 * - Keyed by CLUSTER, because addresses are cluster-specific: devnet and
 *   mainnet share no vault. Sandbox's mirrored mainnet rows use the mainnet
 *   list, so sandbox previews exactly what production offers.
 * - Keyed by REFERENCE, never by name. Kamino's registry is permissionless and
 *   a vault name is free text anyone can copy.
 * - The reference is the vault state account for Kamino and Veda, and the asset
 *   mint for Jupiter Lend (USDT/USDC), Ondo (USDY) and Hastra (PRIME).
 * - A strategy shows only if the catalogue sync also indexed it. That is set by
 *   each provider's deployment table (`VEDA_DEPLOYMENTS`, `JUPITER_LEND_MARKETS`,
 *   `ONDO_DEPLOYMENTS`), the deposit-token list and, for Kamino mainnet, the
 *   `KAMINO_MIN_TVL_USD` floor. Those decide what can be indexed, not what is
 *   offered. `earn-shelf.test.ts` (sdp-api) pins entries to the tables.
 * - Mainnet discovery and new deposits additionally require a reported USD
 *   TVL of at least $10M (`hasEarnDepositTvl`). The providers in
 *   `EARN_TVL_FLOOR_EXEMPT_PROVIDERS` are exempt from the amount, not the figure;
 *   devnet and the providers in `EARN_TVL_FIGURE_EXEMPT_PROVIDERS` skip the whole
 *   TVL check.
 * - A vault can read as catalogue-only without leaving this list: a mainnet
 *   TVL figure that is missing, invalid or below the floor refuses new
 *   deposits while the row stays indexed. Before editing the list, check why
 *   a deposit into a strategy refuses — the 400's `details.catalogueReason`
 *   spells out `off_shelf`, `missing_tvl`, `stale_tvl` or `low_tvl` (`earnShelfAdmission`
 *   in `apps/sdp-api/src/routes/earn/strategy-catalogue.ts`). Listing a vault
 *   here is not enough to make it depositable when its figure is not.
 * - Exits never read the shelf or TVL floor. Other stops on new deposits are a
 *   stored strategy `status` (`paused`, `deprecated`) and the per-vault
 *   exposure caps (`apps/sdp-api/src/services/earn/vault-exposure-caps.ts`).
 * - `GET /v1/earn/discovery?includeCatalogueOnly=true` also lists indexed
 *   strategies of shelf providers that are not on the shelf, as
 *   `catalogue_only` (for holdings in a removed vault). It reads this list
 *   too; it never makes anything depositable.
 * - Only listed strategies alert on an APY or TVL anomaly
 *   (`apps/sdp-api/src/services/earn/catalogue-anomaly.ts`). Taking one off
 *   the list silences its alert, even while customers still hold it.
 */
export type EarnShelf = {
  readonly [Cluster in SolanaCluster]: {
    readonly [Provider in EarnProviderId]?: readonly string[];
  };
};

const mainnetHastra = HASTRA_DEPLOYMENTS["mainnet-beta"];
if (!mainnetHastra) throw new Error("Hastra PRIME is on the shelf but has no mainnet deployment");

const EARN_SHELF = {
  "mainnet-beta": {
    // The V1 Kamino shelf (BD, 2026-08-25, PRO-1727): short on purpose, each
    // a recognizable curator. AUM is the 2026-08-31 census in
    // `docs/earn/kamino-catalogue-inventory.md`, order of magnitude only.
    // Near-name traps: the commodity vault has a same-named USDG twin
    // (`DM5ECR3UY28yFhnqvGu7RTducR9k9oVgYXJ7foB3PydK`, about $1 AUM), and
    // "Ethena Prime" (USDG) is not Ethena PYUSD Prime. Ethena PYUSD Prime
    // (`4TwKA9JXEGeLEpAPLoarhSQoQwoiu12dkDCjSuVvHQUf`) is off the shelf since
    // 2026-09-14; Sentora PYUSD is the PYUSD pick.
    kamino: [
      // Steakhouse High Yield USDG: Steakhouse, USDG, $45M.
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5",
      // Steakhouse USDC: Steakhouse, USDC, $19M. The conservative USDC pick.
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E",
      // Kamino Institutional Commodity Yield: Kamino, USDC, $32M (not its USDG twin).
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6",
      // RockawayX RWA USDC: diversified RWA lending curated by RockawayX.
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP",
      // Sentora PYUSD: Sentora, PYUSD, $110M. Off 2026-09-14, back 2026-09-24.
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK",
    ],
    // Every vault Veda supplied for SDP: the USDC PRIME and OUSD PRIME
    // replacements (2026-12-15, PRO-1960). To hide one, list the others'
    // `vaultStateAddress` instead.
    veda: VEDA_MAINNET_VAULTS.map((vault) => vault.vaultStateAddress),
    jupiter_lend: [
      // USDT: the original admitted Jupiter Lend market.
      WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address,
      // USDC: the admitted mainnet market with direct deposits and withdrawals.
      WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address,
    ],
    // Hastra PRIME (Figure Democratized Prime): on 2026-12-18 after STRIDE
    // (2026-12-08), the jurisdiction rule and a Mainnet-fork run of deposit,
    // par request, operator completion and cancel (`verify:earn-hastra:surfpool`).
    // Par redemption is its only exit while the Jupiter DEX exit stays off.
    hastra: [mainnetHastra.primeMint],
    // Ondo USDY (`WELL_KNOWN_TOKENS.USDY`) is off the shelf since 2026-11-27,
    // while new USDY exposure is paused; existing positions still exit.
  },
  devnet: {
    // Devnet lists only vaults that mirror a production pick and work on
    // devnet (2026-11-10: list only what works there; trimmed to one Kamino
    // vault 2026-12-01). Kamino's devnet program carries other house-named
    // vaults (Allez, Gauntlet Frontier, RockawayX RWA, Kamino Vault USDC)
    // whose devnet deployments are off the shelf. The devnet PyUSDC vault
    // (`EHW185wryv6BrQX2bmEyMTRN9GjxcqszU6DjeJuFhf11`) is off since 2026-09-14.
    kamino: [
      // Steakhouse USDC: mirrors the production Steakhouse USDC pick; run end
      // to end through Treasury on devnet (2026-10-26).
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "7319GuA3DwpJV1SHKKbyLp9MZwiopfc9rUKqZqWJua7J",
    ],
    // Veda's devnet Test Vault (USDC).
    veda: VEDA_DEPLOYMENTS.devnet?.vaultStateAddresses ?? [],
  },
} as const satisfies EarnShelf;

export interface EarnShelfStrategy {
  readonly hostCluster: SolanaCluster;
  readonly provider: string;
  readonly providerReference: string;
}

export interface EarnShelfEntry {
  readonly provider: EarnProviderId;
  readonly providerReference: string;
}

/**
 * The shelf's questions, answered from `shelf`. Code reads the shelf only
 * through these, never `EARN_SHELF` directly, so a test can swap the whole
 * shelf by spreading `earnShelfPredicates(testShelf)` over the original module
 * (see `apps/sdp-api/src/test/helpers/earn-shelf.ts`).
 * The provider is an open string, so an unknown one (a prototype key included)
 * reads as "not on the shelf".
 */
export function earnShelfPredicates(shelf: EarnShelf) {
  const listed = (cluster: SolanaCluster, provider: string): readonly string[] => {
    const byProvider = shelf[cluster];
    if (!Object.hasOwn(byProvider, provider)) return [];
    // SAFETY: `Object.hasOwn` just proved `provider` is a key of this cluster's shelf.
    return byProvider[provider as EarnProviderId] ?? [];
  };
  const providers: readonly EarnProviderId[] = EARN_PROVIDERS.filter((provider) =>
    SOLANA_CLUSTERS.some((cluster) => listed(cluster, provider).length > 0)
  );

  return {
    /** Providers with at least one strategy on any cluster, in `EARN_PROVIDERS` order. */
    EARN_SHELF_PROVIDERS: providers,
    /** Whether new deposits may open into this strategy, on its own cluster. */
    isOnEarnShelf(strategy: EarnShelfStrategy): boolean {
      return listed(strategy.hostCluster, strategy.provider).includes(strategy.providerReference);
    },
    /**
     * Whether SDP offers the provider at all. Provider-level reads use this
     * (holding discovery, project provider availability), so a holding in a
     * removed vault of an offered provider stays discoverable.
     */
    isEarnProviderOnShelf(provider: string): boolean {
      return providers.some((listedProvider) => listedProvider === provider);
    },
    /** Every strategy on one cluster's shelf; discovery's list filter. */
    earnShelfEntries(cluster: SolanaCluster): readonly EarnShelfEntry[] {
      return EARN_PROVIDERS.flatMap((provider) =>
        listed(cluster, provider).map((providerReference) => ({ provider, providerReference }))
      );
    },
  };
}

export const { EARN_SHELF_PROVIDERS, isOnEarnShelf, isEarnProviderOnShelf, earnShelfEntries } =
  earnShelfPredicates(EARN_SHELF);
