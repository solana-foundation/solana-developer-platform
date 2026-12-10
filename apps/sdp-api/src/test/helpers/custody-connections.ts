import {
  type ByokCustodyProvider,
  type CustodyConnectionCheckStatus,
  type CustodyConnectionLifecycle,
  type CustodyProvider,
  isByokCustodyProvider,
  type ProviderCredentialStatus,
} from "@sdp/types/custody";
import { type DatabaseExecutor, getDb } from "@/db/client";
import {
  createCredentialSecretStore,
  type StoredCredentialSecret,
} from "@/services/credential-secret-store";
import {
  type SeededTestCustodyWallet,
  seedByokCustodyWallet,
  type TestCustodyWalletFields,
} from "@/test/helpers/custody";
import type { Env } from "@/types/env";

export interface TestStoredProviderCredential {
  id: string;
  organizationId: string;
  projectId: string;
  provider: CustodyProvider;
  label: string;
  stored: StoredCredentialSecret;
  /** What the credential authenticates as; a live Privy or Fireblocks row holds one. */
  credentialFingerprint: string | null;
  displayMetadata: Record<string, string>;
  status: ProviderCredentialStatus;
  credentialVersion: number;
  rotatedFromProviderCredentialId: string | null;
  lastValidatedAt: string | null;
  deactivatedAt: string | null;
  createdBy: string | null;
}

/**
 * The fingerprint a seeded credential row holds: a Privy or Fireblocks credential holds one,
 * which a live row requires, and any other provider's holds none.
 * @param provider - The credential's provider.
 * @param credentialId - The credential's id, which the fingerprint is derived from.
 * @returns The value for the row's `credential_fingerprint` column.
 */
export function testCredentialFingerprint(
  provider: CustodyProvider | "helius_rings",
  credentialId: string
): string | null {
  return isByokCustodyProvider(provider) ? `sha256:${credentialId}` : null;
}

export interface TestCustodyConnection {
  id: string;
  organizationId: string;
  projectId: string;
  provider: CustodyProvider;
  credential: Pick<TestStoredProviderCredential, "id" | "projectId">;
  /** The vault a Fireblocks Connection's credential is checked against; null for any other. */
  fireblocksVaultAccountId: string | null;
  status: CustodyConnectionLifecycle;
  setupMetadata: Record<string, string>;
  providerAccountFingerprint: string | null;
  lastCheckStatus: CustodyConnectionCheckStatus | null;
  lastCheckAt: string | null;
  /** Free text in the DB, so a test can seed a code outside `CUSTODY_CONNECTION_FAILURE_CODES`. */
  lastCheckFailureCode: string | null;
  activatedAt: string | null;
  deactivatedAt: string | null;
  createdBy: string | null;
  createdAt: string;
}

interface StoredSecretColumns {
  secretRef: string | null;
  secretVersionRef: string | null;
  encryptedSecretPayload: string | null;
}

/**
 * Map a written secret onto the `provider_credentials` secret-location columns,
 * failing loudly when the backend's required column is missing.
 * @param stored - Secret location returned by a credential secret store.
 * @returns The secret-location column values.
 */
function storedSecretColumns(stored: StoredCredentialSecret): StoredSecretColumns {
  switch (stored.storageBackend) {
    case "encrypted_db": {
      if (stored.encryptedSecretPayload === undefined) {
        throw new Error("encrypted_db test credential needs an encryptedSecretPayload");
      }
      return {
        secretRef: null,
        secretVersionRef: null,
        encryptedSecretPayload: stored.encryptedSecretPayload,
      };
    }
    case "gcp_secret_manager": {
      if (stored.secretRef === undefined) {
        throw new Error("gcp_secret_manager test credential needs a secretRef");
      }
      return {
        secretRef: stored.secretRef,
        secretVersionRef: stored.secretVersionRef === undefined ? null : stored.secretVersionRef,
        encryptedSecretPayload: null,
      };
    }
    default: {
      const exhaustive: never = stored.storageBackend;
      throw new Error(`Unknown storage backend: ${String(exhaustive)}`);
    }
  }
}

/**
 * Insert a `source = 'stored'` provider credential scoped to `projectId`.
 * @param db - Executor the insert runs on.
 * @param credential - Credential row to insert.
 * @returns Resolves once the row is written.
 */
