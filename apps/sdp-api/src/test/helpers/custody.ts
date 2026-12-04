/**
 * Custody wallet seeds. Every suite writes `custody_wallets` through these, so a change to how a
 * wallet records its owner lands here and nowhere else.
 */

import type {
  CustodyProvider,
  CustodyWalletPurpose,
  CustodyWalletStatus,
} from "@sdp/types/custody";
import { getAddressDecoder } from "@solana/kit";
import type { DatabaseExecutor } from "@/db/client";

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

export type TestManagedCustodyWalletSeed = TestCustodyOwner & TestCustodyWalletFields;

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
  wallet: SeededTestCustodyWallet;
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
 * Seed a Managed custody wallet: the deployment's own provider account, with no Connection. The
 * wallet carries its organization, project, provider and its project's environment.
 * @param db - Executor the writes run on.
 * @param seed - The wallet's project, provider, and the columns the suite names.
 * @returns The wallet as written.
 */
export async function seedManagedCustodyWallet(
  db: DatabaseExecutor,
  seed: TestManagedCustodyWalletSeed
): Promise<SeededTestManagedCustodyWallet> {
  const wallet = resolveWallet(seed);
  const inserted = await db.execute(
    `INSERT INTO custody_wallets
       (id, wallet_id, public_key, label, purpose, status, created_at,
        organization_id, project_id, provider, environment)
     SELECT ?, ?, ?, ?, ?, ?, COALESCE(?::text, sdp_iso_now()),
            project.organization_id, project.id, ?, project.environment
       FROM projects project
      WHERE project.id = ?
        AND project.organization_id = ?`,
    [
      wallet.id,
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
  return { wallet };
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
