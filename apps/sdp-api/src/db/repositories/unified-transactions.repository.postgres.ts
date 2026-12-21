import { currentClusterScope } from "@sdp/rpc/scope";
import { utcTimestampSchema } from "@sdp/types/timestamps";
import {
  activityWalletSchema,
  UNIFIED_TRANSACTION_MODULES,
  type UnifiedTransactionModule,
  type UnifiedTransactionsTokenTotal,
} from "@sdp/types/unified-transactions";
import {
  type SolanaCluster,
  tokenFilterAliases,
  WELL_KNOWN_TOKENS,
  type WellKnownToken,
} from "@sdp/types/well-known-tokens";
import { z } from "zod";
import {
  appendStoredTimestampRange,
  buildInClause,
  escapeLikePattern,
  storedTimestampCursorUpperDay,
  storedTimestampPageWindowSql,
  storedTimestampWireRangeSql,
} from "@/db/postgres-utils";
import { badRequest } from "@/lib/errors";
import {
  decodeTimestampKeysetCursor,
  encodeTimestampKeysetCursor,
  type TimestampCursorOrder,
} from "@/lib/keyset-cursor";
import { unifiedTransactionSchema } from "@/routes/transactions/schemas";
import { earnTitleListReadSql } from "./earn-title-overrides";
import type {
  UnifiedTransactionsFilterInput,
  UnifiedTransactionsRepository,
  UnifiedTransactionsRepositoryDb,
} from "./unified-transactions.repository";

const UNIFIED_TRANSACTION_COLUMNS = `id, module, ledger_kind AS kind, module_id AS "moduleId", module_status AS "moduleStatus",
  status AS "status", organization_id AS "organizationId", project_id AS "projectId",
  custody_wallet_id AS "custodyWalletId", custody_wallet_label AS "custodyWalletLabel", token, amount, counterparty_id AS "counterpartyId", signature,
  created_at AS "rawCreatedAt", sdp_format_timestamp(sdp_try_parse_timestamp(created_at)) AS "createdAt"`;

// Use the same tenant and source evidence for the filter and the displayed owner.
const EARN_OWNER = "COALESCE(m.owner_address, p.owner_address)";
const EARN_CUSTODY = "COALESCE(m.custody_wallet_id, p.custody_wallet_id)";
function earnSourceSql(positions = "earn_positions") {
  return `FROM earn_movements m
  LEFT JOIN ${positions} p ON p.id = m.position_id
    AND p.organization_id = m.organization_id AND p.project_id = m.project_id
    AND p.environment = m.environment`;
}
const EARN_MATCH = `m.id = unified_transactions.module_id
  AND m.organization_id = unified_transactions.organization_id
  AND m.project_id IS NOT DISTINCT FROM unified_transactions.project_id`;

// A scalar projection keeps references out of pagination, counts and the public response.
// Never use a transfer's counterparty, a sponsor or an arbitrary wallet with the same address.
const activityDisplaySchema = activityWalletSchema.extend({ strategyName: z.string().optional() });

function activityDisplaySql(customers: boolean) {
  // Use the same retained title as Earn history, including closed positions.
  // Only Customers needs the title override join. Reuse the owner lookup.
  const { columns, from } = earnTitleListReadSql("earn_positions");
  const source = customers ? earnSourceSql(`(SELECT ${columns} FROM ${from})`) : earnSourceSql();
  const strategy = customers
    ? `, 'strategyName', CASE WHEN p.owner_address = ${EARN_OWNER} THEN NULLIF(btrim(p.display_label), '') END`
    : "";
  return `CASE WHEN custody_wallet_id IS NOT NULL THEN (
    SELECT jsonb_build_object('address', cw.public_key)
    FROM custody_wallets cw
    WHERE cw.id = unified_transactions.custody_wallet_id
      AND cw.organization_id = unified_transactions.organization_id
      AND cw.project_id = unified_transactions.project_id AND cw.public_key <> ''
  ) WHEN module = 'earn' THEN (
    SELECT jsonb_strip_nulls(jsonb_build_object('address', ${EARN_OWNER}, 'externalId', ref.external_id${strategy}))
    ${source}
    LEFT JOIN earn_customer_references ref ON ref.organization_id = m.organization_id
      AND ref.project_id = m.project_id AND ref.environment = m.environment
      AND ref.owner_address = ${EARN_OWNER}
    WHERE ${EARN_MATCH} AND ${EARN_CUSTODY} IS NULL AND ${EARN_OWNER} <> ''
  ) END AS "activityDisplay"`;
}

