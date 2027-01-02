import {
  EARN_CUSTOMER_STATUSES,
  EARN_CUSTOMER_VIEW_STATUSES,
  EARN_CUSTOMER_VIEWS,
  type EarnCustomerStatus,
  type EarnCustomerStrategyCount,
  type EarnCustomerView,
  earnCustomerStrategySchema,
} from "@sdp/types/earn-core";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { internalError } from "@/lib/errors";
import {
  CUSTOMER_DEPOSIT_ROUTE_POSITION_SQL,
  CUSTOMER_ROUTE_LABEL_SQL,
  customerHistoryRowsSql,
} from "./earn-customer-routes.repository";
import { pendingLedgerPositionsSql, VISIBLE_VAULT_POSITION_SQL } from "./earn-movements.repository";
import { earnTitleListReadSql } from "./earn-title-overrides";
import type { OperationScope } from "./operations.repository";

export interface EarnCustomerPageQuery {
  view: EarnCustomerView;
  strategy: { provider: string; providerReference: string } | null;
  search: string | null;
  ownerAddress: string | null;
  after: EarnCustomerPagePosition | null;
  limit: number;
}

export interface EarnCustomerPagePosition {
  newestHoldingAt: string;
  ownerAddress: string;
}

const earnCustomerPageRowSchema = z.object({
  total: z.number().int().nonnegative(),
  customer: z
    .object({
      ownerAddress: z.string(),
      status: z.enum(EARN_CUSTOMER_STATUSES),
      newestHoldingAt: z.string(),
      strategies: z.array(earnCustomerStrategySchema),
    })
    .nullable(),
});

const earnCustomerMembershipRowSchema = z.object({
  wallets: z.array(z.object({ owner_address: z.string(), status: z.enum(EARN_CUSTOMER_STATUSES) })),
  strategies: z.array(
    z.object({
      view: z.enum(EARN_CUSTOMER_VIEWS),
      provider: z.string(),
      vault_address: z.string(),
      label: z.string(),
      token_mints: z.array(z.string()),
      wallet_count: z.number().int().positive(),
    })
  ),
});

function customerViewSql(view: EarnCustomerView) {
  return `customers.status IN (${sqlLiteralList(EARN_CUSTOMER_VIEW_STATUSES[view])})`;
}

function strategyRecordsSql(view: EarnCustomerView) {
  switch (view) {
    case "active":
      return "SELECT owner_address, provider, vault_address, label, token_mint FROM pending";
    case "closed":
    case "all":
      return "SELECT owner_address, provider, vault_address, display_label, token_mint FROM history";
    default: {
      const exhaustive: never = view;
      throw internalError(`Unhandled Earn customer view: ${String(exhaustive)}`);
    }
  }
}

function viewStrategyWalletsSql(view: EarnCustomerView) {
  return `SELECT strategy_wallets.owner_address, strategy_wallets.provider,
           strategy_wallets.vault_address, strategy_wallets.label, strategy_wallets.token_mint
      FROM (SELECT owner_address, provider, vault_address, label, token_mint FROM holdings
            UNION ${strategyRecordsSql(view)}) strategy_wallets
      JOIN customers ON customers.owner_address = strategy_wallets.owner_address
     WHERE ${customerViewSql(view)}`;
}

