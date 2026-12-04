import type { PreparedStatement } from "@/db/client";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import { conflict, notFound } from "@/lib/errors";
import type { SigningProviderType } from "@/services/adapters/signing";

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

interface CustodyWalletFields {
  id: string;
  walletId: string;
  publicKey: string;
  label: string | null;
  purpose: WalletPurpose | null;
  status: "active" | "inactive";
  createdAt: string;
}

/** A custody wallet: BYOK when it names a Connection, Managed when it does not. */
export type CustodyWallet = CustodyWalletFields & { custodyConnectionId?: string };

export type ManagedCustodyWallet = CustodyWalletFields;

/** The organization, project and provider a Managed wallet row carries (migration 0251). */
export interface ManagedWalletScope {
  organizationId: string;
  projectId: string;
  provider: SigningProviderType;
}

export interface CustodyWalletLookup extends ManagedCustodyWallet {
  provider: SigningProviderType;
  projectId: string | null;
}

/**
 * Aliased rather than restated. This was a second copy of the same union, and a
 * purpose added to one of them silently failed to typecheck against the other —
 * which is what a duplicated union is for.
 */
import type { CustodyWalletPurpose } from "@sdp/types/custody";

export type WalletPurpose = CustodyWalletPurpose;

/**
 * A keyed wallet create's recovery point (HOO-1918, migration 0136): the
 * request id derived from its Idempotency-Key and the request's fingerprint.
 */
export interface CustodyWalletIdempotency {
  requestId: string;
  fingerprint: string;
}

export interface CreateWalletParams {
  walletId: string;
  publicKey: string;
  label?: string;
  purpose: WalletPurpose;
  idempotency?: CustodyWalletIdempotency | null;
}

// Database row types (snake_case)
interface CustodyWalletRow {
  id: string;
  wallet_id: string;
  public_key: string;
  label: string | null;
  purpose: string | null;
  status: string;
  created_at: string;
  updated_at: string | null;
}

interface CustodyWalletLookupRow extends CustodyWalletRow {
  provider: string;
  project_id: string | null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Custody Config Store Implementation
// ═══════════════════════════════════════════════════════════════════════════

export class CustodyConfigStore {
  constructor(private db: DatabaseClient) {}

  // ═══════════════════════════════════════════════════════════════════════════
  // Wallet Management
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Record a Managed wallet. Its environment is its project's: a project in another organization
   * matches nothing, and the insert then records no row and answers 404.
   */
  async createWallet(
    scope: ManagedWalletScope,
    params: CreateWalletParams
  ): Promise<ManagedCustodyWallet> {
    const id = `cwlt_${crypto.randomUUID()}`;

    const statements: PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO custody_wallets (
             id,
             custody_config_id,
             organization_id,
             project_id,
             provider,
             environment,
             wallet_id,
             public_key,
             label,
             purpose,
             status,
             idempotency_request_id,
             idempotency_fingerprint,
             updated_at
           )
           SELECT ?, NULL, project.organization_id, project.id, ?, project.environment,
                  ?, ?, ?, ?, 'active', ?, ?, STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
             FROM projects project
            WHERE project.id = ? AND project.organization_id = ?`
        )
        .bind(
          id,
          scope.provider,
          params.walletId,
          params.publicKey,
          params.label ?? null,
          params.purpose,
          params.idempotency?.requestId ?? null,
          params.idempotency?.fingerprint ?? null,
          scope.projectId,
          scope.organizationId
        ),
    ];

    await this.db.batch(statements);

    const row = await this.db
      .prepare("SELECT * FROM custody_wallets WHERE id = ?")
      .bind(id)
      .first<CustodyWalletRow>();

    if (!row) {
      throw notFound("Project");
    }

    return this.mapWalletRow(row);
  }

  /**
   * Get the project's active Managed wallets for a provider, oldest first with ID as a tie-break.
   */
  async getWallets(scope: ManagedWalletScope): Promise<ManagedCustodyWallet[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM custody_wallets
         WHERE organization_id = ? AND project_id = ? AND provider = ?
           AND custody_connection_id IS NULL
           AND status = 'active'
         ORDER BY created_at ASC, id ASC`
      )
      .bind(scope.organizationId, scope.projectId, scope.provider)
      .all<CustodyWalletRow>();

    return results.map(this.mapWalletRow);
  }

  /**
   * Find a single active Managed wallet in the project by identifier
   * (wallet_id or custody_wallets.id).
   */
  async findActiveWalletByIdentifier(
    orgId: string,
    projectId: string,
    walletIdentifier: string
  ): Promise<CustodyWalletLookup | null> {
    const rows = await this.queryActiveWalletsByIdentifier(orgId, projectId, walletIdentifier, 1);
    return rows.length === 1 ? this.mapWalletLookupRow(rows[0]) : null;
  }

