import { runInClusterScope } from "@sdp/rpc/scope";
import { getBase58Decoder } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { insertNetworkFee } from "@/db/repositories/earn-network-fees.repository";
import { createPostgresEarnVaultWithdrawalRequestsRepository } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import {
  createOperationsRepository,
  type OperationScope,
} from "@/db/repositories/operations.repository";
import * as auditServices from "@/services/audit.service";
import { repairEarnAcceptanceAudits } from "@/services/operation-execution-audit.service";
import { enableCorroboratingTestRpc, installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import * as registry from "./execution-registry";
import * as approval from "./redemption-release-approval";
import {
  parseRedemptionReleaseRecoveryArgs,
  type RedemptionReleaseRecoveryInput,
  recoverCurrentRedemptionRelease,
} from "./redemption-release-recovery";
import { repairRedemptionReleaseOutcomes } from "./strategy-redemption-release.service";

const credential = { runId: "123", token: "fixture" };
const scope: OperationScope = {
  organizationId: "org_operator_release",
  projectId: "prj_org_operator_release_sandbox",
  environment: "sandbox",
};
const USER = "user_operator_release";
const OWNER = "11111111111111111111111111111111";
const POSITION = "position_operator_release";
const BUILD = "build_operator_release";
const PDA = getBase58Decoder().decode(new Uint8Array(32).fill(3));
const SIGNATURE = getBase58Decoder().decode(new Uint8Array(64).fill(1));
const INTERMEDIATE = getBase58Decoder().decode(new Uint8Array(32).fill(4));
const OTHER_SIGNATURE = getBase58Decoder().decode(new Uint8Array(64).fill(2));
const operations = () => createOperationsRepository(getDb(env));
const queues = () => createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
const scoped = <T>(work: () => T): T => runInClusterScope(scope, work);
let input: RedemptionReleaseRecoveryInput;
function receipt() {
  return {
    signature: SIGNATURE,
    executionResultKnown: true,
    error: null,
    logs: null,
    blockTime: null,
  };
}
async function state() {
  const db = getDb(env);
  return {
    operation: (await operations().get(scope, input.operationId))?.operation,
    release: await queues().getWalletTransaction({
      organizationId: scope.organizationId,
      transactionId: BUILD,
    }),
    lease: await db.queryOne<{ occupied: boolean }>(
      "SELECT occupied FROM earn_vault_withdrawal_request_pda_leases WHERE environment = ? AND request_address = ?",
      [scope.environment, PDA]
    ),
    audits: await db.queryMany<{ metadata: Record<string, unknown> }>(
      "SELECT metadata::jsonb AS metadata FROM audit_logs WHERE resource_type = 'earn_operation' AND resource_id = ?",
      [input.operationId]
    ),
    movements: await db.queryMany("SELECT id FROM earn_movements"),
  };
}
beforeEach(async () => {
  vi.spyOn(approval, "alertRecoveryUse").mockResolvedValue(undefined);
  vi.spyOn(approval, "verifyRecoveryApproval").mockResolvedValue({
    operator: "operator",
    operatorId: 11,
    approver: "reviewer",
    approverId: 12,
    approvalRun: "123",
  });
  await seedTestDatabase(env);
  const db = getDb(env);
  await db.execute(
    "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'operator-release@example.com', 1, 'active')",
    [USER]
  );
  await db.execute(
    "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'individual', 'active')",
    [scope.organizationId, scope.organizationId, scope.organizationId]
  );
  await seedDefaultProjects(db, {
    organizationId: scope.organizationId,
    createdBy: USER,
    members: [],
  });
  await db.execute(
    `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider, kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
    VALUES (?, ?, ?, 'sandbox', 'hastra', 'vault_direct', ?, 'vault', 'shares', 'token', 'Hastra', sdp_iso_now())`,
    [POSITION, scope.organizationId, scope.projectId, OWNER]
  );
  await queues().createWalletTransaction({
    ...scope,
    id: BUILD,
    provider: "hastra",
    positionId: POSITION,
    action: "cancel",
    operationOnly: true,
    ownerAddress: OWNER,
    vaultAddress: "vault",
    tokenMint: "token",
    shareMint: "shares",
    requestAddress: PDA,
    mechanism: "operator_redemption",
    shareDecimals: 6,
    assetDecimals: 6,
    intermediateMint: INTERMEDIATE,
    releaseAmount: "9",
    releaseCreationSignature: "creation",
    releaseCreatedAt: "2026-12-01T00:00:00.000Z",
    unsignedTransaction: "AQ==",
    lastValidBlockHeight: "1000",
  });
  const { record } = await operations().createOrReplay({
    ...scope,
    source: { ownerAddress: OWNER },
    intent: { kind: "earn.withdraw", positionId: POSITION, amount: { kind: "all" } },
    principal: { kind: "member", userId: USER },
    requestKey: BUILD,
    fingerprint: BUILD,
    prepared: {
      nextAction: {
        type: "sign_transaction",
        transaction: "AQ==",
        lastValidBlockHeight: "1000",
        expiresAt: null,
      },
      buildRef: { kind: "earn.queued_transaction", id: BUILD },
      terms: {
        expiresAt: null,
        estimate: null,
        minimum: null,
        fees: null,
        options: [
          {
            id: "release_current_redemption",
            mechanism: "release_current_redemption",
            label: "Release",
            settlement: "instant",
            estimatedSeconds: null,
          },
        ],
      },
    },
  });
  const claim = await operations().claimAction(scope, record.operation.id, record.operation);
  await operations().requestExecution(scope, claim, {
    stage: "fully_signed",
    signedTransaction: "AQ==",
    signature: SIGNATURE,
    lastValidBlockHeight: "1000",
  });
  for (const status of ["queued", "settling"] as const)
    await operations().transition(scope, claim, {
      status,
      nextAction: { type: "wait", reason: "Provider event evidence unavailable" },
      resourceRef: { kind: "earn.redemption_release", id: BUILD },
      error: null,
    });
  await operations().release(scope, claim);
  input = {
    ...scope,
    operationId: record.operation.id,
    transactionId: BUILD,
    attemptId: claim.attempt.id,
    signature: SIGNATURE,
    reason: "Finalized release verified independently; provider event evidence unavailable",
    ticket: "PRO-1958",
    evidence: "https://www.notion.so/operator-reviewed-release-evidence",
    attestation: "verified_current_redemption_release",
  };
});
afterEach(() => vi.restoreAllMocks());

describe("operator redemption release recovery", () => {
  const rpc = installClusterRpcResponder();

  it("proves the replacement after manual recovery returns 12 instead of the reviewed 9", async () => {
    enableCorroboratingTestRpc();
    const db = getDb(env);
    await db.execute(
      `INSERT INTO earn_vault_withdrawal_requests (
         id, organization_id, project_id, environment, provider, position_id, owner_address,
         vault_address, token_mint, share_mint, request_address, status, mechanism, shares,
         quoted_assets, share_decimals, asset_decimals, intermediate_mint, intermediate_amount,
         client_request_id, idempotency_fingerprint, creation_signature, created_at)
       VALUES ('replacement', ?, ?, 'sandbox', 'hastra', ?, ?, 'vault', 'token', 'shares', ?,
         'pending', 'operator_redemption', '0', '12', 6, 6, ?, '12',
         'replacement', 'replacement', ?, '2026-01-01T00:00:00.000Z')`,
      [scope.organizationId, scope.projectId, POSITION, OWNER, PDA, INTERMEDIATE, OTHER_SIGNATURE]
    );
    await scoped(() =>
      recoverCurrentRedemptionRelease(env, input, credential, async () => receipt())
    );
    const replacement = { ...scope, withdrawalRequestId: "replacement" };
    expect(await queues().findSupersedingRedemptionRelease(replacement)).toMatchObject({
      cancelsRequest: null,
    });

    rpc.answer("getSignaturesForAddress", [{ signature: OTHER_SIGNATURE, slot: 123, err: null }]);
    rpc.respond("getTransaction", ({ params }) => ({
      result: {
        slot: 123,
        blockTime: 1_700_000_000,
        transaction: {
          message: { accountKeys: [], instructions: [], recentBlockhash: PDA },
          signatures: [String(params[0])],
        },
        meta: {
          err: null,
          logMessages: [params[0] === SIGNATURE ? "cancel" : "create"],
          fee: 5000,
          preBalances: [],
          postBalances: [],
          preTokenBalances: [],
          postTokenBalances: [],
        },
      },
    }));
    vi.mocked(vi.spyOn(registry, "resolveVaultParRedemptionClient"), {
      partial: true,
    }).mockReturnValue({
      decodeParRedemptionLifecycleEvents: async (_ctx, observation) => [
        {
          kind: observation.logs?.[0] === "cancel" ? "redemptionCancelled" : "redemptionRequested",
          requestAddress: PDA,
          owner: OWNER,
          intermediateMint: INTERMEDIATE,
          intermediateAmount: "12",
          occurredAt: "1700000000",
        },
      ],
    });
    await scoped(() =>
      repairRedemptionReleaseOutcomes(env, scope.environment, Date.now() + 1_800_000)
    );
    expect(await queues().findSupersedingRedemptionRelease(replacement)).toMatchObject({
      cancelsRequest: true,
      signature: SIGNATURE,
    });
    expect((await state()).movements).toEqual([]);
  });

  it("backfills missing exit acceptance atomically with the original identity, once across overlapping sweeps", async () => {
    const repair = () =>
      scoped(() => repairEarnAcceptanceAudits(env, scope.environment, Date.now() + 120_000));
    await Promise.all([repair(), repair()]);
    await repair();
    const rows = await getDb(env).queryMany<{
      action: string;
      user_id: string;
      resource_id: string;
      metadata: Record<string, unknown>;
    }>(
      "SELECT action, user_id, resource_id, metadata::jsonb AS metadata FROM audit_logs WHERE organization_id = ?",
      [scope.organizationId]
    );
    const intent = rows.filter((r) => r.metadata.auditPhase === "intent");
    const outcomes = rows.filter((r) => r.metadata.auditPhase === "outcome");
    expect(intent).toHaveLength(1);
    expect(intent[0]?.user_id).toBe(USER);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      user_id: USER,
      resource_id: input.operationId,
      metadata: {
        auditIntentId: intent[0]?.resource_id,
        backfilled: true,
        attemptId: input.attemptId,
        acceptedAt: expect.any(String),
        executionStage: "accepted",
      },
    });
    expect((await operations().get(scope, input.operationId))?.operation.status).toBe("settling");
  });

  it("requires alert delivery before operator recovery can write", async () => {
    vi.mocked(approval.alertRecoveryUse).mockRejectedValueOnce(new Error("alert unavailable"));
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, input, credential, async () => receipt()))
    ).rejects.toThrow("alert unavailable");
    expect((await state()).operation?.status).toBe("settling");
  });

  it("atomically audits the attested exact finalized release and frees only its PDA fence", async () => {
    expect((await state()).release).toMatchObject({
      release_creation_signature: "creation",
      release_amount: "9",
      release_created_at: "2026-12-01T00:00:00.000Z",
      intermediate_amount: null,
    });
    const read = vi.fn(async () => receipt());
    expect(
      await scoped(() => recoverCurrentRedemptionRelease(env, input, credential, read))
    ).toEqual({
      operationId: input.operationId,
      status: "completed",
      replayed: false,
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(SIGNATURE);
    const after = await state();
    expect(after.operation).toMatchObject({ status: "completed", error: null });
    expect(after.release?.release_finalized_at).toEqual(expect.any(String));
    expect(after.lease?.occupied).toBe(false);
    expect(after.movements).toEqual([]);
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]?.metadata).toMatchObject({
      operation: "recover_current_redemption_release",
      operator: "operator",
      approver: "reviewer",
      approvalRun: "123",
      reason: input.reason,
      ticket: input.ticket,
      evidence: input.evidence,
      attestation: input.attestation,
      signature: SIGNATURE,
    });
  });
  /** The release's receipt with its fee. A read can come back before the block has a time. */
  const paid = (blockTime: string | null) => async () => ({
    ...receipt(),
    fee: 5_000n,
    accountKeys: [OWNER],
    blockTime,
  });
  const fees = () =>
    getDb(env).queryMany(
      "SELECT attempt_id, lamports, landed_at FROM operation_attempt_network_fees"
    );
  const datedFee = () => [
    { attempt_id: input.attemptId, lamports: 5_000, landed_at: new Date(1_700_000_000_000) },
  ];
  it("dates the fee settlement stored without one, from the receipt it verifies", async () => {
    await insertNetworkFee(getDb(env), {
      attemptId: input.attemptId,
      organizationId: scope.organizationId,
      lamports: "5000",
      feePayer: OWNER,
      blockTime: null,
    });
    await scoped(() => recoverCurrentRedemptionRelease(env, input, credential, paid("1700000000")));
    expect(await fees()).toEqual(datedFee());
  });
  it("dates the fee when the outcome repair reads the release again", async () => {
    await scoped(() => recoverCurrentRedemptionRelease(env, input, credential, paid(null)));
    expect(await fees()).toMatchObject([{ attempt_id: input.attemptId, landed_at: null }]);
    await scoped(() =>
      repairRedemptionReleaseOutcomes(
        env,
        scope.environment,
        Date.now() + 1_800_000,
        paid("1700000000")
      )
    );
    expect(await fees()).toEqual(datedFee());
  });
  it("replays the same completed identity without another receipt read or audit", async () => {
    const read = vi.fn(async () => receipt());
    await scoped(() => recoverCurrentRedemptionRelease(env, input, credential, read));
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, input, credential, read))
    ).resolves.toMatchObject({ replayed: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect((await state()).audits).toHaveLength(1);
  });
  it.each([
    { transactionId: "another-build" },
    { attemptId: "another-attempt" },
    { signature: OTHER_SIGNATURE },
  ])("refuses another accepted identity before any receipt read (%j)", async (change) => {
    const read = vi.fn(async () => receipt());
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, { ...input, ...change }, credential, read))
    ).rejects.toThrow("exact accepted");
    expect(read).not.toHaveBeenCalled();
    expect((await state()).lease?.occupied).toBe(true);
  });
  it("refuses foreign tenant, project and cluster scope before any receipt read", async () => {
    const read = vi.fn(async () => receipt());
    await expect(
      scoped(() =>
        recoverCurrentRedemptionRelease(env, { ...input, projectId: "foreign" }, credential, read)
      )
    ).rejects.toThrow("cluster scope");
    await expect(
      scoped(() =>
        recoverCurrentRedemptionRelease(
          env,
          { ...input, environment: "production" },
          credential,
          read
        )
      )
    ).rejects.toThrow("cluster scope");
    await expect(
      scoped(() =>
        recoverCurrentRedemptionRelease(
          env,
          { ...input, organizationId: "foreign" },
          credential,
          read
        )
      )
    ).rejects.toThrow("not found");
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...receipt(), signature: OTHER_SIGNATURE },
    { ...receipt(), executionResultKnown: false },
    { ...receipt(), error: { InstructionError: [0, "InvalidAccountData"] } },
  ])("refuses absent, mismatched or unsuccessful finalized receipts (%j)", async (observed) => {
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, input, credential, async () => observed))
    ).rejects.toThrow("finalized success");
    const after = await state();
    expect(after.operation?.status).toBe("settling");
    expect(after.release?.release_finalized_at).toBeNull();
    expect(after.lease?.occupied).toBe(true);
    expect(after.audits).toHaveLength(0);
  });
  it("refuses a failed release before reading evidence or reopening the operation", async () => {
    const claim = await operations().claimRecovery(scope, input.operationId);
    if (claim === null) throw new Error("Expected a recovery claim");
    await operations().transition(scope, claim, {
      status: "failed",
      resourceRef: { kind: "earn.redemption_release", id: BUILD },
      nextAction: null,
      error: { code: "TRANSACTION_FAILED", message: "The release failed on chain" },
    });
    await operations().release(scope, claim);
    const read = vi.fn(async () => receipt());
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, input, credential, read))
    ).rejects.toThrow("Only a settling redemption release");
    expect(read).not.toHaveBeenCalled();
    const after = await state();
    expect(after.operation?.status).toBe("failed");
    expect(after.release?.release_finalized_at).toBeNull();
    expect(after.audits).toHaveLength(0);
  });

  it("refuses an active worker claim without changing its fence", async () => {
    const worker = await operations().claimRecovery(scope, input.operationId);
    if (worker === null) throw new Error("Expected a worker claim");
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, input, credential, async () => receipt()))
    ).rejects.toThrow("leased");
    const current = await operations().get(scope, input.operationId);
    expect(current?.claimToken).toBe(worker.token);
    expect(current?.fence).toBe(worker.fence);
    expect((await state()).release?.release_finalized_at).toBeNull();
  });
  it("rolls back completion, release evidence and cooldown when audit persistence fails", async () => {
    const audit = auditServices.createSystemAuditService(env);
    vi.spyOn(auditServices, "createSystemAuditService").mockReturnValue(audit);
    vi.spyOn(audit, "logSystemWithin").mockImplementation(async (work) =>
      getDb(env).transaction(async (tx) => {
        await work(asTransactionalClient(tx));
        throw new Error("audit persistence failed");
      })
    );
    await expect(
      scoped(() => recoverCurrentRedemptionRelease(env, input, credential, async () => receipt()))
    ).rejects.toThrow("audit persistence failed");
    const after = await state();
    expect(after.operation?.status).toBe("settling");
    expect(after.release?.release_finalized_at).toBeNull();
    expect(after.lease?.occupied).toBe(true);
    expect(after.audits).toHaveLength(0);
    expect((await operations().get(scope, input.operationId))?.claimToken).toBeNull();
  });
  it("parses one explicit identity and rejects ambiguous or unsupported flags", () => {
    const argv = Object.entries(input).flatMap(([name, value]) => [
      `--${name.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`)}`,
      value,
    ]);
    expect(parseRedemptionReleaseRecoveryArgs(argv)).toEqual(input);
    expect(() =>
      parseRedemptionReleaseRecoveryArgs([...argv, "--signature", OTHER_SIGNATURE])
    ).toThrow("Duplicate");
    expect(() =>
      parseRedemptionReleaseRecoveryArgs([...argv, "--settled-amount", "100"])
    ).toThrow();
  });

  it("requires an explicit attestation, operator and HTTPS evidence reference", async () => {
    for (const change of [
      { attestation: "" },
      { operator: "" },
      { evidence: "http://evidence.test" },
    ]) {
      expect(() =>
        parseRedemptionReleaseRecoveryArgs(
          Object.entries({ ...input, ...change }).flatMap(([name, value]) => [
            `--${name.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`)}`,
            value,
          ])
        )
      ).toThrow();
    }
  });
});
