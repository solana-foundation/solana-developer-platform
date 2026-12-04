import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { DatabaseClient } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import { TenantScopeViolationError } from "@/lib/tenant-scope";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import { ACTIVE_PHASES_SQL } from "./custody-proposal-lifecycle";
import { FireblocksProposalsRepository } from "./fireblocks-proposals.repository";

/** A Fireblocks transfer an older revision recorded with no canonical proposal, still processing (alias `pt`). */
export const LEGACY_FIREBLOCKS_TRANSFER_PENDING_SQL = `pt.status = 'processing' AND pt.provider_data->'fireblocksTransfer' IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM custody_proposals cp WHERE cp.payment_transfer_id = pt.id)`;

/** A sign-only request an older revision wrote, unfinished and not yet adopted (alias `sp`). */
export const LEGACY_SIGNING_UNADOPTED_SQL = `sp.finished_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM custody_proposals cp WHERE cp.id = sp.id)`;

// Selection and metrics share this predicate: terminal rows and the other environment
// must never inflate a queue the worker cannot drain. No pending-age cutoff.
// Viewer claims only stamp the proposal, so failed provider reads must rotate by that
// clock too. Legacy poll facts remain readable while older revisions still serve.
const PENDING = `WITH pending AS (
  SELECT CASE WHEN cp.kind = 'transfer' THEN 'transfer' ELSE 'signing' END AS kind,
    CASE WHEN cp.kind = 'transfer' THEN cp.payment_transfer_id ELSE cp.id END AS id,
    cp.organization_id, cp.project_id,
    GREATEST(cp.updated_at, cp.last_polled_at, pt.updated_at) AS updated_at,
    cp.created_at, GREATEST(cp.last_polled_at, pt.provider_data->>'fireblocksLastPolledAt') AS last_polled_at
  FROM custody_proposals cp JOIN projects p ON p.id = cp.project_id
  LEFT JOIN payment_transfers pt ON pt.id = cp.payment_transfer_id
    AND pt.organization_id = cp.organization_id AND pt.project_id = cp.project_id
  WHERE p.environment = ? AND cp.provider = 'fireblocks' AND cp.status = 'active'
    AND cp.provider_phase IN (${ACTIVE_PHASES_SQL})
    AND (cp.kind = 'sign_only' OR pt.status = 'processing')
  UNION ALL
  SELECT 'transfer' AS kind, pt.id, pt.organization_id, pt.project_id, pt.updated_at,
    pt.created_at, pt.provider_data->>'fireblocksLastPolledAt' AS last_polled_at
  FROM payment_transfers pt JOIN projects p ON p.id = pt.project_id
  WHERE p.environment = ? AND ${LEGACY_FIREBLOCKS_TRANSFER_PENDING_SQL}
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

  /** Temporary discovery lane for rows still written by an older serving revision. */
  async adoptLegacySigning(environment: SdpEnvironment, limit: number): Promise<void> {
    this.assertSystem();
    const rows = await this.db.queryMany<{
      id: string;
      organization_id: string;
      project_id: string;
    }>(
      `SELECT sp.id, sp.organization_id, sp.project_id FROM fireblocks_signing_proposals sp
        JOIN projects p ON p.id = sp.project_id
        LEFT JOIN custody_proposals cp ON cp.id = sp.id
       WHERE p.environment = ? AND (sp.finished_at IS NULL OR cp.id IS NOT NULL)
         AND (cp.id IS NULL OR sp.updated_at > cp.updated_at)
       ORDER BY sp.updated_at, sp.id LIMIT ?`,
      [environment, limit]
    );
    for (const row of rows) {
      // One malformed row must not fail the tick: the rest of the queue still reconciles.
      try {
        await new FireblocksProposalsRepository(this.db, {
          organizationId: row.organization_id,
          projectId: row.project_id,
        }).get(row.id);
      } catch (error) {
        getLogger().warn(
          { proposalId: row.id, ...describeError(error) },
          "fireblocks_legacy_proposal_adoption_failed"
        );
      }
    }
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
      [environment, environment, limit]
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
      [environment, environment]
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