  /**
   * Find an active wallet only when its identifier resolves to one custody row in the project.
   *
   * @param orgId - The organization that owns the wallet.
   * @param projectId - The project whose Managed wallets are eligible.
   * @param walletIdentifier - A provider wallet ID or custody-wallet row ID.
   * @returns The unique active wallet, or null when zero or multiple rows match.
   */
  async findUniqueActiveWalletByIdentifier(
    orgId: string,
    projectId: string,
    walletIdentifier: string
  ): Promise<CustodyWalletLookup | null> {
    const rows = await this.queryActiveWalletsByIdentifier(orgId, projectId, walletIdentifier, 2);
    return rows.length === 1 ? this.mapWalletLookupRow(rows[0]) : null;
  }

  /**
   * Query the project's active Managed wallets matching an identifier, newest
   * wallet first with ID as a tie-break.
   *
   * @param orgId - The organization that owns the wallet.
   * @param projectId - The project whose Managed wallets are eligible.
   * @param walletIdentifier - A provider wallet ID or custody-wallet row ID.
   * @param limit - The maximum number of rows to return.
   * @returns The matching wallet lookup rows.
   */
  private async queryActiveWalletsByIdentifier(
    orgId: string,
    projectId: string,
    walletIdentifier: string,
    limit: number
  ): Promise<CustodyWalletLookupRow[]> {
    const rows = await this.db
      .prepare(
        `SELECT
           w.id,
           w.wallet_id,
           w.public_key,
           w.label,
           w.purpose,
           w.status,
           w.created_at,
           w.updated_at,
           w.provider,
           w.project_id
         FROM custody_wallets w
         WHERE w.organization_id = ?
           AND w.project_id = ?
           AND w.custody_connection_id IS NULL
           AND w.status = 'active'
           AND (w.wallet_id = ? OR w.id = ?)
         ORDER BY w.created_at DESC, w.id DESC
         LIMIT ?`
      )
      .bind(orgId, projectId, walletIdentifier, walletIdentifier, limit)
      .all<CustodyWalletLookupRow>();
    return rows.results;
  }

  /**
   * Find a single active connection-owned (BYOK) wallet by public key under
   * one of the organization's active project connections. Managed lookups
   * filter on a NULL Connection, so they never see these. Mirrors
   * {@link findActiveWalletByPublicKey}'s organization, project and
   * active-state checks on the connection side.
   */
  async findActiveConnectionWalletByPublicKey(
    orgId: string,
    projectId: string,
    publicKey: string
  ): Promise<{ id: string; custodyConnectionId: string } | null> {
    const row = await this.db
      .prepare(
        `SELECT w.id, w.custody_connection_id
         FROM custody_wallets w
         JOIN custody_connections c ON c.id = w.custody_connection_id
         WHERE c.organization_id = ?
           AND c.project_id = ?
           AND c.status = 'active'
           AND w.status = 'active'
           AND w.public_key = ?
         ORDER BY c.updated_at DESC, c.id DESC
         LIMIT 1`
      )
      .bind(orgId, projectId, publicKey)
      .first<{ id: string; custody_connection_id: string }>();

    return row ? { id: row.id, custodyConnectionId: row.custody_connection_id } : null;
  }

  /**
   * Find a single active Managed wallet in the project by public key. Several
   * active records can hold one key (HOO-2099): the named record comes first,
   * then the record the named Rings wallet links to, then any record a Rings
   * wallet in the project links to, then the newest wallet, so the record
   * signed with is the one the caller's wallet scope was checked on.
   */
  async findActiveWalletByPublicKey(
    orgId: string,
    projectId: string,
    publicKey: string,
    prefer: { custodyWalletId: string | null; ringsWalletId: string | null } = {
      custodyWalletId: null,
      ringsWalletId: null,
    }
  ): Promise<CustodyWalletLookup | null> {
    const row = await this.db
      .prepare(
        `SELECT
           w.id,
           w.wallet_id,
           w.public_key,
           w.label,
           w.purpose,
           w.status,
           w.created_at,
           w.updated_at,
           w.provider,
           w.project_id
         FROM custody_wallets w
         WHERE w.organization_id = ?
           AND w.project_id = ?
           AND w.custody_connection_id IS NULL
           AND w.status = 'active'
           AND w.public_key = ?
         ORDER BY (w.id = ?::text) IS TRUE DESC,
                  EXISTS (
                    SELECT 1 FROM helius_rings_wallets r
                     WHERE r.id = ?::text
                       AND r.custody_wallet_id = w.id
                       AND r.organization_id = w.organization_id
                       AND r.project_id = w.project_id
                  ) DESC,
                  EXISTS (
                    SELECT 1 FROM helius_rings_wallets r
                     WHERE r.custody_wallet_id = w.id
                       AND r.organization_id = w.organization_id
                       AND r.project_id = w.project_id
                  ) DESC,
                  w.created_at DESC, w.id DESC
         LIMIT 1`
      )
      .bind(orgId, projectId, publicKey, prefer.custodyWalletId, prefer.ringsWalletId)
      .first<CustodyWalletLookupRow>();

    return row ? this.mapWalletLookupRow(row) : null;
  }

