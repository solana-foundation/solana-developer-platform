/**
 * Custody wallet seeds. Every suite writes `custody_wallets` and `custody_configs` through
 * these, so a change to how a wallet records its owner lands here and nowhere else.
 */

import {
  CUSTODY_CONFIG_STATUSES,
  CUSTODY_PROVIDERS,
  type CustodyConfigStatus,
  type CustodyProvider,
  type CustodyWalletPurpose,
  type CustodyWalletStatus,
} from "@sdp/types/custody";
import { getAddressDecoder } from "@solana/kit";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";

/**
 * The `config_encrypted` a seeded Managed config holds: plain JSON, which the config reader
 * accepts before it tries to decrypt, so Managed create, delete and signing read it.
 * @param provider - The config's provider.
 * @returns The stored payload.
 */
function testManagedCustodyConfigPayload(provider: CustodyProvider): string {
  return JSON.stringify({ provider });
}

/** The project and provider a seeded wallet belongs to. */
export interface TestCustodyOwner {
  organizationId: string;
  projectId: string;
  provider: CustodyProvider;
}

/** Wallet columns a suite may name; the rest take a fresh id, a fresh address, or the column default. */
export interface TestCustodyWalletFields {
  id?: string;
  walletId?: string;
  publicKey?: string;
  label?: string | null;
  purpose?: CustodyWalletPurpose | null;
  status?: CustodyWalletStatus;
  createdAt?: string;
}

export interface TestManagedCustodyConfigSeed extends TestCustodyOwner {
  /** `custody_configs.id`; a fresh one when omitted. */
  id?: string;
  /** Defaults to `active`. */
  status?: CustodyConfigStatus;
}

export interface TestManagedCustodyWalletSeed extends TestCustodyOwner, TestCustodyWalletFields {
  /** Names the project's config for the provider, when a suite reads its id back. */
  custodyConfigId?: string;
  /** Status of that config; defaults to `active`. */
  custodyConfigStatus?: CustodyConfigStatus;
}

export interface TestByokCustodyWalletSeed extends TestCustodyOwner, TestCustodyWalletFields {
  /** The connection that owns the wallet; it must belong to the same project and provider. */
  custodyConnectionId: string;
}

export interface SeededTestCustodyWallet {
  id: string;
  walletId: string;
  publicKey: string;
  label: string | null;
  purpose: CustodyWalletPurpose | null;
  status: CustodyWalletStatus;
}

export interface SeededTestManagedCustodyWallet {
  custodyConfigId: string;
  wallet: SeededTestCustodyWallet;
}

const seededConfigRow = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  provider: z.enum(CUSTODY_PROVIDERS),
  status: z.enum(CUSTODY_CONFIG_STATUSES),
});

function newTestCustodyConfigId(): string {
  return `cust_cfg_${crypto.randomUUID()}`;
}

function newTestCustodyWalletId(): string {
  return `cwlt_${crypto.randomUUID()}`;
}

function newTestProviderWalletId(): string {
  return `wal_${crypto.randomUUID()}`;
}

function newTestWalletAddress(): string {
  return getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
}

function sameConfig(
  row: z.infer<typeof seededConfigRow>,
  seed: TestManagedCustodyConfigSeed,
  status: CustodyConfigStatus
): boolean {
  return (
    (seed.id === undefined || row.id === seed.id) &&
    row.organization_id === seed.organizationId &&
    row.project_id === seed.projectId &&
    row.provider === seed.provider &&
    row.status === status
  );
}

/**
 * Seed the project's Managed config for a provider, or reuse the one already there. A project
 * holds one unarchived config per provider, so a second seed for the same project and provider
 * returns the first one's id; an `archived` config is always a row of its own unless `id` names
 * an existing one.
 * @param db - Executor the writes run on.
 * @param seed - The config's project, provider, and optionally its id and status.
 * @returns The config id.
 */
export async function seedManagedCustodyConfig(
  db: DatabaseExecutor,
  seed: TestManagedCustodyConfigSeed
): Promise<string> {
  const status = seed.status ?? "active";
  const existing =
    seed.id === undefined
      ? null
      : await db.queryOne(
          `SELECT id, organization_id, project_id, provider, status
             FROM custody_configs WHERE id = ?`,
          [seed.id]
        );
  const unarchived =
    existing === null && status !== "archived"
      ? await db.queryOne(
          `SELECT id, organization_id, project_id, provider, status
             FROM custody_configs
            WHERE organization_id = ? AND project_id = ? AND provider = ? AND status <> 'archived'`,
          [seed.organizationId, seed.projectId, seed.provider]
        )
      : null;
  const reused = existing ?? unarchived;
  if (reused !== null) {
    const row = seededConfigRow.parse(reused);
    if (!sameConfig(row, seed, status)) {
      throw new Error(
        `Seeded custody config ${row.id} (${row.provider}, ${row.status}) does not match the requested ${seed.provider} ${status} config`
      );
    }
    return row.id;
  }
  const id = seed.id ?? newTestCustodyConfigId();
  await db.execute(
    `INSERT INTO custody_configs
       (id, organization_id, project_id, provider, config_encrypted, encryption_version, status)
     VALUES (?, ?, ?, ?, ?, 'sdp-custody-encryption-v1', ?)`,
    [
      id,
      seed.organizationId,
      seed.projectId,
      seed.provider,
      testManagedCustodyConfigPayload(seed.provider),
      status,
    ]
  );
  return id;
}