const CREATED_INSTANT = "sdp_try_parse_timestamp(created_at)";

const cursorValueSchema = z.object({
  createdAt: z.string(),
  module: z.enum(UNIFIED_TRANSACTION_MODULES),
});

interface TransactionCursor {
  createdAt: string;
  module: UnifiedTransactionModule;
  id: string;
  order: TimestampCursorOrder;
}

function parseCursor(cursor: string): TransactionCursor {
  const envelope = decodeTimestampKeysetCursor(cursor);
  const value =
    envelope === null ? null : cursorValueSchema.safeParse(readJsonOrNull(envelope.value));
  if (envelope === null || value === null || !value.success) {
    throw badRequest("Invalid transaction cursor");
  }
  if (envelope.order === "instant" && !utcTimestampSchema.safeParse(value.data.createdAt).success) {
    throw badRequest("Invalid transaction cursor");
  }
  return { ...value.data, id: envelope.id, order: envelope.order };
}

function appendCursorClauses(cursor: TransactionCursor, clauses: string[], values: unknown[]) {
  if (cursor.order === "legacy") {
    clauses.push("(created_at, module, id) < (?, ?, ?)");
  } else {
    clauses.push(`(${CREATED_INSTANT}, module, id) < (sdp_parse_timestamp(?), ?, ?)`);
  }
  values.push(cursor.createdAt, cursor.module, cursor.id);
  if (cursor.order === "instant") {
    const rawUpperDay = storedTimestampCursorUpperDay(cursor.createdAt);
    if (rawUpperDay !== undefined) {
      clauses.push("created_at < ?");
      values.push(rawUpperDay);
    }
  }
}