function customerStatusSql(scope: OperationScope) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  const ledger = [scope.organizationId, scope.environment];
  const history = customerHistoryRowsSql(scope, undefined);
  const titles = earnTitleListReadSql("earn_positions");
  return {
    sql: `history AS (${history.sql}),
    open_tracked AS (
      SELECT earn_positions.owner_address, earn_positions.provider, earn_positions.vault_address,
             earn_positions.token_mint, earn_positions.share_mint, ${titles.title} AS label,
             sdp_parse_timestamp(earn_positions.created_at) AS opened_at
        FROM ${titles.from}
       WHERE earn_positions.organization_id = ? AND earn_positions.project_id = ?
         AND earn_positions.environment = ? AND earn_positions.owner_address IS NOT NULL
         AND ${VISIBLE_VAULT_POSITION_SQL}
         AND ${CUSTOMER_DEPOSIT_ROUTE_POSITION_SQL}
    ), holdings AS (
      SELECT owner_address, provider, vault_address, label, token_mint, opened_at FROM open_tracked
      UNION ALL
      SELECT r.owner_address, r.provider, r.vault_address, ${CUSTOMER_ROUTE_LABEL_SQL.label},
             r.token_mint, r.prepared_at
        FROM earn_customer_routes r
        ${CUSTOMER_ROUTE_LABEL_SQL.join}
       WHERE r.organization_id = ? AND r.project_id = ? AND r.environment = ? AND r.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM open_tracked t
                          WHERE t.owner_address = r.owner_address AND t.provider = r.provider
                            AND t.vault_address = r.vault_address AND t.token_mint = r.token_mint
                            AND t.share_mint = r.share_mint)
    ), pending AS (
      SELECT DISTINCT history.owner_address, history.provider, history.vault_address,
             history.display_label AS label, history.token_mint
        FROM history
        JOIN (${pendingLedgerPositionsSql("SELECT id FROM history WHERE tracked")}) ledger
          ON ledger.position_id = history.id
       WHERE history.tracked
    ), wallet_facts AS (
      SELECT owner_address, true AS holds, false AS pending, opened_at FROM holdings
      UNION ALL SELECT owner_address, false, true, NULL FROM pending
      UNION ALL
      SELECT history.owner_address, false, false,
             CASE WHEN history.tracked
                  THEN (SELECT sdp_parse_timestamp(p.created_at) FROM earn_positions p
                         WHERE p.id = history.id)
                  ELSE (SELECT r.prepared_at FROM earn_customer_routes r
                         WHERE r.build_id = history.id) END
        FROM history
    ), customers AS MATERIALIZED (
      SELECT owner_address,
             CASE WHEN bool_or(holds) OR bool_or(pending) THEN 'active' ELSE 'closed' END AS status,
             max(opened_at) AS newest_holding_at
        FROM wallet_facts
       GROUP BY owner_address
    )`,
    binds: [
      ...history.binds,
      ...tenant,
      ...tenant,
      ...ledger,
      ...ledger,
      ...ledger,
      ...ledger,
      ...ledger,
    ],
  };
}

export async function listEarnCustomerPage(
  db: DatabaseExecutor,
  scope: OperationScope,
  query: EarnCustomerPageQuery
) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  const statuses = customerStatusSql(scope);
  const filters = [customerViewSql(query.view)];
  const filterBinds: unknown[] = [];
  if (query.strategy) {
    filters.push(`customers.owner_address IN (
        SELECT owner_address FROM (${viewStrategyWalletsSql(query.view)}) members
         WHERE members.provider = ? AND members.vault_address = ?)`);
    filterBinds.push(query.strategy.provider, query.strategy.providerReference);
  }
  if (query.search !== null) {
    filters.push(`(strpos(lower(customers.owner_address), lower(?)) > 0
      OR strpos(lower(ref.external_id), lower(?)) > 0)`);
    filterBinds.push(query.search, query.search);
  }
  if (query.ownerAddress !== null) {
    filters.push("customers.owner_address = ?");
    filterBinds.push(query.ownerAddress);
  }
  const afterBinds = query.after
    ? [query.after.newestHoldingAt, query.after.newestHoldingAt, query.after.ownerAddress]
    : [];
  const rows = await db.queryMany(
    `WITH ${statuses.sql}, selected AS (
      SELECT customers.owner_address, customers.status, customers.newest_holding_at
        FROM customers
        LEFT JOIN earn_customer_references ref
          ON ref.organization_id = ? AND ref.project_id = ? AND ref.environment = ?
         AND ref.status = 'active' AND ref.owner_address = customers.owner_address
       WHERE ${filters.join("\n         AND ")}
    ), page AS (
      SELECT * FROM selected
       ${
         query.after
           ? `WHERE newest_holding_at < ?::timestamptz
          OR (newest_holding_at = ?::timestamptz AND owner_address > ?)`
           : ""
       }
       ORDER BY newest_holding_at DESC, owner_address
       LIMIT ?
    ), named AS (
      SELECT DISTINCT owner_address, provider, vault_address,
             min(label) OVER (PARTITION BY provider, vault_address) AS label
        FROM (${viewStrategyWalletsSql(query.view)}) members
    )
    SELECT total.count::int AS total,
           CASE WHEN page.owner_address IS NOT NULL THEN json_build_object(
             'ownerAddress', page.owner_address, 'status', page.status,
             'newestHoldingAt', to_char(page.newest_holding_at AT TIME ZONE 'UTC',
                                        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
             'strategies', (SELECT json_agg(json_build_object(
                                     'provider', named.provider,
                                     'providerReference', named.vault_address,
                                     'label', named.label)
                                     ORDER BY named.label, named.provider, named.vault_address)
                              FROM named WHERE named.owner_address = page.owner_address)
           ) END AS customer
      FROM (SELECT count(*) FROM selected) total
      LEFT JOIN page ON true
     ORDER BY page.newest_holding_at DESC, page.owner_address`,
    [...statuses.binds, ...tenant, ...filterBinds, ...afterBinds, query.limit + 1]
  );
  const parsed = rows.map((row) => earnCustomerPageRowSchema.parse(row));
  const [first] = parsed;
  if (!first) throw internalError("Earn customer page returned no total row");
  const found = parsed.flatMap(({ customer }) => (customer ? [customer] : []));
  const customers = found.slice(0, query.limit);
  const last = customers.at(-1);
  const next: EarnCustomerPagePosition | null =
    last && found.length > customers.length
      ? { newestHoldingAt: last.newestHoldingAt, ownerAddress: last.ownerAddress }
      : null;
  return { total: first.total, customers, next };
}

