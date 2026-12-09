import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const { Client } = pg;
const NON_TRANSACTIONAL_DIRECTIVE = /^--\s*sdp:migration-mode:\s*non-transactional\s*$/m;
// DDL waiting on a lock queues every later query on that table behind it, so a
// migration gives up its place after this long instead of stalling live traffic.
const DEFAULT_LOCK_TIMEOUT = "5s";
// Up to four retries after a lock timeout, with 15 s of backoff in all.
const DEFAULT_LOCK_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const LOCK_NOT_AVAILABLE = "55P03";

export function getPostgresMigrationMode(sql) {
  return NON_TRANSACTIONAL_DIRECTIVE.test(sql) ? "non-transactional" : "transactional";
}

/**
 * Split a migration file into its individual statements.
 *
 * @param sql - Full text of a migration file.
 * @returns The statements, comment-free and trimmed, in file order.
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    const comment = commentLength(sql, i);
    if (comment > 0) {
      i += comment;
      continue;
    }
    const quoted = quotedToken(sql, i);
    if (quoted) {
      current += quoted;
      i += quoted.length;
      continue;
    }
    if (sql[i] === ";") {
      statements.push(current);
      current = "";
    } else {
      current += sql[i];
    }
    i++;
  }
  statements.push(current);
  return statements.map((statement) => statement.trim()).filter(Boolean);
}

function commentLength(sql, i) {
  if (sql.startsWith("--", i)) {
    const end = sql.indexOf("\n", i);
    return (end === -1 ? sql.length : end) - i;
  }
  if (sql.startsWith("/*", i)) {
    const end = sql.indexOf("*/", i + 2);
    return (end === -1 ? sql.length : end + 2) - i;
  }
  return 0;
}

function quotedToken(sql, i) {
  const rest = sql.slice(i);
  if (rest[0] === "'" || rest[0] === '"') {
    return rest.match(rest[0] === "'" ? /^'(?:[^']|'')*'/ : /^"(?:[^"]|"")*"/)?.[0] ?? rest[0];
  }
  const tag = rest.match(/^\$[A-Za-z_]?[A-Za-z0-9_]*\$/);
  if (!tag) return null;
  const close = sql.indexOf(tag[0], i + tag[0].length);
  return sql.slice(i, close === -1 ? sql.length : close + tag[0].length);
}

function concurrentIndexName(sql, migrationFile) {
  const statements = splitSqlStatements(sql);
  const match = statements[0]?.match(
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\b/i
  );

  if (statements.length !== 1 || !match?.[1]) {
    throw new Error(
      `${migrationFile} must contain exactly one CREATE INDEX CONCURRENTLY IF NOT EXISTS statement`
    );
  }

  return match[1];
}

// No lock timeout here: a concurrent build never blocks reads or writes, and its
// waits for older transactions would trip one and leave an INVALID index.
async function applyNonTransactionalMigration({ client, migrationFile, sql }) {
  const indexName = concurrentIndexName(sql, migrationFile);
  const validity = await client.query(
    `SELECT indisvalid
     FROM pg_index
     WHERE indexrelid = to_regclass($1)`,
    [indexName]
  );

  // PostgreSQL can leave an INVALID index behind if a concurrent build is
  // interrupted. IF NOT EXISTS would otherwise skip it forever on retry.
  if (validity.rows[0]?.indisvalid === false) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${indexName}"`);
  }

  await client.query(sql);
  await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migrationFile]);
}

/**
 * Run `run` in one transaction under a transaction-local lock timeout, retrying
 * the whole transaction while a lock wait times out. The timeout never reaches
 * the session's advisory lock or a non-transactional build, and a file's own
 * `SET LOCAL lock_timeout` runs later in the transaction, so it wins.
 */
async function runInTransaction(
  client,
  run,
  { label, lockTimeout = DEFAULT_LOCK_TIMEOUT, lockRetryDelaysMs = DEFAULT_LOCK_RETRY_DELAYS_MS }
) {
  for (let attempt = 0; ; attempt++) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('lock_timeout', $1, true)", [lockTimeout]);
      await run();
      await client.query("COMMIT");
      return;
    } catch (error) {
      await client.query("ROLLBACK");
      const delay = lockRetryDelaysMs[attempt];
      if (error.code !== LOCK_NOT_AVAILABLE || delay === undefined) throw error;
      console.warn(
        `${label}: ${error.message}; retrying in ${delay} ms (attempt ${attempt + 2} of ${lockRetryDelaysMs.length + 1})`
      );
      await sleep(delay);
    }
  }
}

export async function applyPostgresMigration({
  client,
  migrationFile,
  sql,
  lockTimeout,
  lockRetryDelaysMs,
}) {
  if (getPostgresMigrationMode(sql) === "non-transactional") {
    await applyNonTransactionalMigration({ client, migrationFile, sql });
    return;
  }

  await runInTransaction(
    client,
    async () => {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migrationFile]);
    },
    { label: migrationFile, lockTimeout, lockRetryDelaysMs }
  );
}

export async function applyRepeatableMigration({
  client,
  repeatableFile,
  sql,
  lockTimeout,
  lockRetryDelaysMs,
}) {
  await runInTransaction(client, () => client.query(sql), {
    label: `repeatable/${repeatableFile}`,
    lockTimeout,
    lockRetryDelaysMs,
  });
}

export async function runPostgresMigrations({ databaseUrl, migrationsDir }) {
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));

  const client = new Client({ connectionString: databaseUrl });

  try {
    await client.connect();
    await client.query("SELECT pg_advisory_lock(hashtext('sdp_schema_migrations'))");
    // Data migrations must cross tenant boundaries. FORCE ROW LEVEL SECURITY
    // (migration 0079) binds even a non-superuser table owner, so stamp the
    // privileged system identity for this migration session.
    await client.query("SELECT set_config('app.tenant_isolation_identity', 'system', false)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
          DEFAULT to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    `);

    const appliedRows = await client.query("SELECT version FROM schema_migrations");
    const applied = new Set(appliedRows.rows.map((row) => row.version));

    for (const migrationFile of migrationFiles) {
      if (applied.has(migrationFile)) {
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, migrationFile), "utf8");
      await applyPostgresMigration({ client, migrationFile, sql });
    }

    const repeatableDir = path.join(migrationsDir, "repeatable");
    const repeatableFiles = fs
      .readdirSync(repeatableDir)
      .filter((file) => file.endsWith(".sql"))
      .sort((left, right) => left.localeCompare(right));
    for (const repeatableFile of repeatableFiles) {
      const sql = fs.readFileSync(path.join(repeatableDir, repeatableFile), "utf8");
      await applyRepeatableMigration({ client, repeatableFile, sql });
    }
  } finally {
    await client.end().catch(() => {});
  }
}

export async function ensureDatabaseExists({ databaseUrl }) {
  const url = new URL(databaseUrl);
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!dbName) {
    throw new Error(`Cannot determine database name from connection string: ${databaseUrl}`);
  }

  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";

  const client = new Client({ connectionString: adminUrl.toString() });

  try {
    await client.connect();
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      dbName,
    ]);
    if (rowCount === 0) {
      const quoted = `"${dbName.replace(/"/g, '""')}"`;
      await client.query(`CREATE DATABASE ${quoted}`);
      console.log(`Created database ${dbName}.`);
    }
  } finally {
    await client.end().catch(() => {});
  }
}
