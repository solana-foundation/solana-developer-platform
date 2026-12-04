import type { CustodyConfigStatus } from "@sdp/types/custody";
import type { DatabaseExecutor, PreparedStatement } from "@/db/client";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import { conflict } from "@/lib/errors";
import type { SigningConfigRecord, SigningProviderType } from "@/services/adapters/signing";
import type { SigningConfigStore } from "@/services/custody/signing.service";
import { type CustodyCipher, createCustodyCipher } from "@/services/custody-cipher/cipher-router";
import type { Env } from "@/types/env";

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

export type CustodyWallet = CustodyWalletFields &
  (
    | { custodyConfigId: string; custodyConnectionId?: never }
    | { custodyConfigId?: never; custodyConnectionId: string }
  );

export interface CustodyConfigWallet extends CustodyWalletFields {
  custodyConfigId: string;
}

/** The organization, project and provider a Managed wallet row carries (migration 0251). */
export interface ManagedWalletScope {
  organizationId: string;
  projectId: string;
  provider: SigningProviderType;
}

export interface CustodyWalletLookup extends CustodyConfigWallet {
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

export type DeactivateWalletResult = "deactivated" | "wallet_not_found" | "last_wallet";

// Database row types (snake_case)
interface CustodyConfigRow {
  id: string;
  organization_id: string;
  project_id: string;
  provider: string;
  config_encrypted: string;
  encryption_version: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface CustodyWalletRow {
  id: string;
  custody_config_id: string;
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

export type SavedProviderConfig = { configId: string; inserted: boolean };

/**
 * Runs a config write inside the transaction that records it, so the row and
 * its audit entry commit together or not at all.
 */
export type ProviderConfigRecorder = (
  save: (tx: DatabaseExecutor) => Promise<SavedProviderConfig>
) => Promise<SavedProviderConfig>;

export class CustodyConfigStore implements SigningConfigStore {
  private custodyCipher: CustodyCipher | null = null;

  constructor(
    private db: DatabaseClient,
    private env: Env
  ) {}

  /**
   * List active custody configs for a project.
   */
  async listActive(orgId: string, projectId: string): Promise<SigningConfigRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, organization_id, project_id, provider, config_encrypted, encryption_version, status, created_at, updated_at
         FROM custody_configs
         WHERE organization_id = ? AND project_id = ? AND status = 'active'
         ORDER BY updated_at DESC, id DESC`
      )
      .bind(orgId, projectId)
      .all<CustodyConfigRow>();

    return results.map((row) => this.mapConfigRow(row));
  }

  /**
   * Find the project's active config for a provider.
   */
  async findActiveByProvider(
    orgId: string,
    projectId: string,
    provider: SigningProviderType
  ): Promise<SigningConfigRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, organization_id, project_id, provider, config_encrypted, encryption_version, status, created_at, updated_at
         FROM custody_configs
         WHERE organization_id = ? AND project_id = ? AND provider = ? AND status = 'active'
         LIMIT 1`
      )
      .bind(orgId, projectId, provider)
      .first<CustodyConfigRow>();

    return row ? this.mapConfigRow(row) : null;
  }