  /**
   * Deactivate one of the project's active Managed wallets for a provider.
   */
  async deactivateWallet(scope: ManagedWalletScope, walletId: string): Promise<void> {
    const existing = await this.db
      .prepare(
        `SELECT id
         FROM custody_wallets
         WHERE organization_id = ? AND project_id = ? AND provider = ?
           AND custody_connection_id IS NULL
           AND wallet_id = ? AND status = 'active'
         LIMIT 1`
      )
      .bind(scope.organizationId, scope.projectId, scope.provider, walletId)
      .first<{ id: string }>();

    if (!existing) {
      throw notFound("Custody wallet");
    }

    await this.assertNotLoadBearingDvpAuthority(existing.id);

    // Only the caller whose update moves the row off active goes on to the provider delete.
    const deactivated = await this.db
      .prepare(
        `UPDATE custody_wallets
         SET status = 'inactive', updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ? AND status = 'active'
         RETURNING id`
      )
      .bind(existing.id)
      .first<{ id: string }>();

    if (!deactivated) {
      throw notFound("Custody wallet");
    }
  }

  /**
   * Refuses to deactivate a settlement authority that open trades depend on.
   *
   * The authority is a PDA seed on every trade created under it, so it cannot
   * be swapped after the fact: deactivating one with open trades makes each of
   * them permanently unsettleable and unrefundable BY ANYONE, including the
   * counterparty who has already paid into an escrow. Nothing recovers that.
   *
   * Only trades that are still open block it. Once they are all closed the
   * wallet is ordinary again and this stops caring.
   */
  private async assertNotLoadBearingDvpAuthority(custodyWalletId: string): Promise<void> {
    const blocking = await this.db
      .prepare(
        `SELECT COUNT(*) AS open_trades
           FROM dvp_settlement_wallets s
           JOIN dvp_trades t
             ON t.project_id = s.project_id
            AND t.status IN ('creating', 'created', 'partially_funded', 'funded', 'expired')
          WHERE s.custody_wallet_id = ?`
      )
      .bind(custodyWalletId)
      .first<{ open_trades: number | string }>();

    const openTrades = Number(blocking?.open_trades ?? 0);
    if (openTrades > 0) {
      throw conflict(
        `This wallet is the DvP settlement authority for ${openTrades} open trade(s). It is part of each trade's on-chain address, so deactivating it would leave them permanently unsettleable — settle or cancel them first.`
      );
    }
  }

  /**
   * Reactivate the wallet record a failed external delete just deactivated,
   * named by its row id so no other inactive record for the same provider
   * wallet comes back. A Managed wallet that became active under the same
   * provider wallet id in the meantime holds that id (unique index from
   * migration 0251), so the record stays inactive and this answers 409.
   */
  async reactivateWallet(scope: ManagedWalletScope, custodyWalletId: string): Promise<void> {
    try {
      await this.db
        .prepare(
          `UPDATE custody_wallets
           SET status = 'active', updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE id = ? AND organization_id = ? AND project_id = ? AND provider = ?
             AND custody_connection_id IS NULL
             AND status = 'inactive'`
        )
        .bind(custodyWalletId, scope.organizationId, scope.projectId, scope.provider)
        .run();
    } catch (error) {
      if (isPostgresUniqueViolation(error)) {
        throw conflict("Another active custody wallet holds this provider wallet");
      }
      throw error;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Row Mappers
  // ═══════════════════════════════════════════════════════════════════════════

  private mapWalletRow(row: CustodyWalletRow): ManagedCustodyWallet {
    return {
      id: row.id,
      walletId: row.wallet_id,
      publicKey: row.public_key,
      label: row.label,
      purpose: row.purpose as WalletPurpose | null,
      status: row.status as "active" | "inactive",
      createdAt: row.created_at,
    };
  }

  private mapWalletLookupRow(row: CustodyWalletLookupRow): CustodyWalletLookup {
    return {
      ...this.mapWalletRow(row),
      provider: row.provider as SigningProviderType,
      projectId: row.project_id,
    };
  }
}
