import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_STRATEGY_FIGURE_STATUSES,
  type EarnApyType,
  type EarnLiquidityTerm,
  type EarnStrategyFigureStatus,
  type EarnStrategyRiskMetadata,
  type EarnStrategySourceKind,
  type EarnStrategyStatus,
} from "@sdp/types/earn";
import {
  EARN_MIN_DEPOSIT_TVL_USD,
  EARN_TVL_FIGURE_EXEMPT_PROVIDERS,
  EARN_TVL_FLOOR_EXEMPT_PROVIDERS,
} from "@sdp/types/earn-shelf";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import type { DatabaseClient as AppDb, DatabaseExecutor } from "@/db/client";
import { isCoveredByMetricsRefresh } from "@/services/earn/strategy-figure-freshness";
import type {
  DeprecateUnlistedEarnStrategiesInput,
  EarnRepository,
  EarnStrategyRow,
  ListEarnStrategiesInput,
  ListEarnStrategiesResult,
  UpdateEarnStrategyMetricsInput,
  UpsertEarnStrategyInput,
} from "./earn.repository";
import { EARN_STRATEGY_FIGURE_KEYS, generateEarnStrategyId } from "./earn.repository";
import { earnTitleColumnsSql, earnTitleListReadSql } from "./earn-title-overrides";
import { clusterSql, readStoredCluster, storedCluster } from "./stored-cluster";

/**
 * `host_cluster` is NULLABLE in the schema on purpose (migration 0057 is the
 * expand half of an expand/contract rollout), so the read has to answer for a
 * row an older writer left unset. It answers with the environment's own
 * cluster — the same rule the migration's backfill applies, and true of every
 * writer that predates the column: a provider's catalogue gate only ever
 * admits a source hosted on the environment's own chain.
 *
 * Failing closed here instead would be worse than useless: a NULL row would
 * come back un-fundable, so a mid-deploy or rolled-back write would quietly
 * drop live strategies out of the wizard. Reading the fact that IS known keeps
 * such a row correct until the next sync states it explicitly.
 */