function readJsonOrNull(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * The rows the caller may see: its permitted modules, the Payments kinds it
 * may read, and no ramp transfer of a provider the release channel leaves out.
 */
function permittedRowClauses(input: UnifiedTransactionsFilterInput): {
  clauses: string[];
  values: unknown[];
} {
  const clauses = [`module IN (${buildInClause(input.modules.length)})`];
  const values: unknown[] = [...input.modules];
  if (input.modules.includes("payments")) {
    clauses.push(
      `(module <> 'payments' OR ledger_kind IN (${buildInClause(input.paymentKinds.length)}))`
    );
    values.push(...input.paymentKinds);
  }
  if (input.excludedRampProviders.length > 0) {
    clauses.push(
      `NOT (module = 'payments' AND EXISTS (SELECT 1 FROM payment_transfers pt WHERE pt.id = unified_transactions.module_id AND pt.provider IN (${buildInClause(input.excludedRampProviders.length)})))`
    );
    values.push(...input.excludedRampProviders);
  }
  return { clauses, values };
}

/** The rows a list or a summary covers: the organization, what the caller may see, its filters. */
function filterClauses(input: UnifiedTransactionsFilterInput): {
  clauses: string[];
  values: unknown[];
} {
  const clauses = ["organization_id = ?"];
  const values: unknown[] = [input.organizationId];
  const permitted = permittedRowClauses(input);
  clauses.push(...permitted.clauses);
  values.push(...permitted.values);
  if (input.projectId !== null) {
    clauses.push("project_id = ?");
    values.push(input.projectId);
  }
  // The signer of a vault movement owns the assets. A legacy movement can
  // inherit ownership only from the same project's position. Unattributed
  // Earn rows remain in All. Non-Earn sources record project activity.
  if (input.scope === "organization" || input.scope === "customers") {
    const customer = input.scope === "customers";
    clauses.push(`(module ${customer ? "= 'earn' AND" : "<> 'earn' OR"} EXISTS (
      SELECT 1 ${earnSourceSql()} WHERE ${EARN_MATCH}
        AND ${customer ? EARN_OWNER : EARN_CUSTODY} IS NOT NULL
        AND ${customer ? EARN_CUSTODY : EARN_OWNER} IS NULL
    ))`);
  }
  const equalFilters = [
    ["module", input.module],
    // `kind` is what the previous API revision parses; this one reads `ledger_kind` (0319).
    ["ledger_kind", input.kind],
    ["status", input.status],
    ["counterparty_id", input.counterpartyId],
  ] as const;
  for (const [column, value] of equalFilters) {
    if (value !== undefined) {
      clauses.push(`${column} = ?`);
      values.push(value);
    }
  }
  if (input.custodyWalletId !== undefined) {
    // A Payments row names the wallet by address too: a movement recorded through a twin
    // wallet at the same address, a move from another of the project's wallets (recorded by the
    // receiving one), or a payment SDP sent into this wallet from another.
    clauses.push(`(custody_wallet_id = ?
      OR (module = 'payments' AND EXISTS (
            SELECT 1 FROM payment_transfers pt
              JOIN custody_wallets me ON me.id = ?
               AND me.organization_id = pt.organization_id AND me.project_id = pt.project_id
             WHERE pt.id = unified_transactions.module_id
               AND me.public_key IN (pt.source_address, pt.destination_address))))`);
    values.push(input.custodyWalletId, input.custodyWalletId);
  }
  if (input.token !== undefined) {
    const aliases = tokenFilterAliases(input.token);
    clauses.push(`token IN (${buildInClause(aliases.length)})`);
    values.push(...aliases);
  }
  appendStoredTimestampRange(
    "created_at",
    { from: input.createdAtFrom, to: input.createdAtTo },
    clauses,
    values
  );
  // Skip unreadable dates and instants outside the API year range.
  clauses.push(storedTimestampWireRangeSql("created_at"));
  return { clauses, values };
}

/** A stored amount the summary can add: a plain non-negative decimal, with its token known. */
const ADDABLE_AMOUNT = "(token IS NOT NULL AND amount ~ '^[0-9]+([.][0-9]+)?$')";

const summaryRowSchema = z.object({
  token: z.string().nullable(),
  amount: z.string().nullable(),
  counted: z.coerce.number().int(),
  added: z.coerce.number().int(),
});

export function createPostgresUnifiedTransactionsRepository(
  db: UnifiedTransactionsRepositoryDb
): UnifiedTransactionsRepository {
  return {
    async list(input) {
      const { clauses, values } = filterClauses(input);
      if (input.search !== undefined) {
        // Prefix match, not contains: every searchable column is an
        // identifier pasted from its start. This is still a scan — the
        // underlying tables carry no ILIKE-compatible indexes on these
        // columns — but a prefix comparison rejects rows on the first bytes
        // instead of substring-searching every value, and it removes the
        // guaranteed worst case a leading wildcard forces. The metered quota
        // on the route is what actually bounds the spend.
        const pattern = `${escapeLikePattern(input.search)}%`;
        clauses.push(
          "(id ILIKE ? ESCAPE '\\' OR module_id ILIKE ? ESCAPE '\\' OR signature ILIKE ? ESCAPE '\\')"
        );
        values.push(pattern, pattern, pattern);
      }
      const cursor = input.cursor === undefined ? null : parseCursor(input.cursor);
      const order = cursor?.order ?? "instant";
      const orderKey = order === "legacy" ? "created_at" : CREATED_INSTANT;
      // Old cursors finish the walk in the original order because a different
      // order can place previously returned rows after their cursor.
      if (cursor !== null) {
        appendCursorClauses(cursor, clauses, values);
      }
      const where = clauses.join(" AND ");
      const fetchLimit = input.limit + 1;
      const window = order === "instant" ? storedTimestampPageWindowSql("created_at", where) : "";
      const identity =
        input.includeWalletIdentity && input.projectId !== null
          ? `, ${activityDisplaySql(input.scope === "customers")}`
          : "";
      const statement = `SELECT ${UNIFIED_TRANSACTION_COLUMNS}${identity} FROM unified_transactions
        WHERE ${where} ${window} ORDER BY ${orderKey} DESC, module DESC, id DESC LIMIT ?`;
      const result =
        order === "legacy"
          ? await db.queryMany(statement, [...values, fetchLimit])
          : await db.transaction(async (tx) => {
              // The seed and final scan each expand the union view. For these
              // short indexed pages the JIT compile cost dominates execution.
              await tx.execute("SET LOCAL jit = off");
              return tx.queryMany(statement, [...values, ...values, fetchLimit, fetchLimit]);
            });
      const page = result.slice(0, input.limit);
      const rows = page.map((row) => {
        const transaction = unifiedTransactionSchema.parse(row);
        if (identity && row.activityDisplay != null) {
          const { strategyName, ...activityWallet } = activityDisplaySchema.parse(
            row.activityDisplay
          );
          return { ...transaction, activityWallet, ...(strategyName && { strategyName }) };
        }
        return transaction;
      });
      if (result.length <= input.limit) {
        return { rows, nextCursor: null };
      }
      const last = rows[input.limit - 1];
      const orderedCreatedAt =
        order === "legacy" ? z.string().parse(page[input.limit - 1].rawCreatedAt) : last.createdAt;
      return {
        rows,
        nextCursor: encodeTimestampKeysetCursor(
          JSON.stringify({ createdAt: orderedCreatedAt, module: last.module }),
          last.id,
          order
        ),
      };
    },

    async summarize(input) {
      const { clauses, values } = filterClauses(input);
      // The request's cluster: a well-known token stored by name counts under its mint here.
      const aliases = legacyTokenNames(currentClusterScope().cluster);
      // CASE, not a FILTER clause, so an amount that is not a decimal is never cast. A row that
      // stored a well-known token by its key or symbol (`SOL`) counts under the mint, so one
      // asset is one total.
      // Grouped by the stored token first, then the few groups mapped, so the names never
      // join the rows.
      const statement = `SELECT COALESCE(legacy.legacy_mint, grouped.token) AS token,
          trim_scale(SUM(grouped.amount))::text AS amount,
          SUM(grouped.counted) AS counted,
          SUM(grouped.added) AS added
        FROM (
          SELECT token,
                 SUM(CASE WHEN ${ADDABLE_AMOUNT} THEN amount::numeric END) AS amount,
                 COUNT(*) AS counted,
                 COUNT(*) FILTER (WHERE ${ADDABLE_AMOUNT}) AS added
            FROM unified_transactions WHERE ${clauses.join(" AND ")}
           GROUP BY token
        ) grouped
        LEFT JOIN (VALUES ${aliases.map(() => "(?, ?)").join(", ")})
          AS legacy(legacy_name, legacy_mint) ON legacy.legacy_name = grouped.token
        GROUP BY 1 ORDER BY 1 NULLS LAST`;
      const result = await db.transaction(async (tx) => {
        // As for a list page: the union view's JIT compile costs more than a bounded range reads.
        await tx.execute("SET LOCAL jit = off");
        return tx.queryMany(statement, [...values, ...aliases.flat()]);
      });
      const rows = result.map((row) => summaryRowSchema.parse(row));
      const totals: UnifiedTransactionsTokenTotal[] = [];
      let transactionCount = 0;
      let withoutAmountCount = 0;
      for (const row of rows) {
        transactionCount += row.counted;
        withoutAmountCount += row.counted - row.added;
        if (row.token !== null && row.amount !== null && row.added > 0) {
          totals.push({ token: row.token, amount: row.amount, transactionCount: row.added });
        }
      }
      return { totals, transactionCount, withoutAmountCount };
    },
  };
}

/**
 * Each name a ledger row may have stored a well-known token under instead of its mint (the
 * catalogue key and the symbol, as `tokenFilterAliases` expands them), with the cluster's mint.
 */
function legacyTokenNames(cluster: SolanaCluster): [string, string][] {
  const names = new Map<string, string>();
  const catalogue: Readonly<Record<string, WellKnownToken>> = WELL_KNOWN_TOKENS;
  for (const [key, entry] of Object.entries(catalogue)) {
    const mint = entry.mints[cluster];
    if (mint === undefined) continue;
    for (const name of [key, entry.symbol]) {
      if (name !== mint.address) names.set(name, mint.address);
    }
  }
  return [...names];
}
