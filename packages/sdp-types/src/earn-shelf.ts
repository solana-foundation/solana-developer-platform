import { EARN_PROVIDERS, type EarnProviderId } from "./provider-access";
import { SOLANA_CLUSTERS, type SolanaCluster } from "./well-known-tokens";

/**
 * ── THE EARN SHELF ──────────────────────────────────────────────────────────
 * Every strategy SDP lists in discovery and accepts NEW deposits into, per
 * cluster and provider. This is the only list: discovery, deposit preparation,
 * the operation worker's admission and the dashboard all read it, and nothing
 * else decides what is shown or offered.
 *
 * - Surface a strategy: add its `providerReference` (as discovery returns it)
 *   under its cluster and provider, with a one-line reason.
 * - Hide one: delete its line. Existing positions keep reading and exiting.
 * - Offer a new provider: give it entries. A provider with no entries on any
 *   cluster is not offered at all (discovery, deposits, holding discovery).
 * - Takes effect on the next request after deploy: no sync, migration or cache.
 *
 * Rules:
 * - Keyed by CLUSTER, because addresses are cluster-specific: devnet and
 *   mainnet share no vault. Sandbox's mirrored mainnet rows use the mainnet
 *   list, so sandbox previews exactly what production offers.
 * - Keyed by REFERENCE, never by name. Kamino's registry is permissionless and
 *   a vault name is free text anyone can copy.
 * - The reference is the vault state account for Kamino and Veda, and the asset
 *   mint for Jupiter Lend (USDT) and Ondo (USDY).
 * - A strategy shows only if the catalogue sync also indexed it. That is set by
 *   each provider's deployment table (`VEDA_DEPLOYMENTS`, `JUPITER_LEND_USDT`,
 *   `ONDO_DEPLOYMENTS`), the deposit-token list and, for Kamino mainnet, the
 *   `KAMINO_MIN_TVL_USD` floor. Those decide what can be indexed, not what is
 *   offered. `earn-shelf.test.ts` (sdp-api) pins entries to the tables.
 * - Exits never read the shelf. The only other stops on new deposits are a
 *   stored strategy `status` (`paused`, `deprecated`) and the per-vault
 *   exposure caps (`apps/sdp-api/src/services/earn/vault-exposure-caps.ts`).
 * - `GET /v1/earn/discovery?includeCatalogueOnly=true` also lists indexed
 *   strategies of shelf providers that are not on the shelf, as
 *   `catalogue_only` (for holdings in a removed vault). It reads this list
 *   too; it never makes anything depositable.
 */
export type EarnShelf = {
  readonly [Cluster in SolanaCluster]: {
    readonly [Provider in EarnProviderId]?: readonly string[];
  };
};

export const EARN_SHELF: EarnShelf = {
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
      // Steakhouse High Yield USDC: Steakhouse, USDC, $3.6M.
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "BEEfo7xwgK2ZP13Pxo7qqTPzAteKJmXjVWtMWcXSvbn2",
      // Kamino Institutional Commodity Yield: Kamino, USDC, $32M (not its USDG twin).
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6",
      // Sentora PYUSD: Sentora, PYUSD, $110M. Off 2026-09-14, back 2026-09-24.
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK",
    ],
    veda: [
      // USDC PRIME (vault 4), supplied by Veda for SDP, November 2026.
      // biome-ignore lint/security/noSecrets: vault state address constant, not a secret
      "7PjRdSecsdyUaasPqsQSDyBz67FMJPZT82KCkpXCb1sy",
      // OUSD PRIME (vault 5), supplied by Veda for SDP, November 2026.
      // biome-ignore lint/security/noSecrets: vault state address constant, not a secret
      "5qXvYYBRWwW9JYgFAfu3TpWLRaeJ31sEWNWW2cSvU8ZV",
    ],
    jupiter_lend: [
      // The USDT market, the only market the Jupiter Lend client admits.
      // biome-ignore lint/security/noSecrets: token mint constant, not a secret
      "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    ],
    ondo: [
      // USDY, bought and sold through a Jupiter-routed swap.
      // biome-ignore lint/security/noSecrets: token mint constant, not a secret
      "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6",
    ],
  },
  devnet: {
    // Devnet lists only vaults that mirror a production pick and work on
    // devnet (2026-11-10: list only what works there; trimmed to one Kamino
    // vault 2026-12-01). Kamino's devnet program carries other house-named
    // vaults (Allez, Gauntlet Frontier, RockawayX RWA, Kamino Vault USDC), but
    // none is on the production shelf. The devnet PyUSDC vault
    // (`EHW185wryv6BrQX2bmEyMTRN9GjxcqszU6DjeJuFhf11`) is off since 2026-09-14.
    kamino: [
      // Steakhouse USDC: mirrors the production Steakhouse USDC pick; run end
      // to end through Treasury on devnet (2026-10-26).
      // biome-ignore lint/security/noSecrets: vault address constant, not a secret
      "7319GuA3DwpJV1SHKKbyLp9MZwiopfc9rUKqZqWJua7J",
    ],
    veda: [
      // Veda's devnet Test Vault (USDC).
      // biome-ignore lint/security/noSecrets: vault state address constant, not a secret
      "3wbKP5UGLT7gAZBAsLjvPC1NbfnWKtT3Dq7cniMWkzfU",
    ],
  },
};

/** The fields the shelf reads from a strategy, in the read model's spelling. */
export interface EarnShelfStrategy {
  readonly hostCluster: string;
  readonly provider: string;
  readonly providerReference: string;
}

/** One strategy on one cluster's shelf. */
export interface EarnShelfEntry {
  readonly provider: EarnProviderId;
  readonly providerReference: string;
}

/**
 * The shelf's questions, answered from `shelf`. Built from data so a test can
 * swap the whole shelf: mock this module with `earnShelfPredicates(testShelf)`
 * spread over the original (see `apps/sdp-api/src/test/helpers/earn-shelf.ts`).
 * Every lookup guards the open strings it is given, so an unknown cluster or
 * provider reads as "not on the shelf".
 */
export function earnShelfPredicates(shelf: EarnShelf) {
  const listed = (cluster: string, provider: string): readonly string[] => {
    if (!Object.hasOwn(shelf, cluster)) return [];
    // SAFETY: `Object.hasOwn` just proved `cluster` is a key of the shelf.
    const byProvider = shelf[cluster as SolanaCluster];
    if (!Object.hasOwn(byProvider, provider)) return [];
    // SAFETY: as above, for the provider key.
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
      return (providers as readonly string[]).includes(provider);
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
