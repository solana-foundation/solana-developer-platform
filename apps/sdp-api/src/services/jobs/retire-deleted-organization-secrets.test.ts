import type { ByokCustodyProvider, ProviderCredentialStatus } from "@sdp/types/custody";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { CustodyAsyncTransactionsRepository } from "@/db/repositories/custody-async-transactions.repository";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import { getLogger } from "@/runtime/logger";
import { DeletedOrganizationSecretsStore } from "@/services/stores/deleted-organization-secrets.store";
import { TEST_CUSTODY_PUBLIC_KEY } from "@/test/fixtures/custody";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { testCredentialFingerprint } from "@/test/helpers/custody-connections";
import { env as baseEnv } from "@/test/helpers/env";
import {
  seedFireblocksTransfer,
  TEST_FIREBLOCKS_INTENT,
} from "@/test/helpers/fireblocks-transfers";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { cleanupRetiredProviderCredentialSecrets } from "./cleanup-provider-credential-secrets";
import {
  retireDeletedOrganizationSecrets,
  retireOrganizationSecrets,
} from "./retire-deleted-organization-secrets";
import { retireOrphanedSecrets } from "./retire-orphaned-secrets";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test-project" };

const ORG = "org_deleted_secrets";
const PROJECT = "prj_deleted_secrets";
const USER = "usr_deleted_secrets";
const db = () => getDb(env);

function secretRef(id: string) {
  return `projects/sdp-test-project/secrets/sdp-provider-credentials-${id}`;
}
function versionRef(id: string) {
  return `${secretRef(id)}/versions/1`;
}

async function insertCredential(params: {
  id: string;
  provider: "privy" | "fireblocks" | "helius_rings";
  status?: Extract<ProviderCredentialStatus, "active" | "retired">;
  retentionExpiresAt?: string | null;
}) {
  const scanned = params.provider !== "helius_rings";
  await db().execute(
    `INSERT INTO provider_credentials (
       id, organization_id, project_id, provider, label, scope, source,
       secret_ref, secret_version_ref, credential_fingerprint, status,
       secret_retention_expires_at, created_by, secret_next_scan_at
     ) VALUES (?, ?, ?, ?, 'Test', 'project', 'stored', ?, ?, ?, ?, ?, ?, ?::timestamptz)`,
    [
      params.id,
      ORG,
      PROJECT,
      params.provider,
      secretRef(params.id),
      versionRef(params.id),
      testCredentialFingerprint(params.provider, params.id),
      params.status ?? "active",
      params.retentionExpiresAt ?? null,
      USER,
      // Scan owners start with a revisit far away, so only the retirement brings it forward.
      scanned ? "2999-01-01T00:00:00.000Z" : null,
    ]
  );
}

async function insertCustodyConnection(
  id: string,
  credentialId: string,
  provider: ByokCustodyProvider
) {
  await db().execute(
    `INSERT INTO custody_connections (
       id, organization_id, project_id, provider, scope, provider_credential_id,
       provider_credential_scope_key, fireblocks_vault_account_id, status, last_check_status,
       last_check_at, activated_at, created_by
     ) VALUES (?, ?, ?, ?, 'project', ?, ?, ?, 'active', 'success', sdp_iso_now(), sdp_iso_now(), ?)`,
    [
      id,
      ORG,
      PROJECT,
      provider,
      credentialId,
      PROJECT,
      provider === "fireblocks" ? TEST_FIREBLOCKS_INTENT.vaultAccountId : null,
      USER,
    ]
  );
}

