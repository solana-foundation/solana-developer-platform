/** Display-only overrides for catalogue names and retained holding labels. */
export function earnTitleColumnsSql(table: "earn_strategies" | "earn_positions"): string {
  const isStrategy = table === "earn_strategies";
  const reference = isStrategy ? "provider_reference" : "vault_address";
  const title = isStrategy ? "name" : "label";
  const environmentCluster = `CASE ${table}.environment WHEN 'production' THEN 'mainnet-beta' ELSE 'devnet' END`;
  const cluster = isStrategy
    ? `COALESCE(${table}.host_cluster, ${environmentCluster})`
    : environmentCluster;

  // Only static table/column names reach this SQL. The composite primary key
  // bounds each lookup to one row; no extra database or provider round trips.
  //
  // The override shadows the raw column on the read (`AS ${title}` lands after
  // `table.*`), so the stored value is also selected under `stored_`: writes
  // that copy a name or label onto another row — deposit and claim metadata —
  // must save what the provider stored, never the display title. Archiving an
  // override then restores the original stored value.
  return `${table}.*,
    ${table}.${title} AS stored_${title},
    COALESCE((
      SELECT title FROM earn_strategy_title_overrides AS title_override
       WHERE title_override.provider = ${table}.provider
         AND title_override.provider_reference = ${table}.${reference}
         AND title_override.host_cluster = ${cluster}
         AND title_override.status = 'active'
    ), ${table}.${title}) AS ${title}`;
}
