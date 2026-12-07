import {
  canCancelCustodySigningProposal,
  hasUnalertedCustodyProposalRefusal,
} from "@sdp/types/custody-proposals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { TEST_CUSTODY_PUBLIC_KEY } from "@/test/fixtures/custody";
import { seedByokCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { persistCustodyProposalTransition } from "./custody-proposal-lifecycle";
import { FireblocksProposalsRepository } from "./fireblocks-proposals.repository";

const scope = { organizationId: "org_sign_only", projectId: "prj_sign_only" };
const db = () => getDb(env);
const repo = () => new FireblocksProposalsRepository(db(), scope);
const now = () => new Date().toISOString();
async function create() {
  return repo().create({
    connectionId: "conn_sign_only",
    walletId: "fb_0",
    accountFingerprint: "account",
    sourceAddress: TEST_CUSTODY_PUBLIC_KEY,
    operation: "PROGRAM_CALL",
    assetId: "SOL_TEST",
    movement: "recurring.collect",
    deadline: new Date(Date.now() + 75_000).toISOString(),
    requestId: "req_sign_only",
  });
}
async function pending() {
  const id = await create();
  await repo().observe(id, "provider-id", "PENDING_AUTHORIZATION");
  return id;
}

beforeEach(async () => {
  await seedTestDatabase(env);
  await db().execute(
    "INSERT INTO organizations (id, name, slug, status) VALUES (?, 'Signing', 'sign-only', 'active')",
    [scope.organizationId]
  );
  await db().execute(
    "INSERT INTO users (id, email, email_verified, status) VALUES ('usr_sign_only', 'sign-only@example.com', 1, 'active')"
  );
  await seedDefaultProjects(db(), {
    organizationId: scope.organizationId,
    createdBy: "usr_sign_only",
    members: [],
    ids: { sandbox: scope.projectId, production: "prj_sign_only_prod" },
  });
  await db().execute(
    `INSERT INTO provider_credentials
    (id, organization_id, project_id, provider, label, scope, source, storage_backend, encrypted_secret_payload, status, credential_version)
    VALUES ('cred_sign_only', ?, ?, 'fireblocks', 'Test', 'project', 'stored', 'encrypted_db', 'not-read', 'active', 1)`,
    [scope.organizationId, scope.projectId]
  );
  await db().execute(
    `INSERT INTO custody_connections
    (id, organization_id, project_id, provider, scope, provider_credential_id, provider_credential_scope_key, status)
    VALUES ('conn_sign_only', ?, ?, 'fireblocks', 'project', 'cred_sign_only', ?, 'pending')`,
    [scope.organizationId, scope.projectId, scope.projectId]
  );
  await seedByokCustodyWallet(db(), {
    ...scope,
    provider: "fireblocks",
    custodyConnectionId: "conn_sign_only",
    id: "wallet_sign_only",
    walletId: "fb_0",
    publicKey: TEST_CUSTODY_PUBLIC_KEY,
  });
});
afterEach(() => vi.restoreAllMocks());

describe("canonical sign-only proposals", () => {
  it("persists the request deadline, movement and correlation before submission with no payment", async () => {
    const id = await create();
    expect(await repo().require(id)).toMatchObject({
      id,
      kind: "sign_only",
      payment_transfer_id: null,
      movement: "recurring.collect",
      request_id: "req_sign_only",
      signing_origin: "request",
      state: { providerPhase: "submitting", authorizationState: "authorized" },
      version: 1,
    });
    expect(Date.parse((await repo().require(id)).signing_deadline) - Date.now()).toBeGreaterThan(
      70_000
    );
    expect(await db().queryOne("SELECT count(*)::int AS count FROM payment_transfers")).toEqual({
      count: 0,
    });
  });

  it.each(["PENDING_ENRICHMENT", "FUTURE_PROVIDER_STATUS"])(
    "stores open provider text %s without deriving cancellation from it",
    async (status) => {
      const id = await create();
      await repo().observe(id, "provider-id", status);
      const row = await repo().require(id);
      expect(row.state.providerStatus).toBe(status);
      expect(canCancelCustodySigningProposal(row.state)).toBe(status === "PENDING_ENRICHMENT");
    }
  );

  it("withholds signatures after operator cancellation without payment effects or an alert", async () => {
    const id = await pending();
    await repo().requestCancellation(id, "operator_cancelled");
    const attempt = required(await repo().claimCancellation(id));
    await repo().recordCancellation(id, attempt.state.cancelAttempt, "cancel_accepted");
    expect((await repo().require(id)).state.providerPhase).toBe("pending");
    expect(await repo().observe(id, "provider-id", "SIGNED")).toBe(false);
    const row = await repo().require(id);
    expect(row.state).toMatchObject({
      providerPhase: "signed",
      authorizationState: "cancel_acknowledged",
      refusal: { reason: "operator_cancelled" },
    });
    expect(hasUnalertedCustodyProposalRefusal(row.state)).toBe(false);
    expect(await db().queryOne("SELECT count(*)::int AS count FROM payment_transfers")).toEqual({
      count: 0,
    });
  });

  it("expires an ambiguous submission before accepting a late signature", async () => {
    const id = await create();
    await db().execute("UPDATE custody_proposals SET signing_deadline = ? WHERE id = ?", [
      new Date(Date.now() - 1).toISOString(),
      id,
    ]);
    expect(await repo().observe(id, "provider-id", "SIGNED")).toBe(false);
    expect((await repo().require(id)).state).toMatchObject({
      providerPhase: "signed",
      authorizationState: "refused",
      refusal: { reason: "deadline_elapsed" },
    });
  });

  it("retries ambiguous cancellation after cooldown and ignores the previous attempt result", async () => {
    const id = await pending();
    await repo().requestCancellation(id, "operator_cancelled");
    const first = required(await repo().claimCancellation(id));
    await repo().recordCancellation(id, first.state.cancelAttempt, "cancel_ambiguous");
    expect(await repo().claimCancellation(id)).toBeNull();
    await db().execute("UPDATE custody_proposals SET cancel_requested_at = ? WHERE id = ?", [
      new Date(Date.now() - 301_000).toISOString(),
      id,
    ]);
    const second = required(await repo().claimCancellation(id));
    expect(second.state.cancelAttempt).toBe(first.state.cancelAttempt + 1);
    await repo().recordCancellation(id, first.state.cancelAttempt, "cancel_accepted");
    expect((await repo().require(id)).state.authorizationState).toBe("cancel_requested");
    await repo().recordCancellation(id, second.state.cancelAttempt, "cancel_accepted");
    expect((await repo().require(id)).state).toMatchObject({
      providerPhase: "pending",
      authorizationState: "cancel_acknowledged",
    });
  });

  it("keeps a signature that won before a later cancellation and stale observation", async () => {
    const id = await pending();
    expect(await repo().observe(id, "provider-id", "SIGNED")).toBe(true);
    const signed = await repo().require(id);
    expect(await repo().requestCancellation(id, "operator_cancelled")).toBe(false);
    expect(await repo().observe(id, "provider-id", "PENDING_AUTHORIZATION")).toBe(false);
    expect(await repo().require(id)).toEqual(signed);
  });

  it("serializes concurrent cancellation and signature acceptance to one valid winner", async () => {
    const id = await pending();
    const [cancelled, accepted] = await Promise.all([
      repo().requestCancellation(id, "operator_cancelled"),
      repo().observe(id, "provider-id", "SIGNED"),
    ]);
    expect(cancelled).toBe(!accepted);
    const row = await repo().require(id);
    expect(row.state.providerPhase).toBe("signed");
    expect(row.state.authorizationState).toBe(accepted ? "authorized" : "refused");
  });

  it("rejects a stale lifecycle CAS after cancellation wins", async () => {
    const id = await pending();
    const old = await repo().require(id);
    await repo().requestCancellation(id, "operator_cancelled");
    expect(
      await db().transaction((tx) =>
        persistCustodyProposalTransition(tx, {
          id,
          ...scope,
          kind: "sign_only",
          expectedVersion: old.version,
          state: old.state,
          event: {
            type: "observed",
            phase: "signed",
            at: now(),
            providerTransactionId: "provider-id",
            providerStatus: "SIGNED",
            providerSubStatus: null,
          },
        })
      )
    ).toBeNull();
    expect((await repo().require(id)).state.authorizationState).toBe("refused");
  });

  it("refuses cross-project reads and writes, and changed provider identity", async () => {
    const id = await pending();
    const before = await repo().require(id);
    const foreign = new FireblocksProposalsRepository(db(), {
      ...scope,
      projectId: "prj_sign_only_prod",
    });
    expect(await foreign.get(id)).toBeNull();
    await expect(foreign.requestCancellation(id, "operator_cancelled")).rejects.toThrow(
      "not found"
    );
    await expect(repo().observe(id, "different-provider", "SIGNED")).rejects.toThrow(
      "identity changed"
    );
    expect(
      await runWithTenantDatabaseIdentity({ organizationId: "foreign_org" }, () => repo().get(id))
    ).toBeNull();
    expect(await repo().require(id)).toEqual(before);
  });

  it("rolls back the canonical transition when its old-revision projection fails", async () => {
    const id = await pending();
    const before = await repo().require(id);
    await db().execute(`CREATE FUNCTION fail_signing_projection() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'projection unavailable'; END $$`);
    await db().execute(`CREATE TRIGGER fail_signing_projection BEFORE UPDATE ON fireblocks_signing_proposals
      FOR EACH ROW EXECUTE FUNCTION fail_signing_projection()`);
    try {
      await expect(repo().requestCancellation(id, "operator_cancelled")).rejects.toThrow(
        "projection unavailable"
      );
      expect(await repo().require(id)).toEqual(before);
    } finally {
      await db().execute("DROP TRIGGER fail_signing_projection ON fireblocks_signing_proposals");
      await db().execute("DROP FUNCTION fail_signing_projection()");
    }
  });

  it("adopts old-writer rows and exchanges cancellation intent in both directions", async () => {
    await db().execute(
      `INSERT INTO fireblocks_signing_proposals
      (id, organization_id, project_id, custody_wallet_id, connection_id, account_fingerprint, vault_account_id,
       source_address, asset_id, operation, provider_transaction_id, status)
      VALUES ('old-signing', ?, ?, 'wallet_sign_only', 'conn_sign_only', 'account', '0', ?, 'SOL_TEST', 'RAW', 'old-provider', 'PENDING_AUTHORIZATION')`,
      [scope.organizationId, scope.projectId, TEST_CUSTODY_PUBLIC_KEY]
    );
    expect(await repo().require("old-signing")).toMatchObject({
      signing_origin: "legacy",
      movement: null,
      state: { providerPhase: "pending" },
    });
    await db().execute(
      "UPDATE fireblocks_signing_proposals SET cancel_requested_at = sdp_iso_now() WHERE id = 'old-signing'"
    );
    expect(await repo().observe("old-signing", "old-provider", "SIGNED")).toBe(false);
    const id = await pending();
    await repo().requestCancellation(id, "operator_cancelled");
    expect(
      await db().queryOne(
        "SELECT cancel_requested_at FROM fireblocks_signing_proposals WHERE id = ?",
        [id]
      )
    ).toEqual({ cancel_requested_at: expect.any(String) });
  });

  it("preserves old signatures completed within the deadline despite later legacy polls", async () => {
    await db().execute(
      `INSERT INTO fireblocks_signing_proposals
      (id, organization_id, project_id, custody_wallet_id, connection_id, account_fingerprint, vault_account_id,
       source_address, asset_id, operation, provider_transaction_id, status, created_at, finished_at, updated_at)
      VALUES ('old-signed', ?, ?, 'wallet_sign_only', 'conn_sign_only', 'account', '0', ?, 'SOL_TEST', 'RAW',
        'old-provider', 'SIGNED', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:30.000Z', '2026-01-02T00:00:00.000Z')`,
      [scope.organizationId, scope.projectId, TEST_CUSTODY_PUBLIC_KEY]
    );
    expect((await repo().require("old-signed")).state).toMatchObject({
      providerPhase: "signed",
      authorizationState: "authorized",
      refusal: null,
    });
  });

  it("pages unadopted history correctly when a viewer opens a later page first", async () => {
    await db().execute(
      `INSERT INTO fireblocks_signing_proposals
      (id, organization_id, project_id, custody_wallet_id, connection_id, account_fingerprint,
       vault_account_id, source_address, asset_id, operation, created_at, updated_at)
      SELECT 'history_' || lpad(n::text, 3, '0'), ?, ?, 'wallet_sign_only', 'conn_sign_only', 'account',
        '0', ?, 'SOL_TEST', 'RAW', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      FROM generate_series(1, 50) n`,
      [scope.organizationId, scope.projectId, TEST_CUSTODY_PUBLIC_KEY]
    );
    const page = await repo().list("wallet_sign_only", 40);
    expect(page.map((row) => row.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `history_${String(10 - index).padStart(3, "0")}`)
    );
    expect(await repo().list("wallet_sign_only", 40)).toEqual(page);
    expect(await repo().list("foreign-wallet", 0)).toEqual([]);
  });

  it("enforces kind/payment and sign-only context constraints in PostgreSQL", async () => {
    const id = await create();
    await expect(
      db().execute("UPDATE custody_proposals SET kind = 'transfer' WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
    await expect(
      db().execute("UPDATE custody_proposals SET signing_deadline = NULL WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
    await expect(
      db().execute("UPDATE custody_proposals SET signing_origin = NULL WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
    await expect(
      db().execute("UPDATE custody_proposals SET movement = NULL WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
  });
});
