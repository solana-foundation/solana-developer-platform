import { beforeEach, describe, expect, it } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import type { CurrentRedemptionReleaseInput } from "@/db/repositories/earn-redemption-release.repository";
import {
  type CreateSignedQueuedWithdrawalRequestInput,
  createPostgresEarnVaultWithdrawalRequestsRepository,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import {
  createOperationsRepository,
  type OperationScope,
} from "@/db/repositories/operations.repository";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";

const OWNER = "7YfHastraReleaseOwner11111111111111111111111";
const VAULT = "8VfHastraReleaseVault11111111111111111111111";
const TOKEN = "9VfHastraReleaseToken11111111111111111111111";
const SHARES = "AVfHastraReleaseShares1111111111111111111111";
const INTERMEDIATE = "BVfHastraReleaseWylds1111111111111111111111";
const PDA = "CVfHastraReleaseRequest111111111111111111111";
const USER = "user_redemption_release";
const scope: OperationScope = {
  organizationId: "org_release",
  projectId: "prj_org_release_sandbox",
  environment: "sandbox",
};
const foreign: OperationScope = {
  organizationId: "org_release_other",
  projectId: "prj_org_release_other_sandbox",
  environment: "sandbox",
};
const position = (s: OperationScope) => `position_${s.organizationId}`;
const queues = () => createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
const operations = () => createOperationsRepository(getDb(env));
/** Record finality, saying which redemption history proved the release closed. */
const finalize = (
  input: CurrentRedemptionReleaseInput,
  closedCreationSignature: string | null = null
) => queues().recordCurrentRedemptionReleaseFinalized({ ...input, closedCreationSignature });

async function prepare(id: string, s = scope, releaseCreationSignature?: string) {
  await queues().createWalletTransaction({
    ...s,
    id,
    provider: "hastra",
    positionId: position(s),
    action: "cancel",
    operationOnly: true,
    ownerAddress: OWNER,
    vaultAddress: VAULT,
    tokenMint: TOKEN,
    shareMint: SHARES,
    requestAddress: PDA,
    mechanism: "operator_redemption",
    shareDecimals: 6,
    assetDecimals: 6,
    intermediateMint: INTERMEDIATE,
    releaseCreationSignature,
    releaseAmount: releaseCreationSignature ? "10" : undefined,
    unsignedTransaction: "AQ==",
    lastValidBlockHeight: "1000",
  });
  const { record } = await operations().createOrReplay({
    ...s,
    source: { ownerAddress: OWNER },
    intent: { kind: "earn.withdraw", positionId: position(s), amount: { kind: "all" } },
    principal: { kind: "member", userId: USER },
    requestKey: id,
    fingerprint: id,
    prepared: {
      nextAction: {
        type: "sign_transaction",
        transaction: "AQ==",
        lastValidBlockHeight: "1000",
        expiresAt: null,
      },
      buildRef: { kind: "earn.queued_transaction", id },
      terms: {
        expiresAt: null,
        estimate: null,
        minimum: null,
        fees: null,
        options: [
          {
            id: "release_current_redemption",
            mechanism: "release_current_redemption",
            label: "Release current redemption",
            settlement: "instant",
            estimatedSeconds: null,
          },
        ],
      },
    },
  });
  const claim = await operations().claimAction(s, record.operation.id, record.operation);
  const signed = {
    stage: "fully_signed" as const,
    signedTransaction: `signed-${id}`,
    signature: `signature-${id}`,
    lastValidBlockHeight: "1000",
  };
  return { claim, signed, input: { ...s, transactionId: id, attemptId: claim.attempt.id } };
}
async function lease() {
  return getDb(env).queryOne<{ lease_token: string; occupied: boolean; expires_at: string }>(
    "SELECT lease_token, occupied, expires_at FROM earn_vault_withdrawal_request_pda_leases WHERE environment = 'sandbox' AND request_address = ?",
    [PDA]
  );
}
async function pendingRequest(id = "historical_A", repository = queues()) {
  const input = {
    ...scope,
    id: `reservation_${id}`,
    provider: "hastra",
    vaultAddress: VAULT,
    ownerAddress: OWNER,
    requestAddress: PDA,
    clientRequestId: id,
    idempotencyFingerprint: id,
    expiresAt: "2099-01-01T00:00:00.000Z",
    mechanism: "operator_redemption" as const,
  };
  await repository.acquireRequestReservation(input);
  await repository.createSignedRequest({
    ...input,
    requestId: id,
    actionId: `action_${id}`,
    positionId: position(scope),
    tokenMint: TOKEN,
    shareMint: SHARES,
    shares: "10",
    quotedAssets: "10",
    shareDecimals: 6,
    assetDecimals: 6,
    intermediateMint: INTERMEDIATE,
    intermediateAmount: "10",
    signature: `request_signature_${id}`,
    signedTransaction: "AQ==",
    lastValidBlockHeight: "900",
    pdaLeaseToken: input.id,
  });
  await repository.advanceRequest({
    organizationId: scope.organizationId,
    withdrawalRequestId: id,
    toStatus: "pending",
  });
  return id;
}
async function retainedParBuild(
  id: string,
  repository = queues(),
  discovered = false
): Promise<CreateSignedQueuedWithdrawalRequestInput> {
  const strategyId = "strategy_release_hastra";
  if (discovered)
    await getDb(env).execute(
      `INSERT INTO earn_strategies (id, provider, provider_reference, name, source_kind,
      deposit_mints, share_mint, apy_type, liquidity_term, environment, host_cluster)
     VALUES (?, 'hastra', ?, 'Hastra', 'vault', ?::jsonb, ?, 'variable', 'delayed', 'sandbox', 'devnet')
     ON CONFLICT DO NOTHING`,
      [strategyId, VAULT, JSON.stringify([TOKEN]), SHARES]
    );
  await repository.createWalletTransaction({
    ...scope,
    id,
    provider: "hastra",
    positionId: discovered ? null : position(scope),
    strategyId: discovered ? strategyId : undefined,
    action: "request",
    mechanism: "operator_redemption",
    ownerAddress: OWNER,
    vaultAddress: VAULT,
    tokenMint: TOKEN,
    shareMint: SHARES,
    requestAddress: PDA,
    shares: "10",
    quotedAssets: "10",
    shareDecimals: 6,
    assetDecimals: 6,
    intermediateMint: INTERMEDIATE,
    intermediateAmount: "10",
    unsignedTransaction: "AQ==",
    lastValidBlockHeight: "1000",
    currentBlockHeight: "100",
  });
  return {
    ...scope,
    provider: "hastra",
    requestId: `request_${id}`,
    actionId: `action_${id}`,
    positionId: discovered ? `discovered:${strategyId}` : position(scope),
    ...(discovered
      ? {
          discoveredPosition: {
            ...scope,
            provider: "hastra",
            strategyId,
            strategyReference: VAULT,
            tokenMint: TOKEN,
            shareMint: SHARES,
            label: "Hastra",
            source: { ownerAddress: OWNER },
          },
        }
      : {}),
    ownerAddress: OWNER,
    vaultAddress: VAULT,
    tokenMint: TOKEN,
    shareMint: SHARES,
    requestAddress: PDA,
    mechanism: "operator_redemption",
    shares: "10",
    quotedAssets: "10",
    shareDecimals: 6,
    assetDecimals: 6,
    intermediateMint: INTERMEDIATE,
    intermediateAmount: "10",
    signature: `signature_${id}`,
    signedTransaction: "AQ==",
    lastValidBlockHeight: "1000",
    clientRequestId: id,
    idempotencyFingerprint: id,
    pdaLeaseToken: id,
    walletTransactionId: id,
  };
}

async function fail(prepared: Awaited<ReturnType<typeof prepare>>) {
  return operations().transition(scope, prepared.claim, {
    status: "failed",
    nextAction: null,
    resourceRef: null,
    error: { code: "TRANSACTION_FAILED", message: "Definitive rejection" },
  });
}

/** A request's creation operation, stored superseded as an earlier revision wrote it. */
async function supersededOperation(requestId: string) {
  const { record } = await operations().createOrReplay({
    ...scope,
    source: { ownerAddress: OWNER },
    intent: { kind: "earn.withdraw", positionId: position(scope), amount: { kind: "all" } },
    principal: { kind: "member", userId: USER },
    requestKey: `creation_${requestId}`,
    fingerprint: `creation_${requestId}`,
    prepared: {
      nextAction: {
        type: "sign_transaction",
        transaction: "AQ==",
        lastValidBlockHeight: "900",
        expiresAt: null,
      },
      buildRef: { kind: "earn.queued_transaction", id: `creation_${requestId}` },
      terms: {
        expiresAt: null,
        estimate: null,
        minimum: null,
        fees: null,
        options: [
          {
            id: "operator_redemption",
            mechanism: "operator_redemption",
            label: "Request redemption",
            settlement: "delayed",
            estimatedSeconds: null,
          },
        ],
      },
    },
  });
  const claim = await operations().claimAction(scope, record.operation.id, record.operation);
  return operations().transition(scope, claim, {
    status: "failed",
    nextAction: null,
    resourceRef: { kind: "earn.withdrawal_request", id: requestId },
    error: { code: "REDEMPTION_SUPERSEDED", message: "Tracking ended without proof of a payout" },
  });
}

describe("current redemption release storage", () => {
  async function acceptedAsyncRelease() {
    await pendingRequest();
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim);
    await getDb(env).transaction((tx) => operations().markAsyncDispatchStarted(scope, p.claim, tx));
    await seedManagedCustodyWallet(getDb(env), {
      ...scope,
      provider: "fireblocks",
      id: "release_async_wallet",
      publicKey: "11111111111111111111111111111111",
    });
    await getDb(env).execute(
      `INSERT INTO custody_async_transactions
       (id, organization_id, project_id, environment, custody_wallet_id, external_id, movement,
        binding, approval_deadline, unsigned_transaction, fingerprint, principal, status,
        provider_transaction_id, signature, verification_status)
       VALUES ('release_async', ?, ?, ?, 'release_async_wallet', ?, 'earn.queued_withdraw_cancel',
        '{}'::jsonb, now(), 'AQ==', 'release', 'null'::jsonb, 'completed', 'provider-release',
        'landed-release-signature', 'refused')`,
      [scope.organizationId, scope.projectId, scope.environment, p.claim.attempt.id]
    );
    return p;
  }

  it("keeps a disputed release open across revisions even with its matching custody reference", async () => {
    const p = await acceptedAsyncRelease();
    await expect(fail(p)).rejects.toThrow("Async custody execution still requires observation");
    await expect(
      operations().transition(scope, p.claim, {
        status: "failed",
        resourceRef: { kind: "custody.async_transaction", id: "release_async" },
        nextAction: null,
        error: { code: "CUSTODY_EXECUTION_REFUSED", message: "Receipt requires reconciliation" },
      })
    ).rejects.toThrow("Async custody execution still requires observation");
    expect(await lease()).toMatchObject({ lease_token: "release_1", occupied: true });
  });

  it("a previous worker cannot expire a verified release after handoff", async () => {
    const p = await acceptedAsyncRelease();
    await getDb(env).execute(
      "UPDATE custody_async_transactions SET verification_status = 'verified', verified_transaction = ?, executed_block_height = '41' WHERE id = 'release_async'",
      [p.signed.signedTransaction]
    );
    await operations().recordSignedAttempt(scope, p.claim, p.signed);
    const resourceRef = { kind: "earn.redemption_release", id: p.input.transactionId };
    await operations().transition(scope, p.claim, {
      status: "submitted",
      resourceRef,
      nextAction: { type: "wait", reason: "Observing release" },
      error: null,
    });
    for (const status of ["failed", "completed"] as const) {
      await expect(
        operations().transition(scope, p.claim, {
          status,
          resourceRef,
          nextAction: null,
          error: null,
        })
      ).rejects.toThrow("Async custody execution still requires observation");
    }
    expect(await lease()).toMatchObject({ lease_token: "release_1", occupied: true });
    await finalize(p.input);
    await expect(
      operations().transition(scope, p.claim, {
        status: "completed",
        resourceRef,
        nextAction: null,
        error: null,
      })
    ).resolves.toMatchObject({ status: "completed" });
    expect(await lease()).toMatchObject({ occupied: false });
  });

  beforeEach(async () => {
    await seedTestDatabase(env);
    const db = getDb(env);
    await db.execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'release@example.com', 1, 'active')",
      [USER]
    );
    for (const s of [scope, foreign]) {
      await db.execute(
        "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'individual', 'active')",
        [s.organizationId, s.organizationId, s.organizationId]
      );
      await seedDefaultProjects(db, {
        organizationId: s.organizationId,
        createdBy: USER,
        members: [],
      });
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider, kind,
        owner_address, vault_address, share_mint, token_mint, label, activated_at)
        VALUES (?, ?, ?, 'sandbox', 'hastra', 'vault_direct', ?, ?, ?, ?, 'Hastra', sdp_iso_now())`,
        [position(s), s.organizationId, s.projectId, OWNER, VAULT, SHARES, TOKEN]
      );
    }
  });

  it("preparation leaves the PDA free; acceptance binds the exact attempt and signed bytes", async () => {
    const p = await prepare("release_1");
    expect(await lease()).toBeNull();
    await expect(
      queues().consumeCurrentRedemptionRelease({ ...p.input, ...p.signed })
    ).rejects.toThrow("accepted signed attempt");
    await operations().requestExecution(scope, p.claim, p.signed);
    expect(await lease()).toMatchObject({ lease_token: "release_1", occupied: true });
    await expect(
      queues().consumeCurrentRedemptionRelease({ ...p.input, ...p.signed })
    ).resolves.toMatchObject({ consumed_attempt_id: p.claim.attempt.id });
    await expect(
      queues().consumeCurrentRedemptionRelease({
        ...p.input,
        ...p.signed,
        signature: "another_signature",
      })
    ).rejects.toThrow("accepted signed attempt");
    await expect(finalize({ ...p.input, projectId: foreign.projectId })).rejects.toThrow(
      "not found"
    );
  });

  it("serializes concurrent releases across tenants and rolls back the losing acceptance", async () => {
    const first = await prepare("release_1");
    const second = await prepare("release_2", foreign);
    const results = await Promise.allSettled([
      runWithTenantDatabaseIdentity(scope, () =>
        operations().requestExecution(scope, first.claim, first.signed)
      ),
      runWithTenantDatabaseIdentity(foreign, () =>
        operations().requestExecution(foreign, second.claim, second.signed)
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const attempts = await getDb(env).queryMany<{ execution_requested_at: string | null }>(
      "SELECT execution_requested_at FROM operation_attempts ORDER BY id"
    );
    expect(attempts.filter((a) => a.execution_requested_at !== null)).toHaveLength(1);
    expect(await lease()).toMatchObject({ occupied: true, expires_at: "9999-12-31T23:59:59.999Z" });
  });

  it("keeps the lease occupied for uncertain work and blocks new requests", async () => {
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    await operations().release(scope, p.claim);
    await queues().cleanupExpiredWalletBuilds({
      environment: "sandbox",
      currentBlockHeight: "99999",
    });
    expect(await lease()).toMatchObject({ lease_token: "release_1", occupied: true });
    await expect(pendingRequest()).rejects.toThrow("redemption request");
  });

  it("restores the historical request fence after definitive failure without changing its financial row", async () => {
    await pendingRequest();
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    await fail(p);
    expect(await lease()).toMatchObject({ lease_token: "historical_A", occupied: true });
    expect(
      await getDb(env).queryOne(
        "SELECT status, cancel_signature FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
      )
    ).toEqual({ status: "pending", cancel_signature: null });
  });

  it.each([false, true])(
    "does not restore a previously released request after a later release fails (signed=%s)",
    async (signed) => {
      await pendingRequest();
      const first = await prepare("release_1");
      await operations().requestExecution(scope, first.claim, first.signed);
      await finalize(first.input);
      await operations().transition(scope, first.claim, {
        status: "queued",
        nextAction: null,
        resourceRef: null,
        error: null,
      });
      await operations().transition(scope, first.claim, {
        status: "completed",
        nextAction: null,
        resourceRef: { kind: "earn.redemption_release", id: "release_1" },
        error: null,
      });
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_request_pda_leases SET expires_at = '2000-01-01 00:00:00', reuse_not_before = '2000-01-01 00:00:00' WHERE lease_token = 'release_1'"
      );

      const second = await prepare("release_2");
      await operations().requestExecution(scope, second.claim, signed ? second.signed : undefined);
      await fail(second);

      expect(await lease()).toMatchObject({ lease_token: "release_2", occupied: false });
      await expect(
        queues().findOpenRedemptionRequest({
          ...scope,
          positionId: position(scope),
          ownerAddress: OWNER,
          custodyWalletId: null,
          creationSignature: "request_signature_historical_A",
        })
      ).resolves.toBeNull();
      await expect(
        queues().isRequestFencedByCurrentRedemptionRelease({
          ...scope,
          withdrawalRequestId: "historical_A",
        })
      ).resolves.toBe(true);
      expect(
        await getDb(env).queryOne(
          "SELECT status, closing_signature FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
        )
      ).toEqual({ status: "pending", closing_signature: null });

      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_request_pda_leases SET expires_at = '2000-01-01 00:00:00', reuse_not_before = '2000-01-01 00:00:00' WHERE lease_token = 'release_2'"
      );
      await expect(
        queues().acquireRequestReservation({
          ...scope,
          id: "fresh_redemption",
          provider: "hastra",
          vaultAddress: VAULT,
          ownerAddress: OWNER,
          requestAddress: PDA,
          clientRequestId: "fresh_redemption",
          idempotencyFingerprint: "fresh_redemption",
          expiresAt: "2099-01-01T00:00:00.000Z",
          mechanism: "operator_redemption",
        })
      ).resolves.toBeUndefined();
    }
  );

  it("keeps one immutable absence marker, and an expiry failure frees the address for a new release", async () => {
    await pendingRequest();
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    const first = await queues().recordCurrentRedemptionReleaseAbsent(p.input);
    expect(first.release_absence_observed_at).toEqual(expect.any(String));
    const again = await queues().recordCurrentRedemptionReleaseAbsent(p.input);
    expect(again.release_absence_observed_at).toBe(first.release_absence_observed_at);
    await expect(
      getDb(env).execute(
        "UPDATE earn_wallet_withdrawal_request_transactions SET release_absence_observed_at = '2000-01-01T00:00:00.000Z' WHERE id = 'release_1'"
      )
    ).rejects.toThrow("absence observation is immutable");
    await operations().transition(scope, p.claim, {
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: {
        code: "TRANSACTION_EXPIRED",
        message: "The cancellation expired before it landed",
      },
    });
    expect(
      await queues().isRequestFencedByCurrentRedemptionRelease({
        organizationId: scope.organizationId,
        environment: scope.environment,
        withdrawalRequestId: "historical_A",
      })
    ).toBe(false);
    expect(await lease()).toMatchObject({ lease_token: "historical_A", occupied: true });
    const next = await prepare("release_2");
    await operations().requestExecution(scope, next.claim, next.signed);
    expect(await lease()).toMatchObject({ lease_token: "release_2", occupied: true });
  });

  it("rejects cross-scope consumption and restores occupancy after a pre-sign refusal", async () => {
    await pendingRequest();
    const p = await prepare("release_1");
    const other = await prepare("release_other", foreign);
    await expect(
      getDb(env).execute(
        `UPDATE earn_wallet_withdrawal_request_transactions SET consumed_attempt_id = ?, consumed_at = sdp_iso_now()
       WHERE id = 'release_1'`,
        [other.claim.attempt.id]
      )
    ).rejects.toThrow("accepted operation attempt");
    await operations().requestExecution(scope, p.claim);
    await expect(finalize(p.input)).rejects.toThrow("accepted signed attempt");
    await fail(p);
    expect(await lease()).toMatchObject({ lease_token: "historical_A", occupied: true });
  });

  it("allows a terminal A before acceptance and fences its later cleanup", async () => {
    await pendingRequest();
    const p = await prepare("release_1");
    await queues().advanceRequest({
      organizationId: scope.organizationId,
      withdrawalRequestId: "historical_A",
      toStatus: "cancelled",
      closingSignature: "external_close_A",
    });
    await operations().requestExecution(scope, p.claim, p.signed);
    expect(await lease()).toMatchObject({ lease_token: "release_1", occupied: true });
  });

  it("ends active tracking from finalized release proof without changing financial history", async () => {
    await pendingRequest();
    await queues().advanceAction({
      actionId: "action_historical_A",
      organizationId: scope.organizationId,
      toStatus: "confirmed",
    });
    const requestScope = { ...scope, withdrawalRequestId: "historical_A" };
    const historical = await getDb(env).queryOne(
      "SELECT status, closing_signature, assets_paid, fulfilled_at, cancelled_at FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
    );
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    await expect(queues().findSupersedingRedemptionRelease(requestScope)).resolves.toBeNull();
    await expect(queues().getById(requestScope)).resolves.toMatchObject({
      cancel_requested_at: null,
    });
    await expect(
      queues().claimUnsettledActions({ environment: "sandbox", limit: 10 })
    ).resolves.toHaveLength(1);
    await expect(
      queues().claimOpenRequests({ environment: "sandbox", limit: 10 })
    ).resolves.toHaveLength(1);
    expect((await queues().list({ ...scope, settled: false, limit: 10 })).rows).toHaveLength(1);

    const [, staleObservation] = await Promise.all([
      finalize(p.input, "signature_of_a_later_redemption"),
      queues().advanceRequest({
        ...requestScope,
        toStatus: "fulfilled",
        assetsPaid: "10",
        closingSignature: "replacement_B_signature",
      }),
    ]);
    expect(staleObservation).toBeNull();
    await expect(queues().findSupersedingRedemptionRelease(requestScope)).resolves.toEqual({
      acceptedAt: expect.any(String),
      finalizedAt: expect.any(String),
      // History shows the release closed a later redemption, so this request is only covered.
      cancelsRequest: false,
      signature: p.signed.signature,
    });
    for (const changed of [
      { organizationId: foreign.organizationId },
      { projectId: foreign.projectId },
      { environment: "production" as const },
      { withdrawalRequestId: "foreign_request" },
    ]) {
      await expect(
        queues().findSupersedingRedemptionRelease({ ...requestScope, ...changed })
      ).resolves.toBeNull();
    }
    await expect(
      queues().claimUnsettledActions({ environment: "sandbox", limit: 10 })
    ).resolves.toEqual([]);
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET next_check_at = '2000-01-01' WHERE id = 'historical_A'"
    );
    await expect(
      queues().claimOpenRequests({ environment: "sandbox", limit: 10 })
    ).resolves.toEqual([]);
    expect((await queues().list({ ...scope, settled: false, limit: 10 })).rows).toEqual([]);
    expect(
      await getDb(env).queryOne(
        "SELECT status, closing_signature, assets_paid, fulfilled_at, cancelled_at FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
      )
    ).toEqual(historical);
    expect(await getDb(env).queryOne("SELECT COUNT(*)::int AS count FROM earn_movements")).toEqual({
      count: 0,
    });
  });

  it("says when a request's own cancellation was accepted, until it fails or lands", async () => {
    await pendingRequest();
    const request = { ...scope, withdrawalRequestId: "historical_A" };
    const requestedAt = async () => (await queues().getById(request))?.cancel_requested_at;
    const cancel = (id: string) => prepare(id, scope, "request_signature_historical_A");

    const first = await cancel("release_1");
    // A preparation nobody submitted requests nothing.
    await expect(requestedAt()).resolves.toBeNull();
    await operations().requestExecution(scope, first.claim, first.signed);
    await expect(requestedAt()).resolves.toEqual(expect.any(String));
    await fail(first);
    await expect(requestedAt()).resolves.toBeNull();

    const second = await cancel("release_2");
    await operations().requestExecution(scope, second.claim, second.signed);
    const acceptedAt = await requestedAt();
    expect(acceptedAt).toEqual(expect.any(String));
    await expect(queues().findSupersedingRedemptionRelease(request)).resolves.toBeNull();
    await finalize(second.input, "request_signature_historical_A");
    await expect(queues().findSupersedingRedemptionRelease(request)).resolves.toEqual({
      acceptedAt,
      finalizedAt: expect.any(String),
      cancelsRequest: true,
      signature: second.signed.signature,
    });
  });

  describe("and the position's ledger", () => {
    const ledger = () => createPostgresEarnMovementsRepository(getDb(env));
    async function totals(changedSince = "2000-01-01T00:00:00.000Z") {
      const read = await ledger().aggregatePositionLedgers({
        organizationId: scope.organizationId,
        environment: scope.environment,
        positionIds: [position(scope)],
        changedSince,
      });
      return read.get(position(scope));
    }
    async function release(creationSignature: string) {
      const p = await prepare("release_1", scope, creationSignature);
      await operations().requestExecution(scope, p.claim, p.signed);
      return { ...p, land: () => finalize(p.input, creationSignature) };
    }

    it("settles a released redemption: its intermediate is back and its shares stay burned", async () => {
      await pendingRequest();
      const p = await release("request_signature_historical_A");
      // Accepted is not final: the provider could still pay it.
      await expect(totals()).resolves.toMatchObject({
        openWithdrawalRequestCount: 1,
        events: [],
      });

      await p.land();

      await expect(totals()).resolves.toMatchObject({
        openWithdrawalRequestCount: 0,
        events: [
          {
            kind: "cancelled",
            id: "historical_A",
            shares: "10",
            intermediateMint: INTERMEDIATE,
            intermediateAmount: "10",
            closedAt: expect.any(String),
            amount: null,
          },
        ],
        finalizedWithdrawals: "0",
        unvaluedWithdrawalCount: 0,
        unsettledMovementCount: 0,
      });
    });

    it("counts the release as a recent change, since a balance read before it lacks the return", async () => {
      await pendingRequest();
      const p = await release("request_signature_historical_A");
      await p.land();
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_requests SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = 'historical_A'"
      );
      const since = (offsetMs: number) => totals(new Date(Date.now() + offsetMs).toISOString());
      expect((await since(-60_000))?.recentChangeCount).toBe(1);
      expect((await since(60_000))?.recentChangeCount).toBe(0);
    });

    it.each([
      // As text, the offset-free form sorts before any `T` form of the same day.
      ["2026-12-01 12:00:00", 1],
      ["2026-12-01T12:00:00Z", 1],
      ["2026-12-01T13:30:00+02:00", 0],
      ["not a time", 0],
    ])("compares a release at %s as an instant", async (finalizedAt, recentChangeCount) => {
      await pendingRequest();
      await release("request_signature_historical_A");
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_requests SET updated_at = '2026-01-01 00:00:00' WHERE id = 'historical_A'"
      );
      // Finality is written once, so the legacy form is written in its place.
      await getDb(env).execute(
        `UPDATE earn_wallet_withdrawal_request_transactions
         SET release_finalized_at = ?
         WHERE id = 'release_1'`,
        [finalizedAt]
      );
      await queues().recordRedemptionReleaseClosedCreation({
        organizationId: scope.organizationId,
        environment: scope.environment,
        transactionId: "release_1",
        closedCreationSignature: "request_signature_historical_A",
      });
      await expect(totals("2026-12-01T11:59:00.000Z")).resolves.toMatchObject({
        recentChangeCount,
        // An unreadable time proves no return, so the redemption still counts as open.
        openWithdrawalRequestCount: finalizedAt === "not a time" ? 1 : 0,
      });
    });

    it("keeps the address fenced without counting a return if the request time is unreadable", async () => {
      await pendingRequest();
      const p = await release("request_signature_historical_A");
      await p.land();
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_requests SET created_at = 'not a time' WHERE id = 'historical_A'"
      );
      await expect(
        queues().isRequestFencedByCurrentRedemptionRelease({
          ...scope,
          withdrawalRequestId: "historical_A",
        })
      ).resolves.toBe(true);
      await expect(totals()).resolves.toMatchObject({ openWithdrawalRequestCount: 1 });
    });

    it("keeps withholding a redemption the release only covers, since its payout was never seen", async () => {
      await pendingRequest();
      // The owner redeemed again outside SDP; that later redemption is the one released.
      const p = await release("signature_of_a_later_redemption");
      await p.land();
      await expect(totals()).resolves.toMatchObject({
        openWithdrawalRequestCount: 1,
        events: [],
      });
    });

    it("counts only the redemption history proves the release closed, not the reviewed one", async () => {
      await pendingRequest();
      const p = await release("request_signature_historical_A");
      await finalize(p.input, "signature_of_a_replacement");
      await expect(totals()).resolves.toMatchObject({
        openWithdrawalRequestCount: 1,
        events: [],
      });
      await expect(
        queues().findSupersedingRedemptionRelease({
          ...scope,
          withdrawalRequestId: "historical_A",
        })
      ).resolves.toMatchObject({ cancelsRequest: false });
    });

    it("lets a released holding close once it empties, never from a balance read before the release", async () => {
      await pendingRequest();
      const updatedAt = async () => {
        const row = await getDb(env).queryOne<{ updated_at: string }>(
          "SELECT updated_at FROM earn_positions WHERE id = ?",
          [position(scope)]
        );
        if (row === null) throw new Error("Missing release position");
        return row.updated_at;
      };
      const close = (observedUpdatedAt: string) =>
        ledger().closeVaultPositionIfEmpty({
          positionId: position(scope),
          organizationId: scope.organizationId,
          observedUpdatedAt,
          oldestSlot: 100,
          zero: {
            readStartedAt: "2026-12-01T10:00:00.000Z",
            observedAt: "2026-12-01T10:00:01.000Z",
            newestSlot: 100,
            intermediateMint: INTERMEDIATE,
          },
        });
      const pending = await updatedAt();
      await expect(close(pending)).resolves.toBe(false);

      const p = await release("request_signature_historical_A");
      await p.land();

      await expect(close(pending)).resolves.toBe(false);
      await expect(close(await updatedAt())).resolves.toBe(true);
    });
  });

  it("records which redemption the release closed once", async () => {
    const p = await prepare("release_1", scope, "reviewed_creation");
    await operations().requestExecution(scope, p.claim, p.signed);
    await finalize(p.input, "closed_creation");
    await finalize(p.input, "another_creation");
    await expect(
      getDb(env).queryOne(
        "SELECT creation_signature FROM earn_redemption_release_proofs WHERE transaction_id = 'release_1'"
      )
    ).resolves.toEqual({ creation_signature: "closed_creation" });
    await expect(
      getDb(env).execute(
        "UPDATE earn_redemption_release_proofs SET creation_signature = 'another_creation' WHERE transaction_id = 'release_1'"
      )
    ).rejects.toThrow("release proof is immutable");
  });

  describe("and the repair of releases that never said what they closed", () => {
    const window = {
      environment: "sandbox" as const,
    };
    const claimUnproven = (retryBefore = new Date(Date.now() + 60_000).toISOString()) =>
      queues().claimUnprovenRedemptionReleases({ ...window, retryBefore, limit: 10 });
    const prove = (closedCreationSignature: string) =>
      queues().recordRedemptionReleaseClosedCreation({
        organizationId: scope.organizationId,
        environment: scope.environment,
        transactionId: "release_1",
        closedCreationSignature,
      });
    const stored = (id: string) =>
      getDb(env).queryOne<{ status: string; error: { code: string } | null }>(
        "SELECT status, error FROM operations WHERE id = ?",
        [id]
      );
    /** A release finalized without a proof, as an earlier revision or an operator records it. */
    async function unprovenRelease() {
      await pendingRequest();
      const p = await prepare("release_1", scope, "request_signature_historical_A");
      await operations().requestExecution(scope, p.claim, p.signed);
      await finalize(p.input);
      return p;
    }

    it("claims it once per retry window with what a proof needs", async () => {
      const p = await unprovenRelease();
      await expect(claimUnproven()).resolves.toEqual([
        expect.objectContaining({
          id: "release_1",
          request_address: PDA,
          owner_address: OWNER,
          release_amount: "10",
          release_creation_signature: "request_signature_historical_A",
          share_decimals: 6,
          signature: p.signed.signature,
        }),
      ]);
      await expect(claimUnproven("2000-01-01T00:00:00.000Z")).resolves.toEqual([]);
      await prove("request_signature_historical_A");
      await expect(claimUnproven()).resolves.toEqual([]);
    });

    it("allows archival without changing, reusing or restoring the proof", async () => {
      await unprovenRelease();
      await prove("request_signature_historical_A");
      const db = getDb(env);
      await expect(
        db.execute(
          `UPDATE earn_redemption_release_proofs
           SET status = 'archived', creation_signature = 'replacement'
           WHERE transaction_id = 'release_1'`
        )
      ).rejects.toThrow("release proof is immutable");
      await db.execute(
        "UPDATE earn_redemption_release_proofs SET status = 'archived' WHERE transaction_id = 'release_1'"
      );
      await expect(claimUnproven()).resolves.toEqual([]);
      await expect(
        queues().findSupersedingRedemptionRelease({ ...scope, withdrawalRequestId: "historical_A" })
      ).resolves.toMatchObject({ cancelsRequest: null });
      await expect(
        db.execute(
          "UPDATE earn_redemption_release_proofs SET status = 'active' WHERE transaction_id = 'release_1'"
        )
      ).rejects.toThrow("release proof is immutable");
    });

    it("projects an earlier worker's release as unproven until history answers", async () => {
      await unprovenRelease();
      await expect(
        queues().findSupersedingRedemptionRelease({
          ...scope,
          withdrawalRequestId: "historical_A",
        })
      ).resolves.toMatchObject({ cancelsRequest: null });
    });

    it.each([
      ["request_signature_historical_A", 1, "cancelled", null],
      ["signature_of_a_later_redemption", 0, "failed", expect.anything()],
    ])("repairs the stored operation once %s is proven", async (closed, changed, status, error) => {
      await unprovenRelease();
      const operation = await supersededOperation("historical_A");
      await expect(queues().cancelProvenSupersededOperations(window)).resolves.toBe(0);
      await prove(closed);
      await expect(queues().cancelProvenSupersededOperations(window)).resolves.toBe(changed);
      await expect(stored(operation.id)).resolves.toEqual({ status, error });
    });

    it("corrects an older worker that stores superseded after the proof", async () => {
      await unprovenRelease();
      await prove("request_signature_historical_A");
      await expect(queues().cancelProvenSupersededOperations(window)).resolves.toBe(0);
      const operation = await supersededOperation("historical_A");
      await expect(queues().cancelProvenSupersededOperations(window)).resolves.toBe(1);
      await expect(stored(operation.id)).resolves.toEqual({ status: "cancelled", error: null });
    });
  });

  it("preserves an already terminal historical request despite a later release", async () => {
    await pendingRequest();
    await queues().advanceRequest({
      organizationId: scope.organizationId,
      withdrawalRequestId: "historical_A",
      toStatus: "cancelled",
      closingSignature: "historical_cancellation",
    });
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    await finalize(p.input);
    await expect(
      queues().findSupersedingRedemptionRelease({ ...scope, withdrawalRequestId: "historical_A" })
    ).resolves.toBeNull();
    expect(
      await getDb(env).queryOne(
        "SELECT status, closing_signature FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
      )
    ).toEqual({ status: "cancelled", closing_signature: "historical_cancellation" });
  });

  it("fences stale financial observations after acceptance and lifts only after definite failure", async () => {
    await pendingRequest();
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    const oldRequest = {
      organizationId: scope.organizationId,
      environment: scope.environment,
      withdrawalRequestId: "historical_A",
    };
    expect(await queues().isRequestFencedByCurrentRedemptionRelease(oldRequest)).toBe(true);
    for (const toStatus of ["fulfilled", "cancelled", "pending"] as const) {
      await expect(
        queues().advanceRequest({
          ...oldRequest,
          toStatus,
          closingSignature: "replacement_B_signature",
          assetsPaid: "10",
        })
      ).resolves.toBeNull();
    }
    await expect(
      queues().createSignedCancel({
        ...scope,
        actionId: "old_cancel_A",
        withdrawalRequestId: "historical_A",
        signature: "old_cancel_signature",
        signedTransaction: "AQ==",
        lastValidBlockHeight: "1000",
        clientRequestId: "old_cancel_A",
        idempotencyFingerprint: "old_cancel_A",
      })
    ).rejects.toThrow("fenced by a current release");
    await expect(
      queues().failActionAndRecoverRequest({
        actionId: "action_historical_A",
        organizationId: scope.organizationId,
        failureCode: "TRANSACTION_EXPIRED",
        failureReason: "Stale absence observation",
      })
    ).resolves.toBeNull();
    expect(await getDb(env).queryOne("SELECT COUNT(*)::int AS count FROM earn_movements")).toEqual({
      count: 0,
    });
    expect(
      await getDb(env).queryOne(
        "SELECT status, closing_signature FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
      )
    ).toEqual({ status: "pending", closing_signature: null });
    expect(await lease()).toMatchObject({ lease_token: "release_1", occupied: true });
    await fail(p);
    expect(await queues().isRequestFencedByCurrentRedemptionRelease(oldRequest)).toBe(false);
    expect(await lease()).toMatchObject({ lease_token: "historical_A", occupied: true });
  });

  it.each([false, true])(
    "fences late finalized adoption from an old build (discovered=%s)",
    async (discovered) => {
      // These bytes and finalized creation evidence were retained before the
      // release. The provider's earlier successful read cannot authorize a
      // fresh domain row after a later cycle was released.
      const old = await retainedParBuild("old_A", queues(), discovered);
      await queues().cleanupExpiredWalletBuilds({
        environment: "sandbox",
        currentBlockHeight: "2000",
      });
      const p = await prepare("release_1");
      await operations().requestExecution(scope, p.claim, p.signed);
      for (const recoverFinalizedWalletBuild of [false, true]) {
        await expect(
          queues().createSignedRequest({ ...old, recoverFinalizedWalletBuild })
        ).rejects.toThrow("predates a current redemption release");
      }
      await finalize(p.input);
      await operations().transition(scope, p.claim, {
        status: "queued",
        nextAction: null,
        resourceRef: null,
        error: null,
      });
      await operations().transition(scope, p.claim, {
        status: "completed",
        nextAction: null,
        resourceRef: { kind: "earn.redemption_release", id: "release_1" },
        error: null,
      });
      await expect(
        queues().createSignedRequest({ ...old, recoverFinalizedWalletBuild: true })
      ).rejects.toThrow("predates a current redemption release");
      expect(
        await getDb(env).queryOne(
          "SELECT COUNT(*)::int AS count FROM earn_vault_withdrawal_requests"
        )
      ).toEqual({ count: 0 });
      expect(
        await getDb(env).queryOne(
          "SELECT COUNT(*)::int AS count FROM earn_vault_withdrawal_request_actions"
        )
      ).toEqual({ count: 0 });
    }
  );

  it("lifts the old-build fence only after definitive no-effects failure", async () => {
    const old = await retainedParBuild("old_A");
    await queues().cleanupExpiredWalletBuilds({
      environment: "sandbox",
      currentBlockHeight: "2000",
    });
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    await expect(
      queues().createSignedRequest({
        ...old,
        recoverFinalizedWalletBuild: true,
        ownerAddress: "DVfOtherHastraOwner1111111111111111111111111",
      })
    ).rejects.toThrow("does not match its canonical build");
    await fail(p);
    await expect(
      queues().createSignedRequest({ ...old, recoverFinalizedWalletBuild: true })
    ).resolves.toMatchObject({ request: { status: "creating" } });
  });

  it("does not backdate a new request whose transaction began before release acceptance", async () => {
    const p = await prepare("release_1");
    let signalBegun = () => {};
    let continueNewRequest = () => {};
    const begun = new Promise<void>((resolve) => {
      signalBegun = resolve;
    });
    const released = new Promise<void>((resolve) => {
      continueNewRequest = resolve;
    });
    const newRequest = getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT now()");
      signalBegun();
      await released;
      const repository = createPostgresEarnVaultWithdrawalRequestsRepository(
        asTransactionalClient(tx)
      );
      const fresh = await retainedParBuild("replacement_B", repository);
      const result = await repository.createSignedRequest(fresh);
      await repository.advanceRequest({
        ...scope,
        withdrawalRequestId: result.request.id,
        toStatus: "pending",
      });
      return result.request.id;
    });
    await begun;
    try {
      await operations().requestExecution(scope, p.claim, p.signed);
      await finalize(p.input);
      await operations().transition(scope, p.claim, {
        status: "queued",
        nextAction: null,
        resourceRef: null,
        error: null,
      });
      await operations().transition(scope, p.claim, {
        status: "completed",
        nextAction: null,
        resourceRef: { kind: "earn.redemption_release", id: "release_1" },
        error: null,
      });
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_request_pda_leases SET expires_at = '2000-01-01 00:00:00', reuse_not_before = '2000-01-01 00:00:00' WHERE lease_token = 'release_1'"
      );
    } finally {
      continueNewRequest();
    }
    await newRequest;
    await expect(
      queues().isRequestFencedByCurrentRedemptionRelease({
        ...scope,
        withdrawalRequestId: "request_replacement_B",
      })
    ).resolves.toBe(false);
    expect(
      await getDb(env).queryOne(
        "SELECT status FROM earn_vault_withdrawal_requests WHERE id = 'request_replacement_B'"
      )
    ).toEqual({ status: "pending" });
  });

  it("retains immutable receipt replay and cools a successful release without cancelling old A", async () => {
    await pendingRequest();
    const p = await prepare("release_1");
    await operations().requestExecution(scope, p.claim, p.signed);
    const recorded = await finalize(p.input);
    await finalize(p.input);
    await operations().transition(scope, p.claim, {
      status: "queued",
      nextAction: null,
      resourceRef: null,
      error: null,
    });
    await operations().transition(scope, p.claim, {
      status: "completed",
      nextAction: null,
      resourceRef: { kind: "earn.redemption_release", id: "release_1" },
      error: null,
    });
    expect(await lease()).toMatchObject({ occupied: false });
    await expect(
      queues().advanceRequest({
        organizationId: scope.organizationId,
        withdrawalRequestId: "historical_A",
        toStatus: "fulfilled",
        closingSignature: "replacement_B_signature",
        assetsPaid: "10",
      })
    ).resolves.toBeNull();
    await expect(
      queues().consumeCurrentRedemptionRelease({ ...p.input, ...p.signed })
    ).resolves.toMatchObject({ release_finalized_at: recorded.release_finalized_at });
    expect(
      await getDb(env).queryOne(
        "SELECT status, cancel_signature FROM earn_vault_withdrawal_requests WHERE id = 'historical_A'"
      )
    ).toEqual({ status: "pending", cancel_signature: null });
    for (const [column, value] of [
      ["consumed_attempt_id", null],
      ["unsigned_transaction", "changed"],
      ["release_finalized_at", null],
    ]) {
      await expect(
        getDb(env).execute(
          `UPDATE earn_wallet_withdrawal_request_transactions SET ${column} = ? WHERE id = 'release_1'`,
          [value]
        )
      ).rejects.toThrow("immutable");
    }
    // Only occupancy changes. Historical A is still unknown; a live provider
    // check and the existing finality cooldown independently gate actual reuse.
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_request_pda_leases SET expires_at = '2000-01-01 00:00:00', reuse_not_before = '2000-01-01 00:00:00' WHERE lease_token = 'release_1'"
    );
    // Parent rollout retains historical uniqueness. The schema-only cleanup
    // removes it after these guards serve; run this test against both schemas.
    const index = await getDb(env).queryOne<{ name: string | null }>(
      "SELECT to_regclass('idx_earn_vault_withdrawal_requests_operator_live_address')::text AS name"
    );
    if (index === null) throw new Error("Missing schema index observation");
    if (index.name !== null) {
      await expect(pendingRequest("replacement_B")).rejects.toThrow(
        "idx_earn_vault_withdrawal_requests_operator_live_address"
      );
    } else {
      await expect(pendingRequest("replacement_B")).resolves.toBe("replacement_B");
      await expect(pendingRequest("replacement_C")).rejects.toMatchObject({ code: "CONFLICT" });
    }
  });
});
