import type { DatabaseExecutor } from "./client";

const POSTGRES_UNIQUE_VIOLATION = "23505";
const DAY_MS = 86_400_000;
const FIRST_WIRE_INSTANT = "TIMESTAMPTZ '0001-01-01 00:00:00+00 BC'";
const AFTER_LAST_WIRE_INSTANT = "TIMESTAMPTZ '10000-01-01 00:00:00+00'";

type StoredTimestampCursorColumn = "created_at" | "occurred_at";

export function buildInClause(length: number): string {
  return Array.from({ length }, () => "?").join(", ");
}

/**
 * Comma-separated SQL string literals for an `IN (...)` clause over fixed
 * vocabulary, such as a status tuple from `@sdp/types`; never caller input.
 */
export function sqlLiteralList(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}

/**
 * A FROM item: the row of `table` whose id is the SQL expression `id`, for an id read out of JSON.
 * Row security lets a condition choose an index only when every function in it is leakproof, and
 * `->>` is not, so a plain join on that id reads the tenant's whole table. Since Postgres 16.16 so
 * does `WHERE id = <expression>` in a LATERAL. Reading the id out first leaves two plain columns to
 * compare; OFFSET 0 and LIMIT keep the planner from merging the steps.
 */
export function rowByIdSql(table: string, id: string): string {
  return `LATERAL (SELECT found.* FROM (SELECT ${id} AS id OFFSET 0) wanted
                    JOIN ${table} found ON found.id = wanted.id LIMIT 1)`;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** Prefer the typed Payment Request expiry and preserve legacy text for pending backfill rows. */
export function paymentRequestExpiryTextSql(qualifier: "" | "pr." = ""): string {
  return `COALESCE(sdp_format_timestamp(${qualifier}expires_at_ts), ${qualifier}expires_at)`;
}

/** Add instant bounds (inclusive by default) to indexed timestamps stored as text. */
export function appendStoredTimestampRange(
  column:
    | "candidate.updated_at"
    | "created_at"
    | "discharged_at"
    | "expires_at"
    | "mainnet_requested_at"
    | "next_attempt_at"
    | "next_collection_due_at"
    | "pt.confirmed_at"
    | "pt.created_at"
    | "pt.updated_at"
    | "rp.next_collection_due_at"
    | "rp.updated_at"
    | "settled_at",
  range: {
    from: string | undefined;
    to: string | undefined;
    exclusiveFrom?: boolean;
    exclusiveTo?: boolean;
  },
  clauses: string[],
  values: unknown[]
): void {
  // A stored offset can move the displayed date by a day. Widen the raw text
  // bounds so the existing indexes narrow candidates without losing matches.
  const bounds = [
    {
      instant: range.from,
      days: -1,
      indexOperator: ">=",
      instantOperator: range.exclusiveFrom ? ">" : ">=",
    },
    {
      instant: range.to,
      days: 2,
      indexOperator: "<",
      instantOperator: range.exclusiveTo ? "<" : "<=",
    },
  ];
  for (const { instant, days, indexOperator, instantOperator } of bounds) {
    if (instant === undefined) continue;
    const day = storedTimestampIndexDay(instant, days);
    if (day !== undefined) {
      clauses.push(`${column} ${indexOperator} ?`);
      values.push(day);
    }
    clauses.push(`sdp_try_parse_timestamp(${column}) ${instantOperator} ?::timestamptz`);
    values.push(instant);
  }
}

function storedTimestampIndexDay(instant: string, days: number): string | undefined {
  const day = new Date(Date.parse(instant) + days * DAY_MS);
  const year = day.getUTCFullYear();
  return year >= 0 && year <= 9999 ? day.toISOString().slice(0, 10) : undefined;
}

/** Use alongside the exact cursor tuple to seek on the existing text index. */
export function storedTimestampCursorUpperDay(instant: string): string | undefined {
  // Keep the UTC cursor day and the following day for positive stored offsets.
  return storedTimestampIndexDay(instant, 2);
}

/** Exclude unreadable instants and instants that cannot use a four-digit wire year. */
export function storedTimestampWireRangeSql(column: StoredTimestampCursorColumn): string {
  return `tstzrange(${FIRST_WIRE_INSTANT}, ${AFTER_LAST_WIRE_INSTANT}) @> sdp_try_parse_timestamp(${column})`;
}

/**
 * Bound a chronological page using the existing text index. Apply the same
 * eligibility predicates in both scans, bind their values twice, and use the
 * same limit (including any lookahead row) in the seed and outer query.
 */
export function storedTimestampPageWindowSql(
  column: StoredTimestampCursorColumn,
  where: string
): string {
  // The oldest instant in any full page is a lower bound for the newest page.
  // A short seed already contains every eligible row. Subtract 24 hours to
  // keep offset spellings from the preceding date, including tied instants.
  return `AND ${column} >= (
           SELECT CASE WHEN min(instant) IS NOT NULL THEN
             left(sdp_format_timestamp(GREATEST(
               min(instant) - interval '24 hours', ${FIRST_WIRE_INSTANT}
             )), 10)
           END
           FROM (
             SELECT sdp_try_parse_timestamp(${column}) AS instant
             FROM unified_transactions
             WHERE ${where}
             ORDER BY ${column} DESC
             LIMIT ?
           ) seed
         )`;
}

export function isPostgresUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === POSTGRES_UNIQUE_VIOLATION
  );
}

/**
 * A keyed custody wallet create lost the race for its request id (migration
 * 0136): another attempt under the same key already recorded the wallet. The
 * losing insert can fail on either unique constraint: the request id's, or the
 * owner-and-wallet one when the provider deduped on the id and returned the
 * winner's own wallet. So the row is looked up by the request id instead of
 * judging the error by its constraint name.
 */
export async function isCustodyWalletRequestRecorded(
  db: DatabaseExecutor,
  error: unknown,
  requestId: string | null
): Promise<boolean> {
  if (requestId === null || !isPostgresUniqueViolation(error)) return false;
  const row = await db.queryOne<{ id: string }>(
    "SELECT id FROM custody_wallets WHERE idempotency_request_id = ?",
    [requestId]
  );
  return row !== null;
}

export function parsePostgresJson<T>(value: unknown): T {
  if (typeof value === "string") {
    return JSON.parse(value) as T;
  }
  return value as T;
}

export function parsePostgresJsonOr<T>(value: unknown, fallback: T): T {
  try {
    return parsePostgresJson<T>(value);
  } catch {
    return fallback;
  }
}

export function parseOptionalPostgresJson<T>(value: unknown): T | null {
  if (value === null || value === undefined) {
    return null;
  }
  return parsePostgresJson<T>(value);
}

export function parseOptionalPostgresJsonOr<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) {
    return fallback;
  }
  return parsePostgresJsonOr(value, fallback);
}

export function asPostgresJsonObject(value: unknown): Record<string, unknown> {
  if (!value) {
    return {};
  }
  return parsePostgresJson<Record<string, unknown>>(value);
}
