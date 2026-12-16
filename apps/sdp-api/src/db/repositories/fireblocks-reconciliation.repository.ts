import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { DatabaseClient } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import { TenantScopeViolationError } from "@/lib/tenant-scope";
import { ACTIVE_PHASES_SQL } from "./custody-proposal-lifecycle";

// Selection and metrics share this predicate: terminal rows and the other environment
// must never inflate a queue the worker cannot drain. No pending-age cutoff.
// Viewer claims only stamp the proposal, so failed provider reads must rotate by that
// clock too. A poll clock that cannot release a throttle sorts last.
const PENDING = `WITH pending AS (
  SELECT CASE WHEN cp.kind = 'transfer' THEN 'transfer' ELSE 'signing' END AS kind,
    CASE WHEN cp.kind = 'transfer' THEN cp.payment_transfer_id ELSE cp.id END AS id,
    cp.organization_id, cp.project_id,
    CASE WHEN cp.last_polled_at IS NULL OR sdp_try_parse_timestamp(cp.last_polled_at) IS NOT NULL
      THEN GREATEST(sdp_try_parse_timestamp(cp.updated_at),
                    sdp_try_parse_timestamp(cp.last_polled_at),
                    sdp_try_parse_timestamp(pt.updated_at))
    END AS last_activity_at,
    sdp_try_parse_timestamp(cp.created_at) AS created_at,
    sdp_try_parse_timestamp(cp.last_polled_at) AS last_polled_at
  FROM custody_proposals cp JOIN projects p ON p.id = cp.project_id
  LEFT JOIN payment_transfers pt ON pt.id = cp.payment_transfer_id
    AND pt.organization_id = cp.organization_id AND pt.project_id = cp.project_id
  WHERE p.environment = ? AND (cp.provider = 'fireblocks' OR (cp.provider='privy' AND cp.kind='transfer')) AND cp.status = 'active'
    AND cp.provider_phase IN (${ACTIVE_PHASES_SQL})
    AND (cp.kind = 'sign_only' OR pt.status = 'processing')
)`;

export interface FireblocksReconciliationCandidate {
  kind: "transfer" | "signing";
  id: string;
  organization_id: string;
  project_id: string;
}

/** Cross-tenant queue, callable only by a named system workload. */
export class FireblocksReconciliationRepository {
  constructor(private readonly db: DatabaseClient) {}

  private assertSystem() {
    if (currentDatabaseIdentity()?.kind !== "system")
      throw new TenantScopeViolationError("Fireblocks reconciliation is system-only");
  }

  async list(
    environment: SdpEnvironment,
    limit: number
  ): Promise<FireblocksReconciliationCandidate[]> {
    this.assertSystem();
    return this.db.queryMany<FireblocksReconciliationCandidate>(
      `${PENDING}
      SELECT kind, id, organization_id, project_id FROM pending
      ORDER BY last_activity_at ASC NULLS LAST, id ASC, kind ASC LIMIT ?`,
      [environment, limit]
    );
  }

  async stats(environment: SdpEnvironment, now: number) {
    this.assertSystem();
    const row = await this.db.queryOne<{
      pending: number;
      transfers: number;
      signing: number;
      oldest_poll_ms: number | null;
    }>(
      `${PENDING}
      SELECT COUNT(*)::int AS pending, COUNT(*) FILTER (WHERE kind = 'transfer')::int AS transfers,
        COUNT(*) FILTER (WHERE kind = 'signing')::int AS signing,
        (EXTRACT(EPOCH FROM MIN(COALESCE(last_polled_at, created_at))) * 1000)::float8 AS oldest_poll_ms
      FROM pending`,
      [environment]
    );
    if (!row) throw new Error("Missing Fireblocks reconciliation aggregate");
    return {
      pending: row.pending,
      transfers: row.transfers,
      signing: row.signing,
      oldestUnpolledAgeMs: row.oldest_poll_ms === null ? 0 : Math.max(0, now - row.oldest_poll_ms),
    };
  }
}
