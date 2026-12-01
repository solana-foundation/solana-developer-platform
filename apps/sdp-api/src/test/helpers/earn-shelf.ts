import type * as EarnShelfModule from "@sdp/types/earn-shelf";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { SOLANA_CLUSTERS, type SolanaCluster } from "@sdp/types/well-known-tokens";

type ShelfModule = typeof EarnShelfModule;
type WritableShelf = { [Cluster in SolanaCluster]: { [Provider in EarnProviderId]?: string[] } };

/**
 * Every offered provider starts with this reference on every cluster, so a
 * provider the shipped shelf offers stays offered before a test seeds a row for
 * it. No stored strategy uses it.
 */
const PLACEHOLDER_REFERENCE = "test-earn-shelf-placeholder";

const testShelf: WritableShelf = { devnet: {}, "mainnet-beta": {} };
let offeredProviders: readonly EarnProviderId[] = [];

/**
 * The `@sdp/types/earn-shelf` module for a route test whose fixtures seed
 * random strategy references. The providers the shipped shelf offers stay
 * offered; a seeded row reaches the shelf only through `admitToTestEarnShelf`,
 * the test's stand-in for a reviewed shelf edit.
 *
 * ```ts
 * vi.mock("@sdp/types/earn-shelf", async (original) => {
 *   const { withTestEarnShelf } = await import("@/test/helpers/earn-shelf");
 *   return withTestEarnShelf(await original());
 * });
 * ```
 *
 * @param original - The real module, from the factory's `importOriginal`.
 * @returns The module answering from the writable test shelf.
 */
export function withTestEarnShelf(original: ShelfModule): ShelfModule {
  offeredProviders = original.EARN_SHELF_PROVIDERS;
  resetTestEarnShelf();
  return { ...original, ...original.earnShelfPredicates(testShelf) };
}

/**
 * Takes every seeded strategy back off the test shelf. Call it in the test
 * file's `beforeEach`, beside the database reset, so no test inherits another
 * test's admissions.
 */
export function resetTestEarnShelf(): void {
  for (const cluster of SOLANA_CLUSTERS) {
    for (const provider of offeredProviders) {
      testShelf[cluster][provider] = [PLACEHOLDER_REFERENCE];
    }
  }
}

/**
 * Puts a seeded strategy on the test shelf when its provider is offered, as a
 * reviewed shelf edit would. A row of a provider the shelf does not offer stays
 * off, exactly as in production.
 *
 * @param row - The stored strategy's cluster, provider and reference.
 */
export function admitToTestEarnShelf(row: {
  readonly host_cluster: SolanaCluster;
  readonly provider: string;
  readonly provider_reference: string;
}): void {
  const provider = offeredProviders.find((offered) => offered === row.provider);
  if (provider === undefined) return;
  const references = testShelf[row.host_cluster][provider] ?? [PLACEHOLDER_REFERENCE];
  references.push(row.provider_reference);
  testShelf[row.host_cluster][provider] = references;
}

/** A provider a test offers on top of the shipped shelf; reset it to `null` in `beforeEach`. */
export const extraShelfProvider: { value: EarnProviderId | null } = { value: null };

/**
 * The real `@sdp/types/earn-shelf` module, plus `extraShelfProvider.value`
 * offered at the provider level, for availability tests that need a provider
 * the shipped shelf leaves off.
 *
 * @param original - The real module, from the factory's `importOriginal`.
 * @returns The module with one more provider offered.
 */
export function withExtraShelfProvider(original: ShelfModule): ShelfModule {
  return {
    ...original,
    isEarnProviderOnShelf: (provider) =>
      provider === extraShelfProvider.value || original.isEarnProviderOnShelf(provider),
  };
}
