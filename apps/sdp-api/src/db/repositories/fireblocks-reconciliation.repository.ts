import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { DatabaseClient } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import { TenantScopeViolationError } from "@/lib/tenant-scope";
import { ACTIVE_PHASES_SQL } from "./custody-proposal-lifecycle";

// Selection and metrics share this predicate: terminal rows and the other environment
// must never inflate a queue the worker cannot drain. No pending-age cutoff.
// Viewer claims only stamp the proposal, so failed provider reads must rotate by that
// clock too.
const PENDING = `WITH pending AS (
  SELECT CASE WHEN cp.kind = 'transfer' THEN 'transfer' ELSE 'signing' END AS kind,
    CASE WHEN cp.kind = 'transfer' THEN cp.payment_transfer_id ELSE cp.id END AS id,
    cp.organization_id, cp.project_id,
    GREATEST(cp.updated_at, cp.last_polled_at, pt.updated_at) AS updated_at,
    cp.created_at, cp.last_polled_at
  FROM custody_proposals cp JOIN projects p ON p.id = cp.project_id
  LEFT JOIN payment_transfers pt ON pt.id = cp.payment_transfer_id
    AND pt.organization_id = cp.organization_id AND pt.project_id = cp.project_id
  WHERE p.environment = ? AND cp.provider = 'fireblocks' AND cp.status = 'active'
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
      ORDER BY updated_at ASC, id ASC, kind ASC LIMIT ?`,
      [environment, limit]
    );
  }

  async stats(environment: SdpEnvironment, now: number) {
    this.assertSystem();
    const row = await this.db.queryOne<{
      pending: number;
      transfers: number;
      signing: number;
      oldest_poll: string | null;
    }>(
      `${PENDING}
      SELECT COUNT(*)::int AS pending, COUNT(*) FILTER (WHERE kind = 'transfer')::int AS transfers,
        COUNT(*) FILTER (WHERE kind = 'signing')::int AS signing,
        MIN(COALESCE(last_polled_at, created_at)) AS oldest_poll FROM pending`,
      [environment]
    );
    if (!row) throw new Error("Missing Fireblocks reconciliation aggregate");
    return {
      pending: row.pending,
      transfers: row.transfers,
      signing: row.signing,
      oldestUnpolledAgeMs:
        row.oldest_poll === null ? 0 : Math.max(0, now - Date.parse(row.oldest_poll)),
    };
  }
}