function mapStrategyRow(row: Record<string, unknown>): EarnStrategyRow {
  const environment = row.environment as SdpEnvironment;
  return {
    id: row.id as string,
    provider: row.provider as string,
    provider_reference: row.provider_reference as string,
    name: row.name as string,
    // SAFETY: Every query feeding this mapper selects the display column, so
    // the field is required — no fallback that could copy the raw name into a
    // display read or a display title into a write.
    display_name: row.display_name as string,
    source_kind: row.source_kind as EarnStrategySourceKind,
    underlying_source: row.underlying_source as string | null,
    deposit_mints: row.deposit_mints as string[],
    share_mint: row.share_mint as string | null,
    apy_type: row.apy_type as EarnApyType,
    current_apy: row.current_apy as string | null,
    rate_observed_at: (row.rate_observed_at as string | null | undefined) ?? null,
    metrics_observed_at: instantOrNull(row.metrics_observed_at),
    catalogue_observed_at: instantOrNull(row.catalogue_observed_at),
    figures_status: figureStatusOf(row.figures_status),
    liquidity_term: row.liquidity_term as EarnLiquidityTerm,
    redemption_delay_days: row.redemption_delay_days as number | null,
    risk_metadata: row.risk_metadata as EarnStrategyRiskMetadata,
    status: row.status as EarnStrategyStatus,
    catalogue_delisted_at: row.catalogue_delisted_at as string | null,
    host_cluster: readStoredCluster(row.host_cluster) ?? CLUSTER_BY_SDP_ENVIRONMENT[environment],
    environment,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/** A `timestamptz` column as ISO 8601 UTC text; the driver returns a Date. */
function instantOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * The observation stamp a write carries: when its provider read STARTED. It is
 * compared against stored stamps, so a value that does not parse as an instant
 * is a caller bug, refused before it reaches SQL.
 */
function observationStamp(observedAt: string): string {
  const ms = Date.parse(observedAt);
  if (!Number.isFinite(ms)) {
    throw new Error(`earn strategy write: observedAt is not an instant (${observedAt})`);
  }
  return new Date(ms).toISOString();
}

function figureStatusOf(value: unknown): EarnStrategyFigureStatus {
  const status = EARN_STRATEGY_FIGURE_STATUSES.find((candidate) => candidate === value);
  if (status === undefined) {
    throw new Error(`earn strategy row: unknown figures_status (${String(value)})`);
  }
  return status;
}

/** Only the figure keys of a metadata bag: what a metrics write may touch. */
function figureKeysOf(metadata: EarnStrategyRiskMetadata): EarnStrategyRiskMetadata {
  const figures: EarnStrategyRiskMetadata = {};
  for (const key of EARN_STRATEGY_FIGURE_KEYS) {
    if (Object.hasOwn(metadata, key)) figures[key] = metadata[key];
  }
  return figures;
}

// Static SQL generated from EARN_STRATEGY_FIGURE_KEYS (identifier-safe literals).
const FIGURE_KEYS_ARRAY_SQL = `ARRAY[${EARN_STRATEGY_FIGURE_KEYS.map((key) => `'${key}'`).join(", ")}]::text[]`;
const STORED_FIGURES_SQL = `jsonb_strip_nulls(jsonb_build_object(${EARN_STRATEGY_FIGURE_KEYS.map(
  (key) => `'${key}', earn_strategies.risk_metadata->'${key}'`
).join(", ")}))`;

// The stored row's cluster, with mapStrategyRow's NULL rule (a pre-0057 row
// means the environment's own cluster). Static SQL from CLUSTER_BY_SDP_ENVIRONMENT.
const STORED_HOST_CLUSTER_SQL = `COALESCE(${clusterSql("earn_strategies.host_cluster")}, CASE earn_strategies.environment ${Object.entries(
  CLUSTER_BY_SDP_ENVIRONMENT
)
  .map(([environment, cluster]) => `WHEN '${environment}' THEN '${cluster}'`)
  .join(" ")} END)`;

// A sandbox reference can move between its own devnet lane and the mainnet
// mirror lane. Each lane stamps its own provider read, so stamps order writes
// only within one lane: a write from the other lane replaces the row whatever
// its stamp, as before stamping existed.
const OTHER_LANE_SQL = `${clusterSql("EXCLUDED.host_cluster")} IS DISTINCT FROM ${STORED_HOST_CLUSTER_SQL}`;

// Whether the incoming catalogue snapshot read its figures after the stored
// ones (its figures were read with `catalogue_observed_at`). A NULL stored stamp
// predates stamping or awaits the metrics refresh, so any stamp is newer. Equal
// stamps keep the stored figures: the metrics refresh also takes an equal
// stamp (`<=`), so metrics wins a tie in either completion order.
const CATALOGUE_FIGURES_FRESH_SQL = `(earn_strategies.metrics_observed_at IS NULL
      OR EXCLUDED.catalogue_observed_at > earn_strategies.metrics_observed_at
      OR ${OTHER_LANE_SQL})`;

// A row the metrics refresh covers (`isCoveredByMetricsRefresh`) is inserted
// `awaiting_metrics` with no figure stamp, so it takes no deposits until a
// refresh that saw the row before its provider read confirms its figures: a
// newer metrics read that finished before the row existed had nothing to
// update, and the catalogue's older figures must not stand in for it. Every
// other row is inserted `observed` and stamped with its catalogue read.

// Titles are curated reference data, independent of catalogue syncs. `name`
// stays the stored provider name so an unmapped or archived override uses it
// again; the saved title answers separately as `display_name`.
const STRATEGY_COLUMNS_SQL = earnTitleColumnsSql("earn_strategies");
const STRATEGY_LIST_READ_SQL = earnTitleListReadSql("earn_strategies");

const NEWEST_FIRST = "created_at DESC, id DESC";

/** Count and page strategies using an internal order with an id tiebreaker. */
async function selectStrategyPage(
  db: AppDb,
  conditions: string[],
  bindings: unknown[],
  window: { limit: number; offset: number },
  ordering: string
): Promise<{ rows: EarnStrategyRow[]; total: number }> {
  const where = conditions.join(" AND ");

  const [page, countRow] = await Promise.all([
    db
      .prepare(
        // List reads join the override table once instead of one lookup per
        // row. Conditions are table-qualified because the join adds columns
        // (`provider`, `status`, ...) the bare names would collide with.
        `SELECT ${STRATEGY_LIST_READ_SQL.columns} FROM ${STRATEGY_LIST_READ_SQL.from}
           WHERE ${where}
           ORDER BY ${ordering}
           LIMIT ? OFFSET ?`
      )
      .bind(...bindings, window.limit, window.offset)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT COUNT(*)::int AS total FROM earn_strategies WHERE ${where}`)
      .bind(...bindings)
      .first<{ total: number }>(),
  ]);

  return {
    rows: (page.results ?? []).map(mapStrategyRow),
    total: countRow?.total ?? 0,
  };
}

/**
 * The catalogue upsert, guarded on observation stamps.
 *
 * - The whole update applies only if this snapshot was read no earlier than
 *   the read that last wrote the row (`catalogue_observed_at`). An older pass
 *   finishing late changes nothing, so it cannot reactivate a row a newer pass
 *   delisted or restore an older name, mint or cluster.
 * - The figures (rate and the figure keys of `risk_metadata`) apply only if
 *   the snapshot is also no older than the stored figures
 *   (`metrics_observed_at`), which the metrics refresh may have written after
 *   this read started. Otherwise the stored figures stay and the rest of the
 *   snapshot still applies.
 */
const STRATEGY_UPSERT_CONFLICT_SQL = `ON CONFLICT (provider, provider_reference, environment)
  DO UPDATE SET
    name = EXCLUDED.name,
    source_kind = EXCLUDED.source_kind,
    underlying_source = EXCLUDED.underlying_source,
    deposit_mints = EXCLUDED.deposit_mints,
    share_mint = EXCLUDED.share_mint,
    apy_type = EXCLUDED.apy_type,
    current_apy = CASE WHEN ${CATALOGUE_FIGURES_FRESH_SQL}
      THEN EXCLUDED.current_apy ELSE earn_strategies.current_apy END,
    rate_observed_at = CASE
      WHEN NOT ${CATALOGUE_FIGURES_FRESH_SQL} THEN earn_strategies.rate_observed_at
      WHEN EXCLUDED.current_apy IS NULL THEN NULL
      WHEN EXCLUDED.rate_observed_at IS NOT NULL THEN EXCLUDED.rate_observed_at
      WHEN EXCLUDED.current_apy IS DISTINCT FROM earn_strategies.current_apy THEN NULL
      ELSE earn_strategies.rate_observed_at
    END,
    liquidity_term = EXCLUDED.liquidity_term,
    redemption_delay_days = EXCLUDED.redemption_delay_days,
    risk_metadata = CASE WHEN ${CATALOGUE_FIGURES_FRESH_SQL}
      THEN EXCLUDED.risk_metadata
      ELSE (EXCLUDED.risk_metadata - ${FIGURE_KEYS_ARRAY_SQL}) || ${STORED_FIGURES_SQL}
    END,
    -- A catalogue rewrite (a retry, or the next pass) never confirms a row
    -- awaiting_metrics; only the refresh does. A write from the other cluster
    -- lane replaces the row, its figure state included.
    metrics_observed_at = CASE
      WHEN ${OTHER_LANE_SQL} THEN EXCLUDED.metrics_observed_at
      WHEN earn_strategies.figures_status = 'awaiting_metrics' THEN NULL
      WHEN ${CATALOGUE_FIGURES_FRESH_SQL}
      THEN EXCLUDED.catalogue_observed_at ELSE earn_strategies.metrics_observed_at END,
    figures_status = CASE WHEN ${OTHER_LANE_SQL}
      THEN EXCLUDED.figures_status ELSE earn_strategies.figures_status END,
    figures_awaiting_since = CASE WHEN ${OTHER_LANE_SQL}
      THEN EXCLUDED.figures_awaiting_since ELSE earn_strategies.figures_awaiting_since END,
    catalogue_observed_at = EXCLUDED.catalogue_observed_at,
    host_cluster = EXCLUDED.host_cluster,
    -- Migration 0099 clears the tombstone marker when an operator updates
    -- status. A sync-owned delisting may be reactivated when the provider
    -- relists it; operator pauses/deprecations stay sticky.
    status = CASE
      WHEN (earn_strategies.status = 'paused' AND NOT earn_strategies.workflow_paused)
        OR (
          earn_strategies.status = 'deprecated'
          AND earn_strategies.catalogue_delisted_at IS NULL
        )
        THEN earn_strategies.status
      -- BEFORE INSERT already applied workflow holds to EXCLUDED. Feed the
      -- provider's underlying status to BEFORE UPDATE to apply them again.
      WHEN EXCLUDED.workflow_paused THEN 'active'
      ELSE EXCLUDED.status
    END,
    catalogue_delisted_at = NULL,
    workflow_paused = FALSE,
    updated_at = sdp_iso_now()
  WHERE earn_strategies.catalogue_observed_at IS NULL
     OR EXCLUDED.catalogue_observed_at >= earn_strategies.catalogue_observed_at
     OR ${OTHER_LANE_SQL}`;

function strategyBatchRecord(input: UpsertEarnStrategyInput) {
  return {
    id: generateEarnStrategyId(),
    provider: input.provider,
    provider_reference: input.providerReference,
    name: input.name,
    source_kind: input.sourceKind,
    underlying_source: input.underlyingSource,
    deposit_mints: input.depositMints,
    share_mint: input.shareMint,
    apy_type: input.apyType,
    current_apy: input.currentApy,
    rate_observed_at: input.currentApy === null ? null : (input.rateObservedAt ?? null),
    liquidity_term: input.liquidityTerm,
    redemption_delay_days: input.redemptionDelayDays,
    risk_metadata: input.riskMetadata ?? {},
    status: input.status,
    host_cluster: storedCluster(input.hostCluster),
    environment: input.environment,
    observed_at: observationStamp(input.observedAt),
    metrics_refresh_owns_figures: isCoveredByMetricsRefresh(
      input.provider,
      input.hostCluster,
      input.environment
    ),
  };
}

function metricsBatchRecord(input: UpdateEarnStrategyMetricsInput) {
  return {
    provider: input.provider,
    provider_reference: input.providerReference,
    environment: input.environment,
    current_apy: input.currentApy,
    rate_observed_at: input.currentApy === null ? null : (input.rateObservedAt ?? null),
    risk_metadata: figureKeysOf(input.riskMetadata ?? {}),
    observed_at: observationStamp(input.observedAt),
    confirmable_strategy_id: input.confirmableStrategyId,
  };
}

function discoveryFilters(input: ListEarnStrategiesInput) {
  // Conditions are table-qualified: list reads LEFT JOIN the override table,
  // whose `provider`, `provider_reference` and `host_cluster` columns would
  // make the bare names ambiguous.
  const conditions: string[] = [];
  const bindings: unknown[] = [];
  if (input.id !== undefined) {
    conditions.push("earn_strategies.id = ?");
    bindings.push(input.id);
  }
  if (input.provider !== undefined) {
    conditions.push("earn_strategies.provider = ?");
    bindings.push(input.provider);
  }
  if (input.depositMint !== undefined) {
    conditions.push("earn_strategies.deposit_mints @> ?::jsonb");
    bindings.push(JSON.stringify([input.depositMint]));
  }
  for (const [bound, comparison] of [
    [input.minApy, ">="],
    [input.maxApy, "<="],
  ] as const) {
    if (bound === undefined) continue;
    // CASE guards the cast even when the planner reorders predicates.
    conditions.push(
      `CASE WHEN earn_strategies.current_apy ~ '^[0-9]+([.][0-9]+)?$'
            THEN earn_strategies.current_apy::numeric END ${comparison} ?::numeric`
    );
    bindings.push(bound);
  }

  return { conditions, bindings };
}

/** Apply one operator hold inside the caller's audit transaction. */
export async function applyEarnStrategyPause(
  tx: DatabaseExecutor,
  input: {
    environment: SdpEnvironment;
    scope: string;
    operation: "pause" | "resume";
    pauseRunId: string;
  }
): Promise<number> {
  const { environment, scope, operation, pauseRunId } = input;
  // A concurrent catalogue insert must either finish before this update or
  // see the hold in its trigger. Discovery and admission can still read.
  await tx.execute("LOCK TABLE earn_strategies IN SHARE ROW EXCLUSIVE MODE");
  if (operation === "pause") {
    if (scope.startsWith("earn_strategy_")) {
      const strategy = await tx.queryOne(
        "SELECT id FROM earn_strategies WHERE id = ? AND environment = ?",
        [scope, environment]
      );
      if (!strategy) throw new Error("Strategy not found in the selected environment");
    }
    await tx.execute(
      `UPDATE earn_strategy_pauses SET status = 'archived'
       WHERE environment = ? AND scope = ? AND status = 'active'`,
      [environment, scope]
    );
    await tx.execute(
      "INSERT INTO earn_strategy_pauses (environment, scope, pause_run_id) VALUES (?, ?, ?)",
      [environment, scope, pauseRunId]
    );
  } else {
    const released = await tx.execute(
      `UPDATE earn_strategy_pauses SET status = 'archived' WHERE environment = ?
       AND scope = ? AND status = 'active' AND pause_run_id = ?`,
      [environment, scope, pauseRunId]
    );
    if (!released) throw new Error("The referenced pause is no longer current for this scope");
  }
  // Re-evaluate remaining holds. A manual pause or delist still owns its row.
  return tx.execute(
    `UPDATE earn_strategies SET status = 'active', updated_at = sdp_iso_now()
     WHERE environment = ? AND ? IN (id, provider)
       AND ${operation === "pause" ? "status = 'active'" : "workflow_paused"}`,
    [environment, scope]
  );
}

export function createPostgresEarnRepository(db: AppDb): EarnRepository {
  return {
    async upsertStrategy(input: UpsertEarnStrategyInput) {
      const id = generateEarnStrategyId();
      const observedAt = observationStamp(input.observedAt);
      const awaitsMetrics = isCoveredByMetricsRefresh(
        input.provider,
        input.hostCluster,
        input.environment
      );

      const row = await db
        .prepare(
          `INSERT INTO earn_strategies (
             id, provider, provider_reference, name,
             source_kind, underlying_source, deposit_mints, share_mint,
             apy_type, current_apy, rate_observed_at, liquidity_term, redemption_delay_days,
             risk_metadata, status, host_cluster, environment,
             metrics_observed_at, catalogue_observed_at, figures_status, figures_awaiting_since
           ) VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?,
             CASE WHEN ?::boolean THEN NULL ELSE ?::timestamptz END, ?::timestamptz,
             CASE WHEN ?::boolean THEN 'awaiting_metrics' ELSE 'observed' END,
             CASE WHEN ?::boolean THEN statement_timestamp() END)
           ${STRATEGY_UPSERT_CONFLICT_SQL}
           RETURNING ${STRATEGY_COLUMNS_SQL}`
        )
        .bind(
          id,
          input.provider,
          input.providerReference,
          input.name,
          input.sourceKind,
          input.underlyingSource,
          JSON.stringify(input.depositMints),
          input.shareMint,
          input.apyType,
          input.currentApy,
          input.currentApy === null ? null : (input.rateObservedAt ?? null),
          input.liquidityTerm,
          input.redemptionDelayDays,
          JSON.stringify(input.riskMetadata ?? {}),
          input.status,
          storedCluster(input.hostCluster),
          input.environment,
          awaitsMetrics,
          observedAt,
          observedAt,
          awaitsMetrics,
          awaitsMetrics
        )
        .first<Record<string, unknown>>();

      return row ? mapStrategyRow(row) : null;
    },

    async upsertStrategies(inputs) {
      if (inputs.length === 0) return 0;
      const result = await db
        .prepare(
          `WITH incoming AS MATERIALIZED (
             SELECT *
               FROM jsonb_to_recordset(?::jsonb) AS row(
                 id TEXT,
                 provider TEXT,
                 provider_reference TEXT,
                 name TEXT,
                 source_kind TEXT,
                 underlying_source TEXT,
                 deposit_mints JSONB,
                 share_mint TEXT,
                 apy_type TEXT,
                 current_apy TEXT,
                 rate_observed_at TEXT,
                 liquidity_term TEXT,
                 redemption_delay_days INTEGER,
                 risk_metadata JSONB,
                 status TEXT,
                 host_cluster TEXT,
                 environment TEXT,
                 observed_at TEXT,
                 metrics_refresh_owns_figures BOOLEAN
               )
           ), upserted AS (
             INSERT INTO earn_strategies (
               id, provider, provider_reference, name,
               source_kind, underlying_source, deposit_mints, share_mint,
               apy_type, current_apy, rate_observed_at, liquidity_term, redemption_delay_days,
               risk_metadata, status, host_cluster, environment,
               metrics_observed_at, catalogue_observed_at, figures_status, figures_awaiting_since
             )
             SELECT
               id, provider, provider_reference, name,
               source_kind, underlying_source, deposit_mints, share_mint,
               apy_type, current_apy, rate_observed_at, liquidity_term, redemption_delay_days,
               risk_metadata, status, host_cluster, environment,
               CASE WHEN metrics_refresh_owns_figures THEN NULL ELSE observed_at::timestamptz END,
               observed_at::timestamptz,
               CASE WHEN metrics_refresh_owns_figures THEN 'awaiting_metrics' ELSE 'observed' END,
               CASE WHEN metrics_refresh_owns_figures THEN statement_timestamp() END
             FROM incoming
             ${STRATEGY_UPSERT_CONFLICT_SQL}
             RETURNING id
           )
           SELECT COUNT(*)::int AS count FROM upserted`
        )
        .bind(JSON.stringify(inputs.map(strategyBatchRecord)))
        .first<{ count: number }>();
      return Number(result?.count ?? 0);
    },

    async updateStrategyMetrics(input: UpdateEarnStrategyMetricsInput) {
      // `||` merges the incoming keys over the stored object, so a refresh that
      // reports only tvlUsd and holders leaves curator (which the hourly sync
      // derives) exactly as it was. A plain assignment here would silently
      // strip every field the refresh does not carry. Only figure keys are
      // merged (`figureKeysOf`).
      //
      // No status predicate: refreshing an operator-PAUSED row's rate is
      // correct — the pause stops deposits, it does not freeze the vault's
      // real-world numbers, and an operator deciding whether to unpause wants
      // the current figures, not the ones from the moment they stopped it.
      //
      // The stamp predicate is what keeps figures monotonic: a read that
      // started before the stored figures were read matches nothing. A row
      // `awaiting_metrics` is confirmed only by a read that started after it
      // entered that state (`figures_awaiting_since`) and no earlier than the
      // catalogue read behind its current figures (`catalogue_observed_at`),
      // and only by a refresh that saw the row before its provider read
      // (`confirmableStrategyId`): an insert can stay invisible well after its
      // statement time, so neither a read in flight at insert time nor one older
      // than a later catalogue rewrite can confirm it.
      //
      // `metrics_observed_at` dates the stored TVL, so a read that reports no
      // tvlUsd clears it rather than restamping the previous figure as new.
      const observedAt = observationStamp(input.observedAt);
      const row = await db
        .prepare(
          `UPDATE earn_strategies
              SET rate_observed_at = CASE
                    WHEN ?::text IS NULL THEN NULL
                    WHEN ?::text IS NOT NULL THEN ?::text
                    WHEN current_apy IS DISTINCT FROM ?::text THEN NULL
                    ELSE rate_observed_at
                  END,
                  current_apy = ?,
                  risk_metadata = (risk_metadata - 'tvlUsd') || ?::jsonb,
                  metrics_observed_at = ?::timestamptz,
                  figures_status = 'observed',
                  figures_awaiting_since = NULL,
                  updated_at = sdp_iso_now()
            WHERE provider = ? AND provider_reference = ? AND environment = ?
              AND (metrics_observed_at IS NULL OR metrics_observed_at <= ?::timestamptz)
              AND (figures_status = 'observed'
                   OR (id = ?
                       AND figures_awaiting_since <= ?::timestamptz
                       AND (catalogue_observed_at IS NULL OR catalogue_observed_at <= ?::timestamptz)))
            RETURNING id`
        )
        .bind(
          input.currentApy,
          input.rateObservedAt ?? null,
          input.rateObservedAt ?? null,
          input.currentApy,
          input.currentApy,
          JSON.stringify(figureKeysOf(input.riskMetadata ?? {})),
          observedAt,
          input.provider,
          input.providerReference,
          input.environment,
          observedAt,
          input.confirmableStrategyId,
          observedAt,
          observedAt
        )
        .first<Record<string, unknown>>();
      return row !== null && row !== undefined;
    },

    async updateStrategyMetricsBatch(inputs) {
      if (inputs.length === 0) return 0;
      const result = await db
        .prepare(
          `WITH incoming AS MATERIALIZED (
             SELECT *
               FROM jsonb_to_recordset(?::jsonb) AS row(
                 provider TEXT,
                 provider_reference TEXT,
                 environment TEXT,
                 current_apy TEXT,
                 rate_observed_at TEXT,
                 risk_metadata JSONB,
                 observed_at TEXT,
                 confirmable_strategy_id TEXT
               )
           ), updated AS (
             UPDATE earn_strategies strategy
                SET rate_observed_at = CASE
                      WHEN incoming.current_apy IS NULL THEN NULL
                      WHEN incoming.rate_observed_at IS NOT NULL THEN incoming.rate_observed_at
                      WHEN incoming.current_apy IS DISTINCT FROM strategy.current_apy THEN NULL
                      ELSE strategy.rate_observed_at
                    END,
                    current_apy = incoming.current_apy,
                    risk_metadata = (strategy.risk_metadata - 'tvlUsd') || incoming.risk_metadata,
                    metrics_observed_at = incoming.observed_at::timestamptz,
                    figures_status = 'observed',
                    figures_awaiting_since = NULL,
                    updated_at = sdp_iso_now()
               FROM incoming
              WHERE strategy.provider = incoming.provider
                AND strategy.provider_reference = incoming.provider_reference
                AND strategy.environment = incoming.environment
                AND (strategy.metrics_observed_at IS NULL
                     OR strategy.metrics_observed_at <= incoming.observed_at::timestamptz)
                AND (strategy.figures_status = 'observed'
                     OR (strategy.id = incoming.confirmable_strategy_id
                         AND strategy.figures_awaiting_since <= incoming.observed_at::timestamptz
                         AND (strategy.catalogue_observed_at IS NULL
                              OR strategy.catalogue_observed_at <= incoming.observed_at::timestamptz)))
             RETURNING strategy.id
           )
           SELECT COUNT(*)::int AS count FROM updated`
        )
        .bind(JSON.stringify(inputs.map(metricsBatchRecord)))
        .first<{ count: number }>();
      return Number(result?.count ?? 0);
    },

    async getStrategyById(strategyId: string) {
      const row = await db
        .prepare(`SELECT ${STRATEGY_COLUMNS_SQL} FROM earn_strategies WHERE id = ?`)
        .bind(strategyId)
        .first<Record<string, unknown>>();
      return row ? mapStrategyRow(row) : null;
    },

    async getStrategyByReference(input) {
      const row = await db
        .prepare(
          `SELECT ${STRATEGY_COLUMNS_SQL} FROM earn_strategies
            WHERE provider = ? AND provider_reference = ? AND environment = ?`
        )
        .bind(input.provider, input.providerReference, input.environment)
        .first<Record<string, unknown>>();
      return row ? mapStrategyRow(row) : null;
    },

    async listShareMintedStrategies(params) {
      const result = await db
        .prepare(
          `SELECT ${STRATEGY_LIST_READ_SQL.columns} FROM ${STRATEGY_LIST_READ_SQL.from}
             WHERE earn_strategies.environment = ?
               AND ${clusterSql("earn_strategies.host_cluster")} = ?
               AND earn_strategies.share_mint IS NOT NULL
             ORDER BY earn_strategies.created_at ASC, earn_strategies.id ASC`
        )
        .bind(params.environment, params.hostCluster)
        .all<Record<string, unknown>>();
      return (result.results ?? []).map(mapStrategyRow);
    },

    async deprecateUnlistedStrategies(input: DeprecateUnlistedEarnStrategiesInput) {
      // Only otherwise active rows are transitioned. An operator `paused`/`deprecated`
      // is a deliberate human record, and it is load-bearing: upsertStrategy
      // refuses to overwrite it so a vault stopped for an exploit or depeg
      // cannot be silently reactivated by a sync. A sync-owned transition sets
      // catalogue_delisted_at, which is what lets a later relist safely reopen
      // that row without weakening the operator stop.
      //
      // An empty keep set would match EVERY active row (`= ANY('{}')` is false,
      // so `NOT` admits everything) and deprecate the provider's whole shelf.
      // "The provider listed nothing" is indistinguishable from a misconfigured
      // account or a silently-empty response, so it can never trigger a
      // catalogue-wide teardown, unless the caller explicitly authorizes it
      // (`allowEmptyKeepSet`), which the mirror lane does when its truth source
      // reliably answered "nothing is listed". Even then the delist must be
      // cluster-scoped: an authorized empty pass deprecates one sub-shelf, never
      // an environment.
      if (input.listedProviderReferences.length === 0 && !input.allowEmptyKeepSet) {
        return [];
      }
      if (input.allowEmptyKeepSet && !input.hostCluster) {
        throw new Error("deprecateUnlistedStrategies: allowEmptyKeepSet requires a cluster scope");
      }

      // A row a later catalogue read already wrote (relisted, say) is not this
      // pass's to delist. Stamping the delisting keeps an older pass that
      // finishes after this one from reactivating the row. A row an earlier
      // pass already delisted is restamped too, so an older read that still
      // listed it cannot reactivate it after this newer absence. Operator
      // deprecations (no `catalogue_delisted_at`) are left alone.
      const observedAt = observationStamp(input.observedAt);
      const conditions = ["provider = ?", "environment = ?"];
      const bindings: unknown[] = [input.provider, input.environment];
      if (input.hostCluster) {
        // COALESCE mirrors mapStrategyRow's NULL rule: a row an older writer left
        // unset means the environment's own cluster, so a delist scoped to that
        // cluster governs it and a mainnet-scoped delist leaves it alone.
        conditions.push(`COALESCE(${clusterSql("host_cluster")}, ?) = ?`);
        bindings.push(CLUSTER_BY_SDP_ENVIRONMENT[input.environment], input.hostCluster);
      }
      if (input.listedProviderReferences.length > 0) {
        conditions.push("NOT (provider_reference = ANY(?))");
        bindings.push([...input.listedProviderReferences]);
      }

      // Two updates in one statement. Restamping a tombstone must not name
      // `status`: migration 0099 clears the marker on any status update that
      // leaves it unchanged, which would turn the tombstone operator-owned.
      const scope = conditions.join("\n                AND ");
      const rows = await db
        .prepare(
          `WITH delisted AS (
             UPDATE earn_strategies
                SET status = 'deprecated',
                    catalogue_delisted_at = sdp_iso_now(),
                    catalogue_observed_at = ?::timestamptz,
                    updated_at = sdp_iso_now()
              WHERE (catalogue_observed_at IS NULL OR catalogue_observed_at <= ?::timestamptz)
                AND (status = 'active' OR workflow_paused)
                AND ${scope}
              RETURNING provider_reference
           ), restamped AS (
             UPDATE earn_strategies
                SET catalogue_observed_at = ?::timestamptz
              WHERE (catalogue_observed_at IS NULL OR catalogue_observed_at <= ?::timestamptz)
                AND status = 'deprecated'
                AND catalogue_delisted_at IS NOT NULL
                AND ${scope}
              RETURNING id
           )
           SELECT provider_reference FROM delisted`
        )
        .bind(observedAt, observedAt, ...bindings, observedAt, observedAt, ...bindings)
        .all<{ provider_reference: string }>();

      return (rows.results ?? []).map((row) => row.provider_reference);
    },

    async listStrategies(input: ListEarnStrategiesInput): Promise<ListEarnStrategiesResult> {
      // Conditions are table-qualified for the override join (see
      // selectStrategyPage).
      const conditions = ["earn_strategies.environment = ?"];
      const bindings: unknown[] = [input.environment];

      const filters = discoveryFilters(input);
      conditions.push(...filters.conditions);
      bindings.push(...filters.bindings);

      if (!input.includeInactive) {
        conditions.push("earn_strategies.status = 'active'");
      }
      if (input.hostCluster) {
        // COALESCE mirrors mapStrategyRow's NULL rule (a pre-0057 row means the
        // environment's own cluster), so the default devnet view cannot drop a
        // legacy row the read layer would report as devnet.
        conditions.push(`COALESCE(${clusterSql("earn_strategies.host_cluster")}, ?) = ?`);
        bindings.push(CLUSTER_BY_SDP_ENVIRONMENT[input.environment], input.hostCluster);
      }
      if (input.sourceKind) {
        conditions.push("earn_strategies.source_kind = ?");
        bindings.push(input.sourceKind);
      }
      if (input.apyType) {
        conditions.push("earn_strategies.apy_type = ?");
        bindings.push(input.apyType);
      }
      if (input.liquidityTerm) {
        conditions.push("earn_strategies.liquidity_term = ?");
        bindings.push(input.liquidityTerm);
      }
      if (input.providers !== undefined) {
        if (input.providers.length === 0) {
          // `provider IN ()` is a syntax error, and falling through to "no
          // filter" would surface EVERY provider the moment the offered set went
          // empty — the exact inversion this filter exists to prevent.
          conditions.push("1 = 0");
        } else {
          conditions.push(
            `earn_strategies.provider IN (${input.providers.map(() => "?").join(", ")})`
          );
          bindings.push(...input.providers);
        }
      }
      if (input.shelfEntries !== undefined) {
        if (input.shelfEntries.length === 0) {
          // An empty shelf lists nothing; `IN ()` is a syntax error.
          conditions.push("1 = 0");
        } else {
          // Matched as pairs, so one provider's reference never admits another
          // provider's row that happens to share it.
          conditions.push(
            `(earn_strategies.provider, earn_strategies.provider_reference) IN (${input.shelfEntries
              .map(() => "(?, ?)")
              .join(", ")})`
          );
          for (const entry of input.shelfEntries) {
            bindings.push(entry.provider, entry.providerReference);
          }
        }
      }

      if (input.shelfEntries !== undefined) {
        // Filter before counting/paging. The catalogue-only opt-in omits
        // shelfEntries and retains these rows for holdings and exits.
        // Mirrors hasEarnDepositTvl — the one eligibility decision, floor exemptions included, applied
        // before paging so a page and its total agree with deposit admission.
        // The cast is `double precision`, not `numeric`: admission reads the
        // stored figure as a JavaScript number, and the driver rounds a stored
        // 9999999.9999999999 up to exactly 10000000 for that parse. Floating
        // the decimal text the same way keeps this filter from excluding a row
        // admission admits. The JSON guard prevents malformed stored metadata
        // from turning a discovery read into a cast error.
        //
        // The figure must also be recent (`areEarnFiguresFresh`): the cutoff
        // is the live-metrics one for a row the metrics refresh covers and the
        // catalogue one otherwise, and a row with no stamp never matches.
        const freshness = input.figureFreshness;
        const environmentCluster = CLUSTER_BY_SDP_ENVIRONMENT[input.environment];
        conditions.push(`(COALESCE(${clusterSql("earn_strategies.host_cluster")}, ?) = 'devnet'
          OR earn_strategies.provider = ANY(?) OR (
          CASE WHEN jsonb_typeof(risk_metadata->'tvlUsd') = 'number'
            THEN (risk_metadata->>'tvlUsd')::double precision
              BETWEEN CASE WHEN earn_strategies.provider = ANY(?) THEN 0 ELSE ? END AND ?
            ELSE FALSE END
          AND earn_strategies.figures_status = 'observed'
          AND earn_strategies.metrics_observed_at >= CASE
            WHEN COALESCE(${clusterSql("earn_strategies.host_cluster")}, ?) = ?
              AND earn_strategies.provider = ANY(?)
              THEN ?::timestamptz
            ELSE ?::timestamptz
          END))`);
        bindings.push(
          environmentCluster,
          [...EARN_TVL_FIGURE_EXEMPT_PROVIDERS],
          [...EARN_TVL_FLOOR_EXEMPT_PROVIDERS],
          EARN_MIN_DEPOSIT_TVL_USD,
          Number.MAX_SAFE_INTEGER,
          environmentCluster,
          environmentCluster,
          [...freshness.liveMetricsProviders],
          freshness.liveMetricsObservedAfter,
          freshness.catalogueObservedAfter
        );
      }

      // The PRD ranks the shelf by deposit size (PRO-1732): TVL descending,
      // rows with no TVL last — devnet rows carry none by design (the metrics
      // endpoint is mainnet's), so the sandbox default view falls through to
      // newest-first. TVL lives in the `riskMetadata` JSON (`tvlUsd`); at a
      // ~25-row shelf per cluster the cast costs nothing, so it does not earn
      // its own column. The trailing (created_at, id) keeps the order TOTAL —
      // equal-TVL and no-TVL rows would otherwise make OFFSET pages repeat and
      // skip rows.
      //
      // The `jsonb_typeof` guard is load-bearing, not belt-and-braces: the
      // column is an open bag (`EarnStrategyRiskMetadata` allows any key, and
      // the schema only CHECKs that the whole value is an object), so "always a
      // JSON number or absent" is a convention two provider clients keep, NOT
      // something the database enforces. A bare `::numeric` cast would turn one
      // malformed row — a string `"12M"`, a bool — into a 500 on EVERY
      // `GET /strategies` for that environment, an outage far from the write
      // that caused it. Guarded, such a row reads as unsized and sorts last.
      return selectStrategyPage(
        db,
        conditions,
        bindings,
        input,
        `CASE WHEN jsonb_typeof(risk_metadata->'tvlUsd') = 'number'
              THEN (risk_metadata->>'tvlUsd')::numeric END DESC NULLS LAST, ${NEWEST_FIRST}`
      );
    },

    async listStrategyFigures(params) {
      // Same jsonb_typeof guard as the ranking in listStrategies: the metadata
      // bag is open, so a non-numeric tvlUsd reads as "no figure", not a 500.
      const result = await db
        .prepare(
          `SELECT id, provider_reference, host_cluster, status, current_apy, environment,
                  CASE WHEN jsonb_typeof(risk_metadata->'tvlUsd') = 'number'
                       THEN (risk_metadata->>'tvlUsd')::numeric END AS tvl_usd
             FROM earn_strategies
            WHERE provider = ? AND environment = ?
            ORDER BY provider_reference ASC`
        )
        .bind(params.provider, params.environment)
        .all<Record<string, unknown>>();
      return (result.results ?? []).map((row) => {
        const environment = row.environment as SdpEnvironment;
        const tvl = row.tvl_usd === null || row.tvl_usd === undefined ? null : Number(row.tvl_usd);
        return {
          // SAFETY: `id` and `provider_reference` are NOT NULL TEXT columns of
          // earn_strategies, selected by name above.
          id: row.id as string,
          provider_reference: row.provider_reference as string,
          // NULL host_cluster reads as the environment's own cluster, the
          // mapStrategyRow rule.
          host_cluster:
            readStoredCluster(row.host_cluster) ?? CLUSTER_BY_SDP_ENVIRONMENT[environment],
          status: row.status as EarnStrategyStatus,
          current_apy: row.current_apy as string | null,
          tvl_usd: tvl !== null && Number.isFinite(tvl) ? tvl : null,
        };
      });
    },
  };
}