function resolveWallet(fields: TestCustodyWalletFields): SeededTestCustodyWallet {
  return {
    id: fields.id ?? newTestCustodyWalletId(),
    walletId: fields.walletId ?? newTestProviderWalletId(),
    publicKey: fields.publicKey ?? newTestWalletAddress(),
    label: fields.label ?? null,
    purpose: fields.purpose ?? null,
    status: fields.status ?? "active",
  };
}

/**
 * Seed a Managed custody wallet: the deployment's own provider account, under the project's
 * config for the provider, which this seeds or reuses (see {@link seedManagedCustodyConfig}).
 * The wallet carries its organization, project, provider and its project's environment.
 * @param db - Client the config and wallet writes run on, in one transaction it opens.
 * @param seed - The wallet's project, provider, and the columns the suite names.
 * @returns The config id and the wallet as written.
 */
export async function seedManagedCustodyWallet(
  db: DatabaseClient,
  seed: TestManagedCustodyWalletSeed
): Promise<SeededTestManagedCustodyWallet> {
  return db.transaction(async (tx) => {
    const custodyConfigId = await seedManagedCustodyConfig(tx, {
      organizationId: seed.organizationId,
      projectId: seed.projectId,
      provider: seed.provider,
      id: seed.custodyConfigId,
      status: seed.custodyConfigStatus,
    });
    const wallet = resolveWallet(seed);
    const inserted = await tx.execute(
      `INSERT INTO custody_wallets
         (id, custody_config_id, wallet_id, public_key, label, purpose, status, created_at,
          organization_id, project_id, provider, environment)
       SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(?::text, sdp_iso_now()),
              project.organization_id, project.id, ?, project.environment
         FROM projects project
        WHERE project.id = ?
          AND project.organization_id = ?`,
      [
        wallet.id,
        custodyConfigId,
        wallet.walletId,
        wallet.publicKey,
        wallet.label,
        wallet.purpose,
        wallet.status,
        seed.createdAt ?? null,
        seed.provider,
        seed.projectId,
        seed.organizationId,
      ]
    );
    if (inserted !== 1) {
      throw new Error(
        `Project ${seed.projectId} is not a project of organization ${seed.organizationId}`
      );
    }
    return { custodyConfigId, wallet };
  });
}

/**
 * Seed a BYOK custody wallet: a provider account the project supplied, owned by an existing
 * custody connection. Fails when the connection belongs to another project or provider.
 * @param db - Executor the writes run on.
 * @param seed - The wallet's project, provider, connection, and the columns the suite names.
 * @returns The wallet as written.
 */
export async function seedByokCustodyWallet(
  db: DatabaseExecutor,
  seed: TestByokCustodyWalletSeed
): Promise<SeededTestCustodyWallet> {
  const wallet = resolveWallet(seed);
  const inserted = await db.execute(
    `INSERT INTO custody_wallets
       (id, custody_connection_id, wallet_id, public_key, label, purpose, status, created_at,
        organization_id, project_id, provider, environment)
     SELECT ?, connection.id, ?, ?, ?, ?, ?, COALESCE(?::text, sdp_iso_now()),
            connection.organization_id, connection.project_id, connection.provider,
            project.environment
       FROM custody_connections connection
       JOIN projects project ON project.id = connection.project_id
      WHERE connection.id = ?
        AND connection.organization_id = ?
        AND connection.project_id = ?
        AND connection.provider = ?`,
    [
      wallet.id,
      wallet.walletId,
      wallet.publicKey,
      wallet.label,
      wallet.purpose,
      wallet.status,
      seed.createdAt ?? null,
      seed.custodyConnectionId,
      seed.organizationId,
      seed.projectId,
      seed.provider,
    ]
  );
  if (inserted !== 1) {
    throw new Error(
      `Custody connection ${seed.custodyConnectionId} is not a ${seed.provider} connection of project ${seed.projectId}`
    );
  }
  return wallet;
}