/** One of every secret kind SDP stores for an organization. */
async function seedSecrets() {
  await insertCredential({ id: "cred_fb", provider: "fireblocks" });
  await insertCustodyConnection("conn_fb", "cred_fb", "fireblocks");
  await db().execute(
    `INSERT INTO custody_wallets
       (id, custody_connection_id, wallet_id, public_key,
        organization_id, project_id, provider, environment)
     SELECT 'wallet_fb', c.id, 'fb_0', ?, c.organization_id, c.project_id, c.provider, p.environment
       FROM custody_connections c JOIN projects p ON p.id = c.project_id
      WHERE c.id = 'conn_fb'`,
    [TEST_CUSTODY_PUBLIC_KEY]
  );
  await insertCredential({
    id: "cred_privy_retired",
    provider: "privy",
    status: "retired",
    retentionExpiresAt: "2999-01-01T00:00:00.000Z",
  });
  await insertCredential({ id: "cred_privy", provider: "privy" });
  await insertCustodyConnection("conn_privy", "cred_privy", "privy");
  await insertCredential({ id: "cred_rings", provider: "helius_rings" });
  await db().execute(
    `INSERT INTO helius_rings_connections
       (id, organization_id, project_id, name, provider_credential_id,
        provider_credential_scope_key, status, is_default, activated_at, created_by)
     VALUES ('hrconn_deleted', ?, ?, 'Rings', 'cred_rings', ?, 'active', TRUE, sdp_iso_now(), ?)`,
    [ORG, PROJECT, PROJECT, USER]
  );
  await db().execute(
    `INSERT INTO fireblocks_csr_requests
       (id, organization_id, project_id, idempotency_key, csr_pem, provider_credential_id,
        key_version_ref, created_by, expires_at)
     VALUES ('csr_deleted', ?, ?, 'csr-key', 'pem', 'pcred_csr_deleted', ?, ?,
             '2999-01-01T00:00:00.000Z')`,
    [ORG, PROJECT, versionRef("pcred_csr_deleted"), USER]
  );
  await db().execute(
    `INSERT INTO fireblocks_csr_requests
       (id, status, organization_id, project_id, idempotency_key, csr_pem, provider_credential_id,
        key_version_ref, created_by, expires_at)
     SELECT v.id, v.status, ?, ?, v.id, v.csr_pem, v.credential, v.key_ref, ?,
            '2999-01-01T00:00:00.000Z'
       FROM (VALUES ('csr_generating', 'generating', NULL, 'pcred_csr_generating', NULL),
                    ('csr_archived', 'archived', 'pem', 'pcred_csr_archived', ?))
         AS v(id, status, csr_pem, credential, key_ref)`,
    [ORG, PROJECT, USER, versionRef("pcred_csr_archived")]
  );
  await db().execute(
    `INSERT INTO private_channel_users (id, organization_id, project_id, spc_credential_ciphertext)
     VALUES ('pcu_deleted', ?, ?, 'v2.password')`,
    [ORG, PROJECT]
  );
}

function signingProposals() {
  return new FireblocksProposalsRepository(db(), { organizationId: ORG, projectId: PROJECT });
}

/** A Fireblocks sign-only request awaiting approval at the provider. */
async function pendingSigningProposal() {
  const id = await signingProposals().create({
    connectionId: "conn_fb",
    walletId: "fb_0",
    accountFingerprint: "account",
    sourceAddress: TEST_CUSTODY_PUBLIC_KEY,
    operation: "PROGRAM_CALL",
    assetId: "SOL_TEST",
    movement: "recurring.collect",
    deadline: new Date(Date.now() + 75_000).toISOString(),
    requestId: "req_deleted",
  });
  await signingProposals().observe(id, {
    providerId: "provider-id",
    phase: "pending",
    providerStatus: "PENDING_AUTHORIZATION",
  });
  return id;
}

async function markDeleted(at = "now") {
  await db().execute(
    `UPDATE organizations SET status = 'deleted',
       updated_at = to_char(timezone('UTC', ?::timestamptz), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
     WHERE id = ?`,
    [at, ORG]
  );
}

async function credentials() {
  return db().queryMany<{
    id: string;
    status: ProviderCredentialStatus;
    secret_version_ref: string | null;
    secret_retention_expires_at: string | null;
  }>(
    `SELECT id, status, secret_version_ref, secret_retention_expires_at
     FROM provider_credentials WHERE organization_id = ? ORDER BY id`,
    [ORG]
  );
}