export interface EarnCustomerMembership {
  wallets: { ownerAddress: string; status: EarnCustomerStatus }[];
  strategies: Record<EarnCustomerView, EarnCustomerStrategyCount[]>;
}

export async function listEarnCustomerMembership(
  db: DatabaseExecutor,
  scope: OperationScope
): Promise<EarnCustomerMembership> {
  const statuses = customerStatusSql(scope);
  const counts = EARN_CUSTOMER_VIEWS.map(
    (view) => `SELECT ?::text AS view, provider, vault_address, min(label) AS label,
             array_agg(DISTINCT token_mint) AS token_mints,
             count(DISTINCT owner_address)::int AS wallet_count
        FROM (${viewStrategyWalletsSql(view)}) members
       GROUP BY provider, vault_address`
  );
  const row = await db.queryOne(
    `WITH ${statuses.sql}, strategy_counts AS (
      ${counts.join("\n      UNION ALL ")}
    )
    SELECT (SELECT COALESCE(json_agg(json_build_object('owner_address', owner_address,
                                                       'status', status)), '[]'::json)
              FROM customers) AS wallets,
           (SELECT COALESCE(json_agg(json_build_object(
                     'view', view, 'provider', provider, 'vault_address', vault_address,
                     'label', label, 'token_mints', token_mints, 'wallet_count', wallet_count)
                     ORDER BY view, provider, vault_address), '[]'::json)
              FROM strategy_counts) AS strategies`,
    [...statuses.binds, ...EARN_CUSTOMER_VIEWS]
  );
  if (!row) throw internalError("Earn customer membership returned no row");
  const parsed = earnCustomerMembershipRowSchema.parse(row);
  const strategies: EarnCustomerMembership["strategies"] = { active: [], closed: [], all: [] };
  for (const strategy of parsed.strategies) {
    const [tokenMint, ...others] = strategy.token_mints;
    if (tokenMint === undefined || others.length > 0)
      throw internalError(
        `Earn strategy ${strategy.provider}:${strategy.vault_address} counts ${strategy.token_mints.length} token mints`
      );
    strategies[strategy.view].push({
      provider: strategy.provider,
      providerReference: strategy.vault_address,
      label: strategy.label,
      tokenMint,
      walletCount: strategy.wallet_count,
    });
  }
  return {
    wallets: parsed.wallets.map((wallet) => ({
      ownerAddress: wallet.owner_address,
      status: wallet.status,
    })),
    strategies,
  };
}
