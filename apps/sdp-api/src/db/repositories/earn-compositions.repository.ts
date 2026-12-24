import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_COMPOSITION_REFRESH_MINUTES,
  type EarnCachedVaultComposition,
  earnCachedVaultCompositionSchema,
} from "@sdp/types/earn-composition";
import type { EarnProviderId } from "@sdp/types/provider-access";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import type { DatabaseClient } from "@/db/client";
import type { EarnStrategyRow } from "./earn.repository";
import { clusterSql, readStoredCluster } from "./stored-cluster";

const claimSchema = z.object({
  provider_reference: z.string(),
  host_cluster: z.string().transform((value, ctx): SolanaCluster => {
    const cluster = readStoredCluster(value);
    if (cluster === null) {
      ctx.addIssue({ code: "custom", message: "host_cluster is required" });
      return z.NEVER;
    }
    return cluster;
  }),
  last_attempt_slot: z.coerce.number().int(),
});
export type CompositionClaim = z.infer<typeof claimSchema>;

/** Public market data is shared; catalogue access remains environment scoped. */
export function createEarnCompositionsRepository(db: DatabaseClient) {
  return {
    async claim(
      provider: EarnProviderId,
      environments: readonly SdpEnvironment[],
      clusters: readonly SolanaCluster[]
    ): Promise<CompositionClaim[]> {
      // The upsert reserves each five-minute slot atomically across worker replicas
      // and mirrored catalogues. Failed reads retain their previous snapshot.
      // Claims rotate oldest-attempt-first (never-attempted vaults first), so a
      // catalogue larger than the per-run limit still drains across slots
      // instead of starving the same tail of addresses.
      const rows = await db.queryMany<Record<string, unknown>>(
        `
        INSERT INTO earn_vault_compositions AS cache
          (provider, provider_reference, host_cluster, last_attempt_slot)
        SELECT provider, provider_reference, host_cluster, slot FROM (
          -- A mainnet vault and its sandbox preview count once toward the limit.
          SELECT DISTINCT strategy.provider, strategy.provider_reference, strategy.host_cluster,
            floor(extract(epoch from now()) / ?)::bigint AS slot,
            existing.last_attempt_slot
          FROM earn_strategies strategy
          LEFT JOIN earn_vault_compositions existing
            ON existing.provider = strategy.provider
            AND existing.provider_reference = strategy.provider_reference
            AND existing.host_cluster = strategy.host_cluster
          WHERE strategy.provider = ? AND strategy.environment = ANY(?::text[])
            AND ${clusterSql("strategy.host_cluster")} = ANY(?::text[]) AND strategy.status <> 'deprecated'
            AND (existing.last_attempt_slot IS NULL OR
              existing.last_attempt_slot < floor(extract(epoch from now()) / ?)::bigint)
          ORDER BY existing.last_attempt_slot ASC NULLS FIRST,
            strategy.provider_reference, strategy.host_cluster
          LIMIT 100
        ) candidates
        -- Replicas lock the selected batch in primary-key order regardless of age.
        ORDER BY provider, provider_reference, host_cluster
        ON CONFLICT (provider, provider_reference, host_cluster) DO UPDATE
          SET last_attempt_slot = EXCLUDED.last_attempt_slot
          WHERE cache.last_attempt_slot < EXCLUDED.last_attempt_slot
        RETURNING provider_reference, host_cluster, last_attempt_slot`,
        [
          EARN_COMPOSITION_REFRESH_MINUTES * 60,
          provider,
          [...environments],
          [...clusters],
          EARN_COMPOSITION_REFRESH_MINUTES * 60,
        ]
      );
      return rows.map((row) => claimSchema.parse(row));
    },

    async save(
      provider: EarnProviderId,
      claim: CompositionClaim,
      snapshot: EarnCachedVaultComposition
    ): Promise<void> {
      const parsed = earnCachedVaultCompositionSchema.parse(snapshot);
      await db
        .prepare(`UPDATE earn_vault_compositions SET snapshot = ?::jsonb
        WHERE provider = ? AND provider_reference = ? AND ${clusterSql("host_cluster")} = ?
          AND last_attempt_slot = ?
          AND (snapshot IS NULL OR (snapshot->>'asOf')::timestamptz <= ?::timestamptz)`)
        .bind(
          JSON.stringify(parsed),
          provider,
          claim.provider_reference,
          claim.host_cluster,
          claim.last_attempt_slot,
          parsed.asOf
        )
        .run();
    },

    async read(
      strategies: readonly Pick<
        EarnStrategyRow,
        "id" | "provider" | "provider_reference" | "host_cluster"
      >[]
    ): Promise<Map<string, EarnCachedVaultComposition>> {
      if (strategies.length === 0) return new Map();
      const rows = await db.queryMany<{ id: string; snapshot: unknown }>(
        `
        SELECT requested.id, cache.snapshot
        FROM jsonb_to_recordset(?::jsonb) AS requested(id text, provider text, provider_reference text, host_cluster text)
        JOIN earn_vault_compositions cache
          ON cache.provider = requested.provider
          AND cache.provider_reference = requested.provider_reference
          AND ${clusterSql("cache.host_cluster")} = requested.host_cluster
        WHERE cache.snapshot IS NOT NULL`,
        [
          JSON.stringify(
            strategies.map(({ id, provider, provider_reference, host_cluster }) => ({
              id,
              provider,
              provider_reference,
              host_cluster,
            }))
          ),
        ]
      );
      return new Map(
        rows.map((row) => [row.id, earnCachedVaultCompositionSchema.parse(row.snapshot)])
      );
    },
  };
}

export type EarnCompositionsRepository = ReturnType<typeof createEarnCompositionsRepository>;