export async function insertTestStoredProviderCredential(
  db: DatabaseExecutor,
  credential: TestStoredProviderCredential
): Promise<void> {
  const secret = storedSecretColumns(credential.stored);
  await db.execute(
    `INSERT INTO provider_credentials (
       id, organization_id, project_id, provider, label, scope, source,
       storage_backend, secret_ref, secret_version_ref, encrypted_secret_payload,
       credential_fingerprint, display_metadata, status, credential_version,
       rotated_from_provider_credential_id, last_validated_at, deactivated_at, created_by
     ) VALUES (?, ?, ?, ?, ?, 'project', 'stored', ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?)`,
    [
      credential.id,
      credential.organizationId,
      credential.projectId,
      credential.provider,
      credential.label,
      credential.stored.storageBackend,
      secret.secretRef,
      secret.secretVersionRef,
      secret.encryptedSecretPayload,
      credential.credentialFingerprint,
      JSON.stringify(credential.displayMetadata),
      credential.status,
      credential.credentialVersion,
      credential.rotatedFromProviderCredentialId,
      credential.lastValidatedAt,
      credential.deactivatedAt,
      credential.createdBy,
    ]
  );
}

/**
 * Insert a project-scope custody connection over an existing provider credential
 * scoped to the same project.
 * @param db - Executor the insert runs on.
 * @param connection - Connection row to insert.
 * @returns Resolves once the row is written.
 */
