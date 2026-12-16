import type { PreparedStatement } from "@/db/client";
import { notFound } from "@/lib/errors";
import type { SigningProviderType } from "@/services/adapters/signing";

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

interface CustodyWalletFields {
  signingMode?: WalletSigningMode;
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
import type { CustodyWalletPurpose, WalletSigningMode } from "@sdp/types/custody";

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
  signing_mode: WalletSigningMode | null;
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
           SELECT ?, project.organization_id, project.id, ?, project.environment,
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
           w.purpose,w.signing_mode,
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
           w.purpose,w.signing_mode,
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

  // ═══════════════════════════════════════════════════════════════════════════
  // Row Mappers
  // ═══════════════════════════════════════════════════════════════════════════

  private mapWalletRow(row: CustodyWalletRow): ManagedCustodyWallet {
    return {
      id: row.id,
      walletId: row.wallet_id,
      publicKey: row.public_key,
      label: row.label,
      ...(row.signing_mode && { signingMode: row.signing_mode }),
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