/** Resolves once a statement containing `fragment` is waiting on a row lock. */
async function untilLockBlocked(fragment: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const waiting = await db().queryOne<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND position(? IN query) > 0`,
      [fragment]
    );
    if ((waiting?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`No statement containing ${fragment} waited on a lock`);
}

/**
 * Starts the real retirement and holds it after its wait check: a row it erases
 * is locked elsewhere, so it waits there with every Connection still locked.
 */
async function holdRetirementPastItsCheck() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked = () => {};
  const acquired = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const blocker = db()
    .transaction(async (tx) => {
      await tx.execute("SELECT id FROM provider_credentials WHERE id = 'cred_privy' FOR UPDATE");
      locked();
      await held;
    })
    .catch((error: unknown) => {
      locked();
      throw error;
    });
  await acquired;
  const retirement = retireOrganizationSecrets(env, ORG);
  await untilLockBlocked("SET status = 'deactivated', deactivated_at = sdp_iso_now(),");
  return {
    retirement: blocker.then(() => retirement),
    release,
  };
}

const csrRow = () =>
  db().queryOne(
    `SELECT status, provider_credential_id, key_version_ref, expires_at
     FROM fireblocks_csr_requests WHERE id = 'csr_deleted'`
  );
let safeProxy: ReturnType<typeof stubSafeProxyCredentials>;

beforeEach(async () => {
  vi.restoreAllMocks();
  safeProxy = stubSafeProxyCredentials();
  for (const id of ["cred_fb", "cred_privy", "cred_privy_retired", "cred_rings"]) {
    safeProxy.seedVersion(secretRef(id));
  }
  await seedTestDatabase(env);
  await db().execute(
    `INSERT INTO organizations (id, name, slug, tier, status)
     VALUES (?, 'Deleted secrets', 'deleted-secrets', 'enterprise', 'active')`,
    [ORG]
  );
  await db().execute(
    `INSERT INTO users (id, email, email_verified, status)
     VALUES (?, 'deleted-secrets@example.test', 1, 'active')`,
    [USER]
  );
  await seedDefaultProjects(db(), {
    organizationId: ORG,
    createdBy: USER,
    members: [],
    ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
  });
});

describe("retireOrganizationSecrets", () => {
  it.each([
    {
      secret: "CSR key",
      corruptDeadline:
        "UPDATE fireblocks_csr_requests SET expires_at = 'unreadable' WHERE id = 'csr_deleted'",
      readDeadline:
        "SELECT expires_at AS deadline FROM fireblocks_csr_requests WHERE id = 'csr_deleted'",
    },
    {
      secret: "retired credential",
      corruptDeadline:
        "UPDATE provider_credentials SET secret_retention_expires_at = 'unreadable' WHERE id = 'cred_privy_retired'",
      readDeadline:
        "SELECT secret_retention_expires_at AS deadline FROM provider_credentials WHERE id = 'cred_privy_retired'",
    },
  ])(
    "warns about a $secret with an unreadable deadline while retiring valid secrets",
    async ({ corruptDeadline, readDeadline }) => {
      await seedSecrets();
      await markDeleted();
      await db().execute(corruptDeadline);

      const info = vi.spyOn(getLogger(), "info");
      const warn = vi.spyOn(getLogger(), "warn");
      expect(await retireDeletedOrganizationSecrets(env)).toEqual({
        retired: 0,
        waiting: 0,
        failed: 0,
      });
      expect(info).not.toHaveBeenCalledWith(
        expect.anything(),
        "deleted_organization_secrets_retired"
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: ORG }),
        "deleted_organization_secrets_blocked_by_unreadable_deadlines"
      );
      expect(await credentials()).toContainEqual(
        expect.objectContaining({ id: "cred_privy", status: "deactivated" })
      );

      // The held secret remains visible after all actionable work moved.
      warn.mockClear();
      expect(await retireDeletedOrganizationSecrets(env)).toEqual({
        retired: 0,
        waiting: 0,
        failed: 0,
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { waiting: 0, oldestWaitingMs: null, unknownWaits: 0, blockedByUnreadableDeadlines: 1 },
        "deleted_organization_secrets_wait_summary"
      );
      expect(await db().queryOne(readDeadline)).toEqual({ deadline: "unreadable" });
    }
  );

  it("leaves an organization that is not deleted untouched", async () => {
    await seedSecrets();
    const before = await credentials();

    expect(await retireOrganizationSecrets(env, ORG)).toEqual({ outcome: "not_deleted" });
    expect(await credentials()).toEqual(before);
    expect(await retireDeletedOrganizationSecrets(env)).toEqual({
      retired: 0,
      waiting: 0,
      failed: 0,
    });
  });

  it("moves every secret to its terminal state, and the cleanup jobs destroy them", async () => {
    await seedSecrets();
    await markDeleted();

    const result = await retireOrganizationSecrets(env, ORG);

    expect(result).toEqual({
      outcome: "retired",
      retired: {
        credentials: 4,
        queuedVersions: 1,
        connections: 3,
        csrKeys: 2,
        privateChannelCredentials: 1,
      },
    });
    expect(await credentials()).toEqual([
      expect.objectContaining({
        id: "cred_fb",
        status: "deactivated",
        secret_version_ref: versionRef("cred_fb"),
        secret_retention_expires_at: expect.any(String),
      }),
      expect.objectContaining({
        id: "cred_privy",
        status: "deactivated",
        secret_version_ref: versionRef("cred_privy"),
        secret_retention_expires_at: expect.any(String),
      }),
      expect.objectContaining({
        id: "cred_privy_retired",
        status: "retired",
        secret_retention_expires_at: expect.any(String),
      }),
      expect.objectContaining({
        id: "cred_rings",
        status: "deactivated",
        secret_version_ref: null,
        secret_retention_expires_at: null,
      }),
    ]);
    expect(
      await db().queryMany(
        "SELECT status FROM custody_connections WHERE organization_id = ? ORDER BY id",
        [ORG]
      )
    ).toEqual([{ status: "deactivated" }, { status: "deactivated" }]);
    expect(
      await db().queryOne(
        "SELECT status, is_default FROM helius_rings_connections WHERE id = 'hrconn_deleted'"
      )
    ).toEqual({ status: "deactivated", is_default: false });
    expect(
      await db().queryMany(
        `SELECT id, status, provider_credential_id, key_version_ref,
                expires_at <= sdp_iso_now() AS expired
         FROM fireblocks_csr_requests WHERE organization_id = ? ORDER BY id`,
        [ORG]
      )
    ).toEqual([
      {
        id: "csr_archived",
        status: "archived",
        provider_credential_id: "pcred_csr_archived",
        key_version_ref: versionRef("pcred_csr_archived"),
        expired: false,
      },
      {
        id: "csr_deleted",
        status: "active",
        provider_credential_id: "pcred_csr_deleted",
        key_version_ref: versionRef("pcred_csr_deleted"),
        expired: true,
      },
      {
        id: "csr_generating",
        status: "generating",
        provider_credential_id: "pcred_csr_generating",
        key_version_ref: null,
        expired: true,
      },
    ]);
    expect(
      await db().queryOne(
        `SELECT spc_credential_ciphertext, disabled_at IS NOT NULL AS disabled
         FROM private_channel_users WHERE id = 'pcu_deleted'`
      )
    ).toEqual({ spc_credential_ciphertext: null, disabled: true });
    expect(
      await db().queryMany(
        "SELECT source_id, secret_version_ref FROM secret_retirements WHERE organization_id = ?",
        [ORG]
      )
    ).toEqual([{ source_id: "cred_rings", secret_version_ref: versionRef("cred_rings") }]);

    // The existing jobs destroy what the retirement handed them.
    await cleanupRetiredProviderCredentialSecrets(env);
    expect(await retireOrphanedSecrets(env)).toEqual({ retired: 1, failed: 0 });
    expect([...safeProxy.destroyed].sort()).toEqual(
      [
        versionRef("cred_fb"),
        versionRef("cred_privy"),
        versionRef("cred_privy_retired"),
        versionRef("cred_rings"),
      ].sort()
    );
    expect((await credentials()).filter((row) => row.secret_retention_expires_at !== null)).toEqual(
      []
    );
    expect(await db().queryMany("SELECT id FROM secret_retirements")).toEqual([]);

    // Nothing is left to move, so a second pass and the sweep are no-ops.
    expect(await retireDeletedOrganizationSecrets(env)).toEqual({
      retired: 0,
      waiting: 0,
      failed: 0,
    });
  });

  it("rolls every move back when a later write fails", async () => {
    await seedSecrets();
    await markDeleted();
    const before = {
      credentials: await credentials(),
      connections: await db().queryMany(
        "SELECT id, status FROM custody_connections WHERE organization_id = ? ORDER BY id",
        [ORG]
      ),
      csr: await csrRow(),
    };
    // The private channel write is the retirement's last; fail it after every
    // Credential, Connection and queued version has moved.
    await db().execute(`CREATE FUNCTION test_fail_spc_erasure() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'spc erasure failed'; END $$`);
    await db().execute(`CREATE TRIGGER test_fail_spc_erasure BEFORE UPDATE ON private_channel_users
      FOR EACH ROW EXECUTE FUNCTION test_fail_spc_erasure()`);
    try {
      await expect(retireOrganizationSecrets(env, ORG)).rejects.toThrow("spc erasure failed");
    } finally {
      await db().execute("DROP TRIGGER test_fail_spc_erasure ON private_channel_users");
      await db().execute("DROP FUNCTION test_fail_spc_erasure()");
    }

    expect(await credentials()).toEqual(before.credentials);
    expect(
      await db().queryMany(
        "SELECT id, status FROM custody_connections WHERE organization_id = ? ORDER BY id",
        [ORG]
      )
    ).toEqual(before.connections);
    expect(await db().queryMany("SELECT id FROM secret_retirements")).toEqual([]);
    expect(await csrRow()).toEqual(before.csr);
  });

  it("stops a pending Fireblocks request and waits until it can no longer be cancelled", async () => {
    await seedSecrets();
    const id = await pendingSigningProposal();
    await markDeleted();

    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({
      outcome: "awaiting_custody_work",
    });
    // Refused, so the reconciliation worker cancels it at Fireblocks with the
    // Credential this run left active.
    expect((await signingProposals().require(id)).state).toMatchObject({
      providerPhase: "pending",
      authorizationState: "refused",
    });
    expect(await credentials()).toContainEqual(
      expect.objectContaining({ id: "cred_fb", status: "active" })
    );

    const claimed = await signingProposals().claimCancellation(id);
    if (!claimed) throw new Error("Expected the refused request to be cancellable");
    await signingProposals().recordCancellation(id, claimed.state.cancelAttempt, "cancel_accepted");
    await signingProposals().observe(id, {
      providerId: "provider-id",
      phase: "cancelled",
      providerStatus: "CANCELLED",
    });
    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({ outcome: "retired" });
    expect(await credentials()).toContainEqual(
      expect.objectContaining({ id: "cred_fb", status: "deactivated" })
    );
  });

  it("retains credentials until an async program call has a definitive outcome", async () =>
    inSandboxScope(async () => {
      await seedSecrets();
      const executions = new CustodyAsyncTransactionsRepository(db(), {
        organizationId: ORG,
        projectId: PROJECT,
      });
      const row = await executions.prepare({
        externalId: "async-deleted",
        custodyWalletId: "wallet_fb",
        movement: "earn.withdraw",
        binding: {
          provider: "fireblocks",
          walletId: "fb_0",
          sourceAddress: TEST_CUSTODY_PUBLIC_KEY,
          account: { mode: "byok", connectionId: "conn_fb", accountFingerprint: "workspace" },
        },
        unsignedTransaction: "AQ==",
        fingerprint: "prepared",
        principal: null,
        resolvedLookupAccounts: {},
        approvalDeadline: new Date(Date.now() + 60_000),
        reserve: null,
      });
      await markDeleted();
      expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({
        outcome: "awaiting_custody_work",
      });
      await executions.refused(row, "not_sent");
      expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({ outcome: "retired" });
      await expect(
        executions.prepare({
          externalId: "after-retirement",
          custodyWalletId: "wallet_fb",
          movement: "earn.withdraw",
          binding: row.binding,
          unsignedTransaction: "AQ==",
          fingerprint: "prepared",
          principal: null,
          resolvedLookupAccounts: {},
          approvalDeadline: row.approval_deadline,
          reserve: null,
        })
      ).rejects.toThrow("Custody Connection is unavailable");
    }));

  it("waits on an active transfer proposal and asks the recovery sweep to recheck it", async () => {
    await seedSecrets();
    const { proposal } = await seedFireblocksTransfer(db(), {
      id: "ptx_deleted",
      organizationId: ORG,
      projectId: PROJECT,
      custodyWalletId: "wallet_fb",
    });
    await markDeleted();

    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({
      outcome: "awaiting_custody_work",
    });
    const rechecked = await db().queryOne<{ recheck_requested_at: string | null }>(
      "SELECT recheck_requested_at FROM custody_proposals WHERE id = ?",
      [proposal.id]
    );
    expect(rechecked?.recheck_requested_at).not.toBeNull();

    await db().execute("UPDATE custody_proposals SET status = 'archived' WHERE id = ?", [
      proposal.id,
    ]);
    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({ outcome: "retired" });
  });

  it("refuses a sign-only request that waited on a retirement holding its Connection", async () => {
    await seedSecrets();
    await markDeleted();
    const held = await holdRetirementPastItsCheck();

    const creating = pendingSigningProposal();
    await untilLockBlocked("INSERT INTO custody_proposals");
    held.release();

    expect(await held.retirement).toMatchObject({ outcome: "retired" });
    await expect(creating).rejects.toThrow("Fireblocks proposal wallet is unavailable");
  });

  it("refuses a sign-only request from a revision without the repository guard", async () => {
    await seedSecrets();
    // A finished request the previous revision's insert copies; it holds nothing up.
    const finished = await pendingSigningProposal();
    await db().execute("UPDATE custody_proposals SET status = 'archived' WHERE id = ?", [finished]);
    await markDeleted();
    const held = await holdRetirementPastItsCheck();

    // The previous revision's insert names the Connection without locking or
    // checking it.
    const creating = db().execute(
      `INSERT INTO custody_proposals
       SELECT (jsonb_populate_record(NULL::custody_proposals, to_jsonb(p)
         || '{"id": "fbp_previous_revision", "request_id": "req_previous", "status": "active"}'::jsonb)).*
       FROM custody_proposals p WHERE p.id = ?`,
      [finished]
    );
    await untilLockBlocked("INSERT INTO custody_proposals");
    held.release();

    expect(await held.retirement).toMatchObject({ outcome: "retired" });
    await expect(creating).rejects.toThrow("deactivated custody connection");
  });

  it("waits on an unfinished Earn operation bound to a provider proposal", async () => {
    await seedSecrets();
    await db().execute(
      `INSERT INTO operations
         (id, organization_id, project_id, environment, kind, status, intent, source, principal,
          action_principal, request_key, fingerprint, action_id, terms)
       VALUES ('op_deleted', ?, ?, 'sandbox', 'earn.withdraw', 'submitted',
         '{"kind": "earn.withdraw"}', '{}', '{}', '{}', 'req', 'fp', 'act_1', '{}')`,
      [ORG, PROJECT]
    );
    await db().execute(
      `INSERT INTO operation_attempts
         (id, operation_id, organization_id, project_id, environment, action_id, action_version,
          principal, proposal_binding)
       VALUES ('opa_deleted', 'op_deleted', ?, ?, 'sandbox', 'act_1', 1, '{}', '{"provider": "fireblocks"}')`,
      [ORG, PROJECT]
    );
    await markDeleted();

    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({
      outcome: "awaiting_custody_work",
    });

    await db().execute(
      "UPDATE operations SET status = 'completed', next_action = NULL WHERE id = 'op_deleted'"
    );
    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({ outcome: "retired" });
  });

  it("keeps a Rings connection until its submitted operation settles", async () => {
    await seedSecrets();
    await db().execute(
      `INSERT INTO helius_rings_wallets (id, organization_id, project_id, sdp_wallet_id, name)
       VALUES ('hrw_deleted', ?, ?, 'sdpw_deleted', 'Treasury')`,
      [ORG, PROJECT]
    );
    await db().execute(
      `INSERT INTO helius_rings_operations
         (id, organization_id, project_id, wallet_id, rings_connection_id, op_type, state,
          intent_key, ring_program_id)
       VALUES ('hrop_deleted', ?, ?, 'hrw_deleted', 'hrconn_deleted', 'shield', 'indexing',
         'sha256:hrop_deleted', 'RingProgram1111111111111111111111111111111')`,
      [ORG, PROJECT]
    );
    await markDeleted();

    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({
      outcome: "awaiting_custody_work",
    });
    expect(
      await db().queryOne("SELECT status FROM helius_rings_connections WHERE id = 'hrconn_deleted'")
    ).toEqual({ status: "active" });

    // A signed failure may have landed, so it still waits for reconciliation.
    await db().execute(
      "UPDATE helius_rings_operations SET state = 'failed', failure_code = 'manual_reconciliation_required', failure_message = 'test', retryable = FALSE, outer_tx_signature = 'sig' WHERE id = 'hrop_deleted'"
    );
    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({
      outcome: "awaiting_custody_work",
    });
    // A failure that never signed or submitted reaches no chain and stops the wait.
    await db().execute(
      "UPDATE helius_rings_operations SET outer_tx_signature = NULL WHERE id = 'hrop_deleted'"
    );
    expect(await retireOrganizationSecrets(env, ORG)).toMatchObject({ outcome: "retired" });
  });

  it("waits on an unsigned Rings operation only while its preparation may still be running", async () => {
    await seedSecrets();
    await db().execute(
      `INSERT INTO helius_rings_wallets (id, organization_id, project_id, sdp_wallet_id, name)
       VALUES ('hrw_deleted', ?, ?, 'sdpw_deleted', 'Treasury')`,
      [ORG, PROJECT]
    );
    await db().execute(
      `INSERT INTO helius_rings_operations
         (id, organization_id, project_id, wallet_id, rings_connection_id, op_type, state,
          intent_key, ring_program_id)
       VALUES ('hrop_draft', ?, ?, 'hrw_deleted', 'hrconn_deleted', 'shield', 'preparing',
         'sha256:hrop_draft', 'RingProgram1111111111111111111111111111111')`,
      [ORG, PROJECT]
    );
    await markDeleted();

    expect(await retireOrganizationSecrets(env, ORG)).toEqual({
      outcome: "awaiting_custody_work",
      waitingMs: expect.any(Number),
    });
    await db().execute(
      "UPDATE helius_rings_operations SET updated_at = 'unreadable' WHERE id = 'hrop_draft'"
    );
    await db().execute("UPDATE organizations SET deleted_at = 'unreadable' WHERE id = ?", [ORG]);
    // The wait goes on with an unknown age, which may already be past a day.
    const info = vi.spyOn(getLogger(), "info");
    const warn = vi.spyOn(getLogger(), "warn");
    expect(await retireDeletedOrganizationSecrets(env)).toEqual({
      retired: 0,
      waiting: 1,
      failed: 0,
    });
    expect(info).toHaveBeenCalledWith(
      { organizationId: ORG, waitingMs: null },
      "deleted_organization_secrets_awaiting_custody_work"
    );
    expect(warn).toHaveBeenCalledWith(
      { waiting: 1, oldestWaitingMs: null, unknownWaits: 1, blockedByUnreadableDeadlines: 0 },
      "deleted_organization_secrets_wait_summary"
    );
    // A crash left it behind and nothing advances it: no bytes, so no chain to
    // reconcile against, and the wait ends.
    await db().execute(
      `UPDATE helius_rings_operations
          SET updated_at = to_char(timezone('UTC', now() - interval '31 minutes'), 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = 'hrop_draft'`
    );
    await db().transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      const store = new DeletedOrganizationSecretsStore(asTransactionalClient(tx));
      expect(await store.retire(ORG)).toMatchObject({ outcome: "retired" });
    });
  });
});

describe("retireDeletedOrganizationSecrets", () => {
  it("leaves another organization's secrets untouched", async () => {
    const other = "org_deleted_secrets_other";
    await db().execute(
      `INSERT INTO organizations (id, name, slug, tier, status)
       VALUES (?, 'Other', 'deleted-secrets-other', 'enterprise', 'active')`,
      [other]
    );
    await seedDefaultProjects(db(), {
      organizationId: other,
      createdBy: USER,
      members: [],
      ids: { sandbox: `${PROJECT}_other`, production: `${PROJECT}_other_production` },
    });
    await db().execute(
      `INSERT INTO provider_credentials (
         id, organization_id, project_id, provider, label, scope, source, secret_ref,
         secret_version_ref, credential_fingerprint, status, created_by
       ) VALUES ('cred_other', ?, ?, 'privy', 'Other', 'project', 'stored', ?, ?, ?, 'active', ?)`,
      [
        other,
        `${PROJECT}_other`,
        secretRef("cred_other"),
        versionRef("cred_other"),
        testCredentialFingerprint("privy", "cred_other"),
        USER,
      ]
    );
    await seedSecrets();
    await markDeleted();

    expect(await retireDeletedOrganizationSecrets(env)).toMatchObject({ retired: 1 });
    expect(
      await db().queryOne(
        "SELECT status, secret_retention_expires_at FROM provider_credentials WHERE id = 'cred_other'"
      )
    ).toEqual({ status: "active", secret_retention_expires_at: null });
  });

  it("retires an organization whose only secret is a CSR still generating its key", async () => {
    await db().execute(
      `INSERT INTO fireblocks_csr_requests (id, status, organization_id, project_id,
         idempotency_key, provider_credential_id, created_by, expires_at)
       VALUES ('csr_only', 'generating', ?, ?, 'csr-only', 'pcred_csr_only', ?,
         '2999-01-01T00:00:00.000Z')`,
      [ORG, PROJECT, USER]
    );
    await markDeleted();

    expect(await retireDeletedOrganizationSecrets(env)).toEqual({
      retired: 1,
      waiting: 0,
      failed: 0,
    });
    expect(
      await db().queryOne(
        "SELECT expires_at <= sdp_iso_now() AS expired FROM fireblocks_csr_requests WHERE id = 'csr_only'"
      )
    ).toEqual({ expired: true });
  });
});