export async function insertTestCustodyConnection(
  db: DatabaseExecutor,
  connection: TestCustodyConnection
): Promise<void> {
  await db.execute(
    `INSERT INTO custody_connections (
       id, organization_id, project_id, provider, scope, provider_credential_id,
       provider_credential_scope_key, fireblocks_vault_account_id, status, setup_metadata,
       provider_account_fingerprint, last_check_status, last_check_at, last_check_failure_code,
       activated_at, deactivated_at, created_by, created_at
     ) VALUES (?, ?, ?, ?, 'project', ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      connection.id,
      connection.organizationId,
      connection.projectId,
      connection.provider,
      connection.credential.id,
      connection.credential.projectId,
      connection.fireblocksVaultAccountId,
      connection.status,
      JSON.stringify(connection.setupMetadata),
      connection.providerAccountFingerprint,
      connection.lastCheckStatus,
      connection.lastCheckAt,
      connection.lastCheckFailureCode,
      connection.activatedAt,
      connection.deactivatedAt,
      connection.createdBy,
      connection.createdAt,
    ]
  );
}

/**
 * Move a connection to `active` in a single statement, stamping the check and
 * activation times with the database clock. `custody_connections_active_lifecycle_check`
 * still requires `default_custody_wallet_id` on an active row until HOO-1985 drops
 * the column, so it is set to one of the connection's own wallets; nothing reads it.
 * @param db - Executor the update runs on.
 * @param params - Connection, CHECK-satisfying wallet and pinned Provider account.
 * @param params.connectionId - Connection to activate.
 * @param params.custodyWalletId - `custody_wallets.id` owned by the connection.
 * @param params.providerAccountFingerprint - Provider account the connection pins.
 * @returns Resolves once the row is updated.
 */
export async function activateTestCustodyConnection(
  db: DatabaseExecutor,
  params: { connectionId: string; custodyWalletId: string; providerAccountFingerprint: string }
): Promise<void> {
  const updated = await db.execute(
    `UPDATE custody_connections
     SET status = 'active', last_check_status = 'success', last_check_at = sdp_iso_now(),
         last_check_failure_code = NULL, provider_account_fingerprint = ?,
         default_custody_wallet_id = ?, activated_at = sdp_iso_now()
     WHERE id = ?`,
    [params.providerAccountFingerprint, params.custodyWalletId, params.connectionId]
  );
  if (updated !== 1) {
    throw new Error(`Custody connection ${params.connectionId} not found`);
  }
}

interface TestByokConnectionSeedBase {
  organizationId: string;
  projectId: string;
  connectionId: string;
  credentialId: string;
  createdBy: string;
  stored: StoredCredentialSecret;
  providerAccountFingerprint: string;
  wallets: readonly TestCustodyWalletFields[];
}

/**
 * `success` seeds an `active` connection, which names the wallet that satisfies the
 * active-lifecycle CHECK; `retry_unknown` seeds a `pending` one, which names none.
 */
export type TestByokConnectionSeed = TestByokConnectionSeedBase &
  (
    | { lastCheckStatus: "success"; defaultCustodyWalletId: string }
    | { lastCheckStatus: "retry_unknown" }
  );

/**
 * The provider account a seeded BYOK Connection is bound to. A Privy credential names the same
 * app as its Connection, so its fingerprint is the Connection's; a Fireblocks Connection holds
 * its vault, and its credential the fingerprint of its API user.
 */
export type TestByokAccount =
  | { provider: "privy" }
  | { provider: "fireblocks"; vaultAccountId: string; credentialFingerprint: string };

/**
 * Write a Privy app credential through the `encrypted_db` secret store, so the
 * runtime reads it back exactly as a submitted BYOK credential. Needs
 * `CUSTODY_ENCRYPTION_KEY` on `env`.
 * @param env - Test environment bindings.
 * @param params - Credential owner and secret.
 * @param params.organizationId - Organization the secret is encrypted for.
 * @param params.credentialId - Provider credential id.
 * @param params.appId - Privy app id.
 * @param params.appSecret - Privy app secret.
 * @returns The stored secret location for the credential row.
 */
export async function writeTestPrivyCredentialSecret(
  env: Env,
  params: { organizationId: string; credentialId: string; appId: string; appSecret: string }
): Promise<StoredCredentialSecret> {
  return createCredentialSecretStore(env, "encrypted_db").write({
    orgId: params.organizationId,
    provider: "privy",
    providerCredentialId: params.credentialId,
    payload: { appId: params.appId, appSecret: params.appSecret },
  });
}

/**
 * Write a Fireblocks API user's credential through the `encrypted_db` secret store, so the
 * runtime reads it back exactly as a completed BYOK installation stored it. Needs
 * `CUSTODY_ENCRYPTION_KEY` on `env`.
 * @param env - Test environment bindings.
 * @param params - Credential owner and secret.
 * @returns The stored secret location for the credential row.
 */
export async function writeTestFireblocksCredentialSecret(
  env: Env,
  params: {
    organizationId: string;
    credentialId: string;
    apiKey: string;
    apiSecretPem: string;
    vaultAccountId: string;
  }
): Promise<StoredCredentialSecret> {
  const { organizationId, credentialId, ...payload } = params;
  return createCredentialSecretStore(env, "encrypted_db").write({
    orgId: organizationId,
    provider: "fireblocks",
    providerCredentialId: credentialId,
    payload,
  });
}

/**
 * Where a seeded BYOK credential's secret is held: one Secret Manager version.
 * @param credentialId - Provider credential id the secret belongs to.
 * @returns The stored secret location for the credential row.
 */
export function testSecretManagerCredential(credentialId: string): StoredCredentialSecret {
  const secretRef = `projects/sdp-test/secrets/${credentialId}`;
  return {
    storageBackend: "gcp_secret_manager",
    secretRef,
    secretVersionRef: `${secretRef}/versions/1`,
  };
}

export interface TestFireblocksConnectionSeed {
  organizationId: string;
  projectId: string;
  connectionId: string;
  credentialId: string;
  createdBy: string;
  apiKey: string;
  apiSecretPem: string;
  wallet: Pick<SeededTestCustodyWallet, "id" | "publicKey" | "purpose"> & {
    vaultAccountId: string;
  };
}

/**
 * Seed an active project BYOK Fireblocks connection on devnet whose stored credential names
 * `wallet`'s vault, with that vault as its one default wallet. Needs `CUSTODY_ENCRYPTION_KEY`
 * on `env`.
 * @param env - Test environment bindings.
 * @param seed - The connection, its credential and its wallet.
 * @returns Resolves once the connection is active.
 */
export async function seedTestFireblocksConnection(
  env: Env,
  seed: TestFireblocksConnectionSeed
): Promise<void> {
  const stored = await writeTestFireblocksCredentialSecret(env, {
    organizationId: seed.organizationId,
    credentialId: seed.credentialId,
    apiKey: seed.apiKey,
    apiSecretPem: seed.apiSecretPem,
    vaultAccountId: seed.wallet.vaultAccountId,
  });
  await getDb(env).transaction((tx) =>
    seedTestByokConnection(
      tx,
      {
        provider: "fireblocks",
        vaultAccountId: seed.wallet.vaultAccountId,
        credentialFingerprint: `sha256:${seed.credentialId}`,
      },
      {
        organizationId: seed.organizationId,
        projectId: seed.projectId,
        connectionId: seed.connectionId,
        credentialId: seed.credentialId,
        createdBy: seed.createdBy,
        stored,
        providerAccountFingerprint: `sha256:${seed.credentialId}`,
        wallets: [
          {
            id: seed.wallet.id,
            walletId: `fb_${seed.wallet.vaultAccountId}`,
            publicKey: seed.wallet.publicKey,
            label: null,
            purpose: seed.wallet.purpose,
            status: "active",
          },
        ],
        lastCheckStatus: "success",
        defaultCustodyWalletId: seed.wallet.id,
      }
    )
  );
}

const BYOK_CREDENTIAL_LABELS = {
  privy: "Privy",
  fireblocks: "Fireblocks",
} as const satisfies Record<ByokCustodyProvider, string>;

/**
 * Seed a project BYOK Privy connection over an active stored credential, with its
 * wallets. `success` leaves it `active`; `retry_unknown` leaves it `pending` with
 * that last check.
 * @param db - Executor the writes run on; pass a transaction to seed atomically.
 * @param seed - The connection, credential and wallets.
 * @returns Resolves once the connection is in its final lifecycle state.
 */
export function seedTestPrivyConnection(
  db: DatabaseExecutor,
  seed: TestByokConnectionSeed
): Promise<void> {
  return seedTestByokConnection(db, { provider: "privy" }, seed);
}

/**
 * Seed a project BYOK connection bound to `account` over an active stored credential, with its
 * wallets, as {@link seedTestPrivyConnection} does for Privy.
 * @param db - Executor the writes run on; pass a transaction to seed atomically.
 * @param account - The connection's provider and the account it is bound to.
 * @param seed - The connection, credential and wallets.
 * @returns Resolves once the connection is in its final lifecycle state.
 */
async function seedTestByokConnection(
  db: DatabaseExecutor,
  account: TestByokAccount,
  seed: TestByokConnectionSeed
): Promise<void> {
  const { provider } = account;
  await insertTestStoredProviderCredential(db, {
    id: seed.credentialId,
    organizationId: seed.organizationId,
    projectId: seed.projectId,
    provider,
    label: BYOK_CREDENTIAL_LABELS[provider],
    stored: seed.stored,
    credentialFingerprint:
      account.provider === "privy"
        ? seed.providerAccountFingerprint
        : account.credentialFingerprint,
    displayMetadata: {},
    status: "active",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: seed.createdBy,
  });
  await insertTestCustodyConnection(db, {
    id: seed.connectionId,
    organizationId: seed.organizationId,
    projectId: seed.projectId,
    provider,
    credential: { id: seed.credentialId, projectId: seed.projectId },
    fireblocksVaultAccountId: account.provider === "fireblocks" ? account.vaultAccountId : null,
    status: "pending",
    setupMetadata: {},
    providerAccountFingerprint: seed.providerAccountFingerprint,
    lastCheckStatus: seed.lastCheckStatus === "success" ? null : seed.lastCheckStatus,
    lastCheckAt: seed.lastCheckStatus === "success" ? null : new Date().toISOString(),
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: seed.createdBy,
    createdAt: new Date().toISOString(),
  });
  for (const wallet of seed.wallets) {
    await seedByokCustodyWallet(db, {
      ...wallet,
      organizationId: seed.organizationId,
      projectId: seed.projectId,
      provider,
      custodyConnectionId: seed.connectionId,
    });
  }
  if (seed.lastCheckStatus === "success") {
    await activateTestCustodyConnection(db, {
      connectionId: seed.connectionId,
      custodyWalletId: seed.defaultCustodyWalletId,
      providerAccountFingerprint: seed.providerAccountFingerprint,
    });
  }
}

/**
 * Seed one active BYOK Privy wallet in a project, the only custody a Production project allows,
 * over a stored credential nothing reads. For suites that need the wallet rows rather than a
 * working signer; the connection, credential and fingerprint derive from `wallet.custodyWalletId`.
 * @param db - Executor the writes run on.
 * @param wallet - The project's owner and the wallet to seed.
 * @param wallet.organizationId - The organization that owns the project.
 * @param wallet.projectId - The project the connection belongs to.
 * @param wallet.createdBy - The user recorded as the connection's creator.
 * @param wallet.custodyWalletId - The SDP custody wallet id, also the connection's default wallet.
 * @param wallet.walletId - The provider's wallet id.
 * @param wallet.publicKey - The wallet's address.
 * @returns Resolves once the connection is active with its wallet.
 */
export function seedUnreadPrivyWallet(
  db: DatabaseExecutor,
  wallet: UnreadByokWalletSeed
): Promise<void> {
  return seedUnreadByokWallet(db, { provider: "privy" }, wallet);
}

interface UnreadByokWalletSeed {
  organizationId: string;
  projectId: string;
  createdBy: string;
  custodyWalletId: string;
  walletId: string;
  publicKey: string;
}

/** {@link seedUnreadPrivyWallet} for a Connection bound to any BYOK account. */
export async function seedUnreadByokWallet(
  db: DatabaseExecutor,
  account: TestByokAccount,
  wallet: UnreadByokWalletSeed
): Promise<void> {
  const credentialId = `pcred_${wallet.custodyWalletId}`;
  await seedTestByokConnection(db, account, {
    organizationId: wallet.organizationId,
    projectId: wallet.projectId,
    connectionId: `cconn_${wallet.custodyWalletId}`,
    credentialId,
    createdBy: wallet.createdBy,
    stored: testSecretManagerCredential(credentialId),
    providerAccountFingerprint: `sha256:${wallet.custodyWalletId}`,
    wallets: [
      {
        id: wallet.custodyWalletId,
        walletId: wallet.walletId,
        publicKey: wallet.publicKey,
        label: null,
        purpose: "transfer",
        status: "active",
      },
    ],
    lastCheckStatus: "success",
    defaultCustodyWalletId: wallet.custodyWalletId,
  });
}
