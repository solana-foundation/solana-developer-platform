import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";

/** Display-only overrides for catalogue names and retained holding labels. */
type EarnTitleTable = "earn_strategies" | "earn_positions";

/**
 * The cluster a row's environment is hosted on, generated FROM the well-known
 * mapping so catalogue and holding reads share the TypeScript rule instead of
 * a hand-written copy that can drift from it.
 */
function environmentClusterSql(row: string): string {
  const whens = Object.entries(CLUSTER_BY_SDP_ENVIRONMENT)
    .map(([environment, cluster]) => `WHEN '${environment}' THEN '${cluster}'`)
    .join(" ");
  return `CASE ${row}.environment ${whens} END`;
}

function vaultOverrideMatchSql(row: string): string {
  return `title_override.provider = ${row}.provider
         AND title_override.provider_reference = ${row}.vault_address
         AND title_override.host_cluster = ${environmentClusterSql(row)}
         AND title_override.status = 'active'`;
}

/** The active override matching one row on its composite key. */
function overrideMatchSql(table: EarnTitleTable): string {
  if (table === "earn_positions") return vaultOverrideMatchSql(table);
  return `title_override.provider = ${table}.provider
         AND title_override.provider_reference = ${table}.provider_reference
         AND title_override.host_cluster = COALESCE(${table}.host_cluster, ${environmentClusterSql(table)})
         AND title_override.status = 'active'`;
}

export const EARN_VAULT_TITLE_SQL = "title_override.title";

export function earnVaultTitleJoinSql(row: string): string {
  return `LEFT JOIN earn_strategy_title_overrides AS title_override
               ON ${vaultOverrideMatchSql(row)}`;
}

function displayColumnOf(table: EarnTitleTable): string {
  return table === "earn_strategies" ? "display_name" : "display_label";
}

/**
 * Display columns for ONE-row reads and write `RETURNING`. The raw column
 * keeps its own name — writes that copy a name or label onto another row
 * (deposit and claim metadata) save that stored value, never the display
 * title, so archiving an override restores the provider's original. The saved
 * title answers separately as `display_name`/`display_label`.
 */
export function earnTitleColumnsSql(table: EarnTitleTable): string {
  const title = table === "earn_strategies" ? "name" : "label";
  // Only static table/column names reach this SQL. The composite primary key
  // bounds the lookup to one row; no extra database or provider round trips.
  return `${table}.*,
    COALESCE((
      SELECT title_override.title
        FROM earn_strategy_title_overrides AS title_override
       WHERE ${overrideMatchSql(table)}
    ), ${table}.${title}) AS ${displayColumnOf(table)}`;
}

/**
 * Display columns for LIST reads: one composite-key LEFT JOIN answers every
 * row, where the scalar form above would run one subquery lookup per row —
 * 10,001 holdings in one vault would run 10,001 lookups. The join adds no
 * duplicate rows: the override key is the table's PRIMARY KEY.
 */
export function earnTitleListReadSql(table: EarnTitleTable): {
  /** Select-list fragment: every row column plus the display title. */
  columns: string;
  /** FROM fragment: the table and its active-override join. */
  from: string;
  title: string;
} {
  const column = table === "earn_strategies" ? "name" : "label";
  const title = `COALESCE(title_override.title, ${table}.${column})`;
  return {
    columns: `${table}.*, ${title} AS ${displayColumnOf(table)}`,
    title,
    from: `${table}
        LEFT JOIN earn_strategy_title_overrides AS title_override
               ON ${overrideMatchSql(table)}`,
  };
}