  /**
   * Get a custody config by ID.
   */
  async getById(configId: string): Promise<SigningConfigRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, organization_id, project_id, provider, config_encrypted, encryption_version, status, created_at, updated_at
         FROM custody_configs
         WHERE id = ?`
      )
      .bind(configId)
      .first<CustodyConfigRow>();

    return row ? this.mapConfigRow(row) : null;
  }

  /**
   * Persist a provider configuration and (optionally) its wallet record in the
   * recorder's transaction: the config row never becomes readable with a partial
   * payload, and the wallet and the config's audit entry land with it.
   */
  async saveProviderConfig(
    params: {
      orgId: string;
      projectId: string;
      provider: SigningProviderType;
      configJson: object;
      wallet?: CreateWalletParams;
    },
    record: ProviderConfigRecorder
  ): Promise<SavedProviderConfig> {
    const { encryptedConfig, encryptionVersion } = await this.encryptConfigJson(
      params.orgId,
      JSON.stringify(params.configJson)
    );

    return record(async (tx) => {
      const row = await tx
        .prepare(this.buildConfigUpsertSql())
        .bind(
          `cust_${crypto.randomUUID()}`,
          params.orgId,
          params.projectId,
          params.provider,
          encryptedConfig,
          encryptionVersion
        )
        .first<{ id: string; inserted: boolean }>();

      if (!row) {
        throw new Error("Failed to upsert custody config");
      }

      if (params.wallet) {
        await tx
          .prepare(
            // A setup that raced this one under the same provider key already recorded this wallet.
            `INSERT INTO custody_wallets (
               id, custody_config_id, organization_id, project_id, provider, environment,
               wallet_id, public_key, label, purpose, status, updated_at
             )
             SELECT ?, config.id, config.organization_id, config.project_id, config.provider,
                    config.project_environment, ?, ?, ?, ?, 'active', STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
               FROM custody_configs config
              WHERE config.id = ?
             ON CONFLICT (custody_config_id, wallet_id) DO NOTHING`
          )
          .bind(
            `cwlt_${crypto.randomUUID()}`,
            params.wallet.walletId,
            params.wallet.publicKey,
            params.wallet.label ?? null,
            params.wallet.purpose,
            row.id
          )
          .run();
      }

      return { configId: row.id, inserted: row.inserted };
    });
  }

  /**
   * Atomic per-project config upsert. The arbiter is the unarchived
   * (organization_id, project_id, provider) key: Postgres infers the full
   * unique constraint today and the `status <> 'archived'` partial index once
   * it exists, so concurrent initializations race-resolve to one row and an
   * archived row never blocks a fresh config for the same provider. The
   * predicate is SQL text because index inference needs a literal to prove
   * against the index predicate. `inserted` is true only when this statement
   * created the row: a row it updated carries this transaction's id in `xmax`.
   */
  private buildConfigUpsertSql(): string {
    return `INSERT INTO custody_configs (id, organization_id, project_id, provider, config_encrypted, encryption_version, status)
       VALUES (?, ?, ?, ?, ?, ?, 'active')
       ON CONFLICT (organization_id, project_id, provider) WHERE status <> 'archived'
       DO UPDATE SET
         config_encrypted = EXCLUDED.config_encrypted,
         encryption_version = EXCLUDED.encryption_version,
         status = 'active',
         updated_at = datetime('now')
       RETURNING id, (xmax = 0) AS inserted`;
  }

  private async encryptConfigJson(
    orgId: string,
    configJson: string
  ): Promise<{ encryptedConfig: string; encryptionVersion: string }> {
    const encryptedConfig = await this.getCustodyCipher().encrypt(orgId, configJson);
    return {
      encryptedConfig,
      encryptionVersion: encryptedConfig.startsWith("v2.")
        ? "sdp-custody-kms-v2"
        : "sdp-custody-encryption-v1",
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Wallet Management
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Create a wallet record associated with a custody config.
   */
  async createWallet(configId: string, params: CreateWalletParams): Promise<CustodyConfigWallet> {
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
           SELECT ?, config.id, config.organization_id, config.project_id, config.provider,
                  config.project_environment, ?, ?, ?, ?, 'active', ?, ?,
                  STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
             FROM custody_configs config
            WHERE config.id = ?`
        )
        .bind(
          id,
          params.walletId,
          params.publicKey,
          params.label ?? null,
          params.purpose,
          params.idempotency?.requestId ?? null,
          params.idempotency?.fingerprint ?? null,
          configId
        ),
    ];

    await this.db.batch(statements);

    const row = await this.db
      .prepare("SELECT * FROM custody_wallets WHERE id = ?")
      .bind(id)
      .first<CustodyWalletRow>();

    if (!row) {
      throw new Error("Failed to create wallet");
    }

    return this.mapWalletRow(row);
  }

  /**
   * Get the project's active Managed wallets for a provider, oldest first with ID as a tie-break.
   */
  async getWallets(scope: ManagedWalletScope): Promise<CustodyConfigWallet[]> {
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

  async getWalletsForConfigs(configIds: string[]): Promise<Map<string, CustodyConfigWallet[]>> {
    if (configIds.length === 0) {
      return new Map();
    }

    const placeholders = configIds.map(() => "?").join(", ");
    const { results } = await this.db
      .prepare(
        `SELECT * FROM custody_wallets
         WHERE custody_config_id IN (${placeholders}) AND status = 'active'
         ORDER BY created_at ASC`
      )
      .bind(...configIds)
      .all<CustodyWalletRow>();

    const walletsByConfigId = new Map(
      configIds.map((configId) => [configId, [] as CustodyConfigWallet[]])
    );

    for (const row of results) {
      const wallets = walletsByConfigId.get(row.custody_config_id);
      if (wallets) {
        wallets.push(this.mapWalletRow(row));
      }
    }

    return walletsByConfigId;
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
           w.custody_config_id,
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
   * one of the organization's active project connections. Connection wallets
   * share the custody_wallets table with config-owned wallets but hang off a
   * custody connection instead, so config lookups never see them. Mirrors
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
           w.custody_config_id,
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
      throw new Error("Wallet not found");
    }

    await this.assertNotLoadBearingDvpAuthority(existing.id);

    await this.db
      .prepare(
        `UPDATE custody_wallets
         SET status = 'inactive', updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`
      )
      .bind(existing.id)
      .run();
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
      throw new Error(
        `This wallet is the DvP settlement authority for ${openTrades} open trade(s). It is part of each trade's on-chain address, so deactivating it would leave them permanently unsettleable — settle or cancel them first.`
      );
    }
  }

  /**
   * Deactivate a wallet only when at least one other active wallet exists.
   * Returns an enum result to support race-safe last-wallet guards.
   */
  async deactivateWalletIfNotLast(
    scope: ManagedWalletScope,
    walletId: string
  ): Promise<DeactivateWalletResult> {
    const result = await this.db
      .prepare(
        `UPDATE custody_wallets
         SET status = 'inactive', updated_at = STRFTIME('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = (
           SELECT id
           FROM custody_wallets
           WHERE organization_id = ? AND project_id = ? AND provider = ?
             AND custody_connection_id IS NULL
             AND wallet_id = ? AND status = 'active'
           LIMIT 1
         )
         AND (
           SELECT COUNT(*)
           FROM custody_wallets
           WHERE organization_id = ? AND project_id = ? AND provider = ?
             AND custody_connection_id IS NULL
             AND status = 'active'
         ) > 1`
      )
      .bind(
        scope.organizationId,
        scope.projectId,
        scope.provider,
        walletId,
        scope.organizationId,
        scope.projectId,
        scope.provider
      )
      .run();

    if (result > 0) {
      return "deactivated";
    }

    const activeWallet = await this.db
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

    if (!activeWallet) {
      return "wallet_not_found";
    }

    return "last_wallet";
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

  /**
   * Get a wallet by purpose for a custody config.
   */
  async getWalletByPurpose(
    configId: string,
    purpose: WalletPurpose
  ): Promise<CustodyConfigWallet | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM custody_wallets
         WHERE custody_config_id = ? AND purpose = ? AND status = 'active'`
      )
      .bind(configId, purpose)
      .first<CustodyWalletRow>();

    return row ? this.mapWalletRow(row) : null;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Row Mappers
  // ═══════════════════════════════════════════════════════════════════════════

  private mapConfigRow(row: CustodyConfigRow): SigningConfigRecord {
    return {
      id: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      provider: row.provider as SigningProviderType,
      config: row.config_encrypted,
      encryptionVersion: row.encryption_version,
      status: row.status as CustodyConfigStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private getCustodyCipher(): CustodyCipher {
    if (!this.custodyCipher) {
      this.custodyCipher = createCustodyCipher(this.env);
    }
    return this.custodyCipher;
  }

  private mapWalletRow(row: CustodyWalletRow): CustodyConfigWallet {
    return {
      id: row.id,
      custodyConfigId: row.custody_config_id,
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
