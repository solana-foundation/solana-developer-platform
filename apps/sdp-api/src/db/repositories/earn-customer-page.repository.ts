import { EARN_CUSTOMER_STATUSES, type EarnCustomerView } from "@sdp/types/earn-core";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import { internalError } from "@/lib/errors";
import {
  CUSTOMER_DEPOSIT_ROUTE_POSITION_SQL,
  customerHistoryRowsSql,
} from "./earn-customer-routes.repository";
import { pendingLedgerPositionsSql, VISIBLE_VAULT_POSITION_SQL } from "./earn-movements.repository";
import type { OperationScope } from "./operations.repository";

export interface EarnCustomerPageQuery {
  view: EarnCustomerView;
  strategy: { provider: string; providerReference: string } | null;
  search: string | null;
  ownerAddress: string | null;
  page: number;
  pageSize: number;
}

const earnCustomerPageRowSchema = z.object({
  total: z.number().int().nonnegative(),
  owner_address: z.string().nullable(),
  status: z.enum(EARN_CUSTOMER_STATUSES).nullable(),
});

function customerViewSql(view: EarnCustomerView) {
  switch (view) {
    case "active":
      return "customers.status = 'active'";
    case "closed":
      return "customers.status = 'closed'";
    case "all":
      return "TRUE";
    default: {
      const exhaustive: never = view;
      throw internalError(`Unhandled Earn customer view: ${String(exhaustive)}`);
    }
  }
}

function strategyRecordsSql(view: EarnCustomerView) {
  switch (view) {
    case "active":
      return "pending";
    case "closed":
    case "all":
      return "history";
    default: {
      const exhaustive: never = view;
      throw internalError(`Unhandled Earn customer view: ${String(exhaustive)}`);
    }
  }
}

export async function listEarnCustomerPage(
  db: DatabaseExecutor,
  scope: OperationScope,
  query: EarnCustomerPageQuery
) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  const ledger = [scope.organizationId, scope.environment];
  const history = customerHistoryRowsSql(scope, undefined);
  const filters = [customerViewSql(query.view)];
  const filterBinds: unknown[] = [];
  if (query.strategy) {
    filters.push(`customers.owner_address IN (
        SELECT owner_address FROM holdings WHERE provider = ? AND vault_address = ?
        UNION SELECT owner_address FROM ${strategyRecordsSql(query.view)}
               WHERE provider = ? AND vault_address = ?)`);
    const { provider, providerReference } = query.strategy;
    filterBinds.push(provider, providerReference, provider, providerReference);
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
  const rows = await db.queryMany(
    `WITH history AS (${history.sql}),
    open_tracked AS (
      SELECT owner_address, provider, vault_address, token_mint, share_mint,
             sdp_parse_timestamp(created_at) AS opened_at
        FROM earn_positions
       WHERE organization_id = ? AND project_id = ? AND environment = ?
         AND owner_address IS NOT NULL AND ${VISIBLE_VAULT_POSITION_SQL}
         AND ${CUSTOMER_DEPOSIT_ROUTE_POSITION_SQL}
    ), holdings AS (
      SELECT owner_address, provider, vault_address, opened_at FROM open_tracked
      UNION ALL
      SELECT r.owner_address, r.provider, r.vault_address, r.prepared_at
        FROM earn_customer_routes r
       WHERE r.organization_id = ? AND r.project_id = ? AND r.environment = ? AND r.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM open_tracked t
                          WHERE t.owner_address = r.owner_address AND t.provider = r.provider
                            AND t.vault_address = r.vault_address AND t.token_mint = r.token_mint
                            AND t.share_mint = r.share_mint)
    ), pending AS (
      SELECT DISTINCT history.owner_address, history.provider, history.vault_address FROM history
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
    ), selected AS (
      SELECT customers.owner_address, customers.status, customers.newest_holding_at
        FROM customers
        LEFT JOIN earn_customer_references ref
          ON ref.organization_id = ? AND ref.project_id = ? AND ref.environment = ?
         AND ref.status = 'active' AND ref.owner_address = customers.owner_address
       WHERE ${filters.join("\n         AND ")}
    ), page AS (
      SELECT * FROM selected
       ORDER BY newest_holding_at DESC NULLS LAST, owner_address
       LIMIT ? OFFSET ?
    )
    SELECT total.count::int AS total, page.owner_address, page.status
      FROM (SELECT count(*) FROM selected) total
      LEFT JOIN page ON true
     ORDER BY page.newest_holding_at DESC NULLS LAST, page.owner_address`,
    [
      ...history.binds,
      ...tenant,
      ...tenant,
      ...ledger,
      ...ledger,
      ...ledger,
      ...ledger,
      ...ledger,
      ...tenant,
      ...filterBinds,
      query.pageSize,
      (query.page - 1) * query.pageSize,
    ]
  );
  const parsed = rows.map((row) => earnCustomerPageRowSchema.parse(row));
  const [first] = parsed;
  if (!first) throw internalError("Earn customer page returned no total row");
  return {
    total: first.total,
    customers: parsed.flatMap((row) =>
      row.owner_address !== null && row.status !== null
        ? [{ ownerAddress: row.owner_address, status: row.status }]
        : []
    ),
  };
}
