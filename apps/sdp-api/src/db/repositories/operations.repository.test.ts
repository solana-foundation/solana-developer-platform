import { runInClusterScope } from "@sdp/rpc/scope";
import {
  type Operation,
  type OperationReference,
  type OperationStatus,
  TERMINAL_OPERATION_STATUSES,
} from "@sdp/types/operations";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANGES_CHANNEL } from "@/db/change-notifications";
import {
  asTransactionalClient,
  type DatabaseClient,
  getConnectionString,
  getDb,
} from "@/db/client";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import {
  listenForOperationNotifications,
  OPERATION_WAKE_CHANNEL,
} from "@/db/operation-notifications";
import { currentMoneyPrincipal, runAsMoneyPrincipal } from "@/lib/money-principal";
import * as moneyPathEvents from "@/runtime/money-path-events";
import * as partnerDepositLimits from "@/services/earn/partner-deposit-limits";
import { startOperationWorker } from "@/services/jobs/operation-worker";
import * as operationRecovery from "@/services/jobs/reconcile-operations";
import { OperationsService, type PreparedOperationResult } from "@/services/operations.service";
import { runAsRecordedOperationPrincipal } from "@/services/operations-principal";
import { deferred } from "@/test/helpers/deferred";
import { adminDatabaseUrl, env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { readEarnRecoveryHealth } from "./earn-recovery-health.repository";
import {
  type CreateOperationInput,
  createOperationsRepository,
  type OperationClaim,
  type OperationListFilters,
  type OperationScope,
} from "./operations.repository";

const ORG = "org_operations";
const USER = "user_operations";
const scope: OperationScope = {
  organizationId: ORG,
  projectId: `prj_${ORG}_sandbox`,
  environment: "sandbox",
};
const repository = () => createOperationsRepository(getDb(env));
function createdOperation(result: PreparedOperationResult): Operation {
  if (result.kind !== "created") throw new Error("Expected a new operation");
  return result.operation;
}
function input(overrides: Partial<CreateOperationInput> = {}): CreateOperationInput {
  const result: CreateOperationInput = {
    ...scope,
    source: { ownerAddress: "owner" },
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy_1",
      source: { ownerAddress: "owner" },
      amount: { mint: "mint", value: "1" },
    },
    principal: { kind: "member", userId: USER },
    requestKey: "deposit-1",
    fingerprint: "fingerprint-1",
    prepared: {
      nextAction: {
        type: "sign_transaction",
        transaction: "dW5zaWduZWQ=",
        lastValidBlockHeight: "100",
        expiresAt: null,
      },
      terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
      buildRef: { kind: "earn.transaction", id: "build_1" },
    },
    ...overrides,
  };
  return {
    ...result,
    source:
      overrides.source ??
      (result.intent.kind === "earn.deposit" ? result.intent.source : { ownerAddress: "owner" }),
  };
}
async function createClaim(overrides: Partial<CreateOperationInput> = {}): Promise<OperationClaim> {
  const { record } = await repository().createOrReplay(input(overrides));
  return repository().claimAction(scope, record.operation.id, record.operation);
}
async function expireLease(claim: OperationClaim): Promise<void> {
  await getDb(env).execute(
    "UPDATE operations SET claim_until = now() - interval '1 second' WHERE id = ?",
    [claim.operation.id]
  );
}
const signed = {
  signedTransaction: "c2lnbmVk",
  signature: "signature_1",
  lastValidBlockHeight: "100",
};

const authorization = { ...signed, stage: "fully_signed" as const };

describe("durable operations repository", () => {
  it.each(["cancel", "lease expiry"])("checks %s at the async dispatch fence", async (stop) => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    const check = () =>
      getDb(env).transaction((tx) => repository().assertAsyncDispatchAllowed(tx, scope, claim));
    await check();
    if (stop === "cancel") await repository().requestCancellation(scope, claim.operation.id);
    else await expireLease(claim);
    await expect(check()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("retains automatic refusal through a failed provider read without recording owner cancellation", async () => {
    const claim = await createClaim();
    const repo = repository();
    await repo.requestExecution(scope, claim);
    await getDb(env).transaction((tx) => repo.markAsyncDispatchStarted(scope, claim, tx));
    const refusal = { code: "SIGNING_REJECTED", message: "Permission withdrawn" };
    await repo.restrictToObservation(scope, claim, refusal);
    await repo.transition(scope, claim, {
      status: "awaiting_signature",
      resourceRef: null,
      error: { code: "SERVICE_UNAVAILABLE", message: "Retry provider read" },
      nextAction: { type: "wait", reason: "Recovery will retry this operation" },
    });
    await expect(
      getDb(env).transaction((tx) => repo.assertAsyncDispatchAllowed(tx, scope, claim))
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expireLease(claim);
    const recovered = await repo.claimRecovery(scope, claim.operation.id);
    expect(recovered?.attempt.executionRefusal).toEqual(refusal);
    expect(recovered?.operation.cancelRequestedAt).toBeNull();
    expect(recovered?.operation.error?.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("wakes cancellation immediately and preserves it when the stale worker releases", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    await getDb(env).execute(
      "UPDATE operations SET next_check_at = now() + interval '5 minutes', recovery_check_count = 5 WHERE id = ?",
      [claim.operation.id]
    );
    await repository().requestCancellation(scope, claim.operation.id);
    expect(await repository().releaseRecovery(scope, claim)).toBe(true);
    const due = await getDb(env).queryOne<{ due: boolean }>(
      "SELECT next_check_at <= now() AS due FROM operations WHERE id = ?",
      [claim.operation.id]
    );
    expect(due?.due).toBe(true);
    const recovered = await repository().claimRecovery(scope, claim.operation.id);
    expect(recovered?.operation.cancelRequestedAt).not.toBeNull();
  });

  beforeEach(async () => {
    await seedTestDatabase(env);
    const db = getDb(env);
    await db.execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'operations@example.com', 1, 'active')",
      [USER]
    );
    for (const organizationId of [ORG, "org_operations_other"]) {
      await db.execute(
        "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'individual', 'active')",
        [organizationId, organizationId, organizationId]
      );
    }
    await seedDefaultProjects(db, { organizationId: ORG, createdBy: USER, members: [USER] });
  });

  it("keeps a payout swap's intent and terms beside the strict JSON older revisions read", async () => {
    const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
    const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
    const prepared = input({
      source: { ownerAddress: "owner" },
      intent: {
        kind: "earn.withdraw",
        positionId: "position_1",
        amount: { kind: "all" },
        payoutMint: USDT,
        payoutSlippageBps: 5,
      },
      requestKey: "withdraw-payout",
    });
    prepared.prepared.terms.payout = {
      swapInput: { mint: USDC, value: "9.94" },
      quotedOutput: { mint: USDT, value: "9.938" },
      minimumOutput: { mint: USDT, value: "9.936" },
    };

    const { record } = await repository().createOrReplay(prepared);
    expect(record.operation.intent).toMatchObject({ payoutMint: USDT, payoutSlippageBps: 5 });
    expect(record.operation.terms.payout?.quotedOutput.value).toBe("9.938");
    // The strict columns hold nothing a previous revision's schema would refuse.
    await expect(
      getDb(env).queryOne(
        `SELECT (intent ->> 'payoutMint') IS NOT NULL AS intent_names_payout,
                (terms -> 'payout') IS NOT NULL AS terms_name_payout,
                payout_intent FROM operations WHERE id = ?`,
        [record.operation.id]
      )
    ).resolves.toEqual({
      intent_names_payout: false,
      terms_name_payout: false,
      payout_intent: { payoutMint: USDT, payoutSlippageBps: 5 },
    });
    const read = await repository().get(scope, record.operation.id);
    expect(read?.operation.intent).toEqual(record.operation.intent);
  });

  it("writes canonical UTC expiries and replays historical quote and signing expiries", async () => {
    const prepared = input();
    prepared.prepared.terms.expiresAt = "2026-03-08T03:04:05.1-07:00";
    prepared.prepared.nextAction = {
      type: "sign_transaction",
      transaction: "dW5zaWduZWQ=",
      lastValidBlockHeight: "100",
      expiresAt: "2026-03-08T10:04:05.1Z",
    };

    const { record } = await repository().createOrReplay(prepared);
    const canonical = "2026-03-08T10:04:05.100Z";
    const operationId = record.operation.id;
    await expect(
      getDb(env).queryOne(
        `SELECT terms ->> 'expiresAt' AS terms_expiry, next_action ->> 'expiresAt' AS action_expiry
           FROM operations WHERE id = ?`,
        [operationId]
      )
    ).resolves.toEqual({ terms_expiry: canonical, action_expiry: canonical });

    await getDb(env).execute(
      `UPDATE operations
          SET terms = jsonb_set(terms, '{expiresAt}', to_jsonb(?::text)),
              next_action = jsonb_set(next_action, '{expiresAt}', to_jsonb(?::text))
        WHERE id = ?`,
      ["2026-03-08 10:04:05.1", "2026-03-08T03:04:05.1-07:00", operationId]
    );

    await expect(repository().createOrReplay(prepared)).resolves.toMatchObject({
      replayed: true,
      record: {
        operation: {
          id: operationId,
          terms: { expiresAt: canonical },
          nextAction: { expiresAt: canonical, transaction: "dW5zaWduZWQ=" },
        },
      },
    });
  });

  it("omits stale swap and provider quotes after a previous image replaces the reviewed action", async () => {
    const deposit = input();
    const swap = {
      quotedOutput: { mint: "deposit-token", value: "0.999" },
      depositAmount: { mint: "deposit-token", value: "0.998" },
    };
    deposit.prepared.terms.swap = swap;
    const providerFee = { mint: "deposit-token", value: "0" };
    deposit.prepared.terms.providerFee = providerFee;
    const repo = repository();
    const { record } = await repo.createOrReplay(deposit);
    expect(record.operation.terms).toMatchObject({ swap, providerFee });
    const row = await getDb(env).queryOne("SELECT terms FROM operations WHERE id = ?", [
      record.operation.id,
    ]);
    expect(row).not.toHaveProperty("terms.providerFee");

    await getDb(env).execute(
      "UPDATE operations SET action_id = ?, action_version = action_version + 1 WHERE id = ?",
      ["opa_from_previous_image", record.operation.id]
    );

    const updated = await repo.findByRequest(scope, "earn.deposit", deposit.requestKey);
    expect(updated?.operation.actionId).toBe("opa_from_previous_image");
    expect(updated?.operation.terms.swap).toBeUndefined();
    expect(updated?.operation.terms.providerFee).toBeUndefined();
  });

  it("health watches accepted due actions, excluding unsigned, leased and future work", async () => {
    const age = async () =>
      (await readEarnRecoveryHealth(getDb(env), "sandbox")).find(
        (row) => row.queue === "operations"
      )?.overdue_seconds;
    const claim = await createClaim();
    await repository().release(scope, claim);
    await getDb(env).execute(
      "UPDATE operations SET next_check_at = now() - interval '30 seconds' WHERE id = ?",
      [claim.operation.id]
    );
    expect(await age()).toBe(0);
    const requested = await repository().claimAction(scope, claim.operation.id, claim.operation);
    await getDb(env).execute(
      "UPDATE operation_attempts SET execution_requested_at = sdp_format_timestamp(now() - interval '3 minutes') WHERE operation_id = ?",
      [claim.operation.id]
    );
    await repository().requestExecution(scope, requested);
    await repository().release(scope, requested);
    expect(await age()).toBeGreaterThanOrEqual(30);
    expect(
      (await readEarnRecoveryHealth(getDb(env), "production")).find(
        (row) => row.queue === "operations"
      )?.overdue_seconds
    ).toBe(0);
    const held = await repository().claimNextRecovery("sandbox");
    expect(held).not.toBeNull();
    expect(await age()).toBe(0);
    await getDb(env).execute(
      "UPDATE operations SET claim_until = now() - interval '1 second', next_check_at = now() + interval '1 minute' WHERE id = ?",
      [claim.operation.id]
    );
    expect(await age()).toBe(0);
    await getDb(env).execute("UPDATE operations SET status = 'queued' WHERE id = ?", [
      claim.operation.id,
    ]);
    expect(
      (await readEarnRecoveryHealth(getDb(env), "sandbox")).find((row) => row.queue === "accepted")
        ?.overdue_seconds
    ).toBeGreaterThanOrEqual(180);
    await getDb(env).execute("UPDATE operations SET status = 'awaiting_signature' WHERE id = ?", [
      claim.operation.id,
    ]);
    expect(
      (await readEarnRecoveryHealth(getDb(env), "sandbox")).find((row) => row.queue === "accepted")
        ?.overdue_seconds
    ).toBe(0);
  });

  it("claims recovery on the same prepared connection after an additive migration", async () => {
    const db = getDb(env);
    const operations = repository();
    const requested = await createClaim();
    await operations.requestExecution(scope, requested);
    await operations.release(scope, requested);

    const workerConnection = () =>
      db.queryOne<{ pid: number; statements: string[] }>(
        `SELECT pg_backend_pid() AS pid,
           ARRAY(SELECT name FROM pg_prepared_statements
             WHERE statement LIKE ? OR statement LIKE ? ORDER BY name) AS statements`,
        ["%FOR UPDATE SKIP LOCKED%", "WITH leased AS (%"]
      );

    for (let scan = 0; scan < 3; scan += 1) {
      const picked = await operations.claimNextRecovery(scope.environment);
      if (picked === null) throw new Error("Expected the worker to claim the queued operation");
      expect(picked.claim.operation.id).toBe(requested.operation.id);
      expect(await operations.release(scope, picked.claim)).toBe(true);
    }

    const before = await workerConnection();
    expect(before).toEqual({ pid: expect.any(Number), statements: expect.any(Array) });
    expect(before?.statements).toHaveLength(2);

    const migrator = new pg.Client({ connectionString: adminDatabaseUrl });
    await migrator.connect();
    try {
      await migrator.query("ALTER TABLE operations ADD COLUMN migration_compat_probe jsonb");
      const picked = await operations.claimNextRecovery(scope.environment);
      expect(picked?.claim).toMatchObject({
        operation: { id: requested.operation.id },
        fence: requested.fence + 4,
        firstExecutionClaim: false,
      });
      expect(await workerConnection()).toEqual(before);
    } finally {
      try {
        await migrator.query("ALTER TABLE operations DROP COLUMN IF EXISTS migration_compat_probe");
      } finally {
        await migrator.end();
      }
    }
  });

  it("concurrent same-key preparation records one immutable operation", async () => {
    const results = await Promise.all([
      repository().createOrReplay(input()),
      repository().createOrReplay(input()),
    ]);
    expect(results[0].record.operation.id).toBe(results[1].record.operation.id);
    expect(results.filter((result) => result.replayed)).toHaveLength(1);
    await expect(
      repository().createOrReplay(
        input({ principal: { kind: "member", userId: "different-user" } })
      )
    ).rejects.toThrow("different operation input");
  });

  describe("partner deposit amount limit", () => {
    const apiKeyId = "key_partner";

    function deposit(
      requestKey: string,
      value: string,
      mint = "mint",
      key = apiKeyId
    ): CreateOperationInput {
      return input({
        principal: { kind: "api_key", apiKeyId: key },
        requestKey,
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy_1",
          source: { ownerAddress: "owner" },
          amount: { mint, value },
        },
      });
    }

    function prepare(candidate: CreateOperationInput, db: DatabaseClient = getDb(env)) {
      const service = new OperationsService(createOperationsRepository(db));
      return runAsMoneyPrincipal(candidate.principal, () => service.prepare(candidate, candidate));
    }

    beforeEach(() => {
      vi.spyOn(partnerDepositLimits, "resolveEarnPartnerDepositLimit").mockReturnValue({
        mode: "enforce",
        windowSeconds: 3600,
        hardLimit: "1",
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("serializes different API keys in the project and replays the winner at the limit", async () => {
      const inputs = [deposit("first", "0.6"), deposit("second", "0.6", "mint", "other-key")];
      const ready = deferred<void>();
      let entered = 0;
      const outcomes = await runWithTenantDatabaseIdentity(scope, () =>
        Promise.allSettled(
          inputs.map((candidate) =>
            getDb(env).transaction(async (tx) => {
              entered += 1;
              if (entered === inputs.length) ready.resolve();
              await ready.promise;
              const result = await prepare(candidate, asTransactionalClient(tx));
              return { ...result, requestKey: candidate.requestKey };
            })
          )
        )
      );

      const admitted = outcomes.filter((outcome) => outcome.status === "fulfilled");
      expect(admitted).toHaveLength(1);
      const result = admitted[0]?.value;
      if (result === undefined) throw new Error("Expected a durable deposit");
      expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
        reason: { code: "PARTNER_DEPOSIT_LIMIT", statusCode: 409 },
      });
      expect(
        await getDb(env).queryMany("SELECT request_key FROM operations WHERE organization_id = ?", [
          ORG,
        ])
      ).toEqual([{ request_key: result.requestKey }]);

      await expect(prepare(deposit("fill", "0.4"))).resolves.toMatchObject({
        kind: "created",
      });
      const winner = inputs.find((candidate) => candidate.requestKey === result.requestKey);
      if (winner === undefined) throw new Error("Expected the admitted request");
      await expect(prepare(winner)).resolves.toMatchObject({
        kind: "replayed",
        record: { operation: { id: createdOperation(result).id } },
      });
      await expect(prepare(deposit("over", "0.000001"))).rejects.toMatchObject({
        code: "PARTNER_DEPOSIT_LIMIT",
      });
      await expect(
        prepare({
          ...winner,
          principal: { kind: "api_key", apiKeyId: "rotated-key" },
        })
      ).rejects.toThrow("different operation input");
    });

    it("counts pre-activation and cancelled deposits across key rotation until they age out", async () => {
      vi.mocked(partnerDepositLimits.resolveEarnPartnerDepositLimit).mockReturnValueOnce(null);
      const operation = createdOperation(await prepare(deposit("first", "1")));
      await getDb(env).execute(
        "UPDATE operations SET status = 'cancelled', next_action = NULL WHERE id = ?",
        [operation.id]
      );
      await expect(prepare(deposit("retry", "1"))).rejects.toMatchObject({
        code: "PARTNER_DEPOSIT_LIMIT",
      });
      await expect(prepare(deposit("other-mint", "1", "other-mint"))).resolves.toMatchObject({
        kind: "created",
      });
      await expect(
        prepare(deposit("rotated-key", "1", "mint", "rotated-key"))
      ).rejects.toMatchObject({ code: "PARTNER_DEPOSIT_LIMIT" });
      await expect(
        prepare({
          ...deposit("other-project", "1"),
          projectId: "other-project",
        })
      ).resolves.toMatchObject({ kind: "created" });

      await getDb(env).execute("UPDATE operations SET created_at = ? WHERE id = ?", [
        new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        operation.id,
      ]);
      await expect(prepare(deposit("retry", "1"))).resolves.toMatchObject({
        kind: "created",
      });
    });

    it.each(["shadow", "enforce"] as const)(
      "handles a PostgreSQL usage read failure in %s mode",
      async (mode) => {
        const logEvent = vi.spyOn(moneyPathEvents, "logEvent").mockImplementation(() => {});
        vi.mocked(partnerDepositLimits.resolveEarnPartnerDepositLimit).mockReturnValueOnce(null);
        const operation = createdOperation(await prepare(deposit("existing", "1")));
        // Trigger a real statement error so PostgreSQL aborts a write without savepoint recovery.
        await getDb(env).execute(
          `INSERT INTO operations (
             id, organization_id, project_id, environment, kind, status, intent, source,
             principal, action_principal, request_key, fingerprint, action_id, terms
           )
           SELECT 'op_invalid_amount', organization_id, project_id, environment, kind, status,
             jsonb_set(intent, '{amount,value}', to_jsonb(?::text)), source, principal,
             action_principal, 'invalid-amount', fingerprint, 'opa_invalid_amount', terms
           FROM operations WHERE id = ?`,
          ["invalid amount", operation.id]
        );
        vi.mocked(partnerDepositLimits.resolveEarnPartnerDepositLimit).mockReturnValue({
          mode,
          windowSeconds: 3600,
          hardLimit: "1",
        });
        const candidate = deposit("new", "1");
        const service = new OperationsService(repository());
        const earlyDecision = runAsMoneyPrincipal(candidate.principal, () =>
          service.partnerDepositWouldBlock(candidate, candidate.intent)
        );
        const write = prepare(candidate);
        if (mode === "shadow") {
          await Promise.all([
            expect(earlyDecision).resolves.toBe(false),
            expect(write).resolves.toMatchObject({ kind: "created" }),
          ]);
        } else {
          await Promise.all([
            expect(earlyDecision).rejects.toMatchObject({ statusCode: 503 }),
            expect(write).rejects.toMatchObject({ statusCode: 503 }),
          ]);
        }
        expect((await repository().findByRequest(scope, "earn.deposit", "new")) !== null).toBe(
          mode === "shadow"
        );
        for (const stage of ["preparation", "durable_admission"]) {
          expect(logEvent).toHaveBeenCalledWith(
            "error",
            expect.objectContaining({ cap: "partner_deposit", stage, mode, error_code: "22P02" })
          );
        }
      }
    );

    it("starts the volume window at insertion even if the transaction began earlier", async () => {
      await getDb(env).transaction(async (tx) => {
        const start = await tx
          .prepare("SELECT sdp_iso_now() AS started_at")
          .first<string>("started_at");
        if (start === null) throw new Error("Missing transaction time");
        await tx.queryOne("SELECT pg_sleep(0.02)");
        const operation = createdOperation(
          await prepare(deposit("after-wait", "1"), asTransactionalClient(tx))
        );
        expect(Date.parse(operation.createdAt)).toBeGreaterThan(Date.parse(start));
        expect(operation.updatedAt).toBe(operation.createdAt);
      });
    });

    it("records and reports over-limit preparations in shadow mode", async () => {
      const logEvent = vi.spyOn(moneyPathEvents, "logEvent").mockImplementation(() => {});
      vi.mocked(partnerDepositLimits.resolveEarnPartnerDepositLimit).mockReturnValue({
        mode: "shadow",
        windowSeconds: 3600,
        hardLimit: "1",
        softLimit: "0.5",
      });
      await expect(prepare(deposit("over-limit", "2"))).resolves.toMatchObject({
        kind: "created",
      });
      expect(logEvent).toHaveBeenCalledWith(
        "warn",
        expect.objectContaining({
          event: moneyPathEvents.EARN_VOLUME_CAP_EVALUATED_EVENT,
          cap: "partner_deposit",
          enforced: false,
          stage: "durable_admission",
          mode: "shadow",
          projected_amount: "2",
          soft_limit_reached: true,
          would_block: true,
          blocked: false,
        })
      );
    });
  });

  it("exact scope and forced tenant isolation protect status and signed attempts", async () => {
    const claim = await createClaim();
    for (const foreign of [
      { ...scope, organizationId: "org_operations_other" },
      { ...scope, projectId: "different_project" },
      { ...scope, environment: "production" as const },
    ])
      expect(await repository().get(foreign, claim.operation.id)).toBeNull();
    const hidden = await runWithTenantDatabaseIdentity(
      { organizationId: "org_operations_other" },
      () =>
        getDb(env).queryMany("SELECT id FROM operation_attempts WHERE operation_id = ?", [
          claim.operation.id,
        ])
    );
    expect(hidden).toEqual([]);
  });

  it("one exact action wins concurrent execution and a stale version cannot claim", async () => {
    const { record } = await repository().createOrReplay(input());
    const results = await Promise.allSettled([
      repository().claimAction(scope, record.operation.id, record.operation),
      repository().claimAction(scope, record.operation.id, record.operation),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await expect(
      repository().claimAction(scope, record.operation.id, { ...record.operation, version: 2 })
    ).rejects.toThrow("version changed");
  });

  it("lease takeover fences the previous process and retains the same attempt", async () => {
    const old = await createClaim();
    await expireLease(old);
    const current = await repository().claimAction(scope, old.operation.id, old.operation);
    expect(current.attempt.id).toBe(old.attempt.id);
    expect(current.fence).toBeGreaterThan(old.fence);
    await expect(repository().recordSignedAttempt(scope, old, signed)).rejects.toThrow(
      "lease changed"
    );
    expect(await repository().release(scope, old)).toBe(false);
    await repository().recordSignedAttempt(scope, current, signed);
    await expect(
      repository().recordSignedAttempt(scope, current, {
        ...signed,
        signedTransaction: "ZGlmZmVyZW50",
      })
    ).rejects.toThrow("different signed bytes");
  });

  it("dispatch requires durable recovery material and a takeover never authorizes another create", async () => {
    const claim = await createClaim();
    await expect(repository().markDispatchStarted(scope, claim)).rejects.toThrow(
      "Persist signed bytes"
    );
    const binding = {
      provider: "fireblocks" as const,
      externalId: claim.attempt.id,
      connectionId: "connection",
      accountFingerprint: "fingerprint",
      vaultAccountId: "42",
      assetId: "SOL_TEST",
      sourceAddress: "owner",
    };
    await repository().recordProposalBinding(scope, claim, binding);
    await expect(
      repository().recordProposalBinding(scope, claim, { ...binding, vaultAccountId: "43" })
    ).rejects.toThrow("binding changed");
    expect(await repository().markDispatchStarted(scope, claim)).toBe(true);
    expect(await repository().markDispatchStarted(scope, claim)).toBe(false);
    await expireLease(claim);
    const recovered = await repository().claimAction(scope, claim.operation.id, claim.operation);
    expect(recovered.recoveryRequired).toBe(true);
    expect(recovered.attempt.proposalBinding).toEqual(binding);
    expect(await repository().markDispatchStarted(scope, recovered)).toBe(false);
    await repository().recordSignedAttempt(scope, recovered, signed);
  });

  it("cancellation stays pending and prevents a newly dispatched economic action", async () => {
    const claim = await createClaim();
    await repository().recordSignedAttempt(scope, claim, signed);
    const cancelled = await repository().requestCancellation(scope, claim.operation.id);
    expect(cancelled.status).toBe("prepared");
    expect(cancelled.cancelRequestedAt).not.toBeNull();
    expect(
      (await repository().requestCancellation(scope, claim.operation.id)).cancelRequestedAt
    ).toBe(cancelled.cancelRequestedAt);
    await expect(repository().markDispatchStarted(scope, claim)).rejects.toThrow(
      "cancellation was requested"
    );
    await expect(
      repository().transition(scope, claim, {
        status: "cancelled",
        nextAction: null,
        resourceRef: null,
        error: null,
      })
    ).rejects.toThrow("authoritative resource");
  });

  it("rolls back async ownership with its reservation and permits the same attempt to retry", async () => {
    const claim = await createClaim();
    const repo = repository();
    await expect(
      getDb(env).transaction(async (tx) => {
        expect(await repo.markAsyncDispatchStarted(scope, claim, tx)).toBe(true);
        throw new Error("Reservation failed");
      })
    ).rejects.toThrow("Reservation failed");
    expect(await repo.getAttempt(scope, claim.operation.id)).toMatchObject({
      executionLane: "sync",
      dispatchStartedAt: null,
      observationOnly: false,
    });
    await getDb(env).transaction(async (tx) => {
      expect(await repo.markAsyncDispatchStarted(scope, claim, tx)).toBe(true);
      expect(await repo.markAsyncDispatchStarted(scope, claim, tx)).toBe(false);
    });
    expect(await repo.getAttempt(scope, claim.operation.id)).toMatchObject({
      executionLane: "async",
      observationOnly: true,
    });
    await expect(
      getDb(env).execute(
        "UPDATE operation_attempts SET proposal_binding = '{}'::jsonb WHERE id = ?",
        [claim.attempt.id]
      )
    ).rejects.toThrow("Async custody attempt permits observation only");
  });

  it("retains observation-only recovery after takeover and cannot restore dispatch", async () => {
    const claim = await createClaim();
    await repository().recordSignedAttempt(scope, claim, signed);
    expect((await repository().restrictToObservation(scope, claim)).observationOnly).toBe(true);
    await expireLease(claim);
    const recovered = await repository().claimRecovery(scope, claim.operation.id);
    expect(recovered?.attempt.observationOnly).toBe(true);
    if (recovered === null) throw new Error("Expected recovery claim");
    await expect(repository().markDispatchStarted(scope, recovered)).rejects.toThrow(
      "observation only"
    );
    await expect(
      getDb(env).execute("UPDATE operation_attempts SET observation_only = FALSE WHERE id = ?", [
        recovered.attempt.id,
      ])
    ).rejects.toThrow("irreversible");
  });

  it("retains the refusal reason and observation restriction together across takeover", async () => {
    const claim = await createClaim();
    await repository().recordSignedAttempt(scope, claim, signed);
    const refusal = { code: "DEPOSIT_REFUSED", message: "Provider stopped accepting deposits" };
    await repository().restrictToObservation(scope, claim, refusal);
    await expireLease(claim);
    const recovered = await repository().claimRecovery(scope, claim.operation.id);
    expect(recovered?.attempt.observationOnly).toBe(true);
    expect(recovered?.attempt.signedTransaction).toBe(signed.signedTransaction);
    expect(recovered?.operation.error).toEqual(refusal);
  });

  it("rolls back the observation restriction when its refusal cannot be persisted", async () => {
    const claim = await createClaim();
    await expect(
      repository().restrictToObservation(scope, claim, {
        code: "DEPOSIT_REFUSED",
        message: "x".repeat(2001),
      })
    ).rejects.toThrow();
    expect((await repository().getAttempt(scope, claim.operation.id))?.observationOnly).toBe(false);
    expect((await repository().get(scope, claim.operation.id))?.operation.error).toBeNull();
  });

  it("rolls back signed bytes, audit admission, and execution acceptance together", async () => {
    const claim = await createClaim();
    await expect(
      getDb(env).transaction(async (tx) => {
        await repository().requestExecutionWithin(
          tx,
          scope,
          claim,
          "audit-rollback",
          authorization
        );
        throw new Error("audit append failed");
      })
    ).rejects.toThrow("audit append failed");
    expect(await repository().getAttempt(scope, claim.operation.id)).toMatchObject({
      auditIntentId: null,
      signedTransaction: null,
      signature: null,
      executionRequestedAt: null,
    });
    await repository().release(scope, claim);
    expect(await repository().claimRecovery(scope, claim.operation.id)).toBeNull();
  });

  it("accepts one immutable audited signed outbox and replays it without another admission", async () => {
    const claim = await createClaim();
    expect(
      await getDb(env).transaction((tx) =>
        repository().requestExecutionWithin(tx, scope, claim, "audit-first", authorization)
      )
    ).toBe(true);
    expect(
      await getDb(env).transaction((tx) =>
        repository().requestExecutionWithin(tx, scope, claim, "audit-replay", authorization)
      )
    ).toBe(false);
    expect(await repository().getAttempt(scope, claim.operation.id)).toMatchObject({
      auditIntentId: "audit-first",
      signedTransaction: signed.signedTransaction,
      signature: signed.signature,
      executionRequestedAt: expect.any(String),
    });
    await expect(
      getDb(env).execute(
        "UPDATE operation_attempts SET audit_intent_id = 'replacement' WHERE id = ?",
        [claim.attempt.id]
      )
    ).rejects.toThrow("audit admission is immutable");
    await expect(
      getDb(env).transaction((tx) =>
        repository().requestExecutionWithin(tx, scope, claim, "audit-replay", {
          ...authorization,
          signedTransaction: "different",
        })
      )
    ).rejects.toThrow("different signed bytes");
  });

  it("never gives recovery an archived owner signature or replaces it on replay", async () => {
    const claim = await createClaim({ intent: { ...input().intent, sponsorFees: true } });
    const owner = { stage: "owner_signed", ownerSignedTransaction: "b3duZXI=" } as const;
    const repo = repository();
    const attempt = await repo.requestExecution(scope, claim, owner);
    expect(attempt.embeddedSigning).toEqual(owner);
    await getDb(env).execute(
      "UPDATE operation_attempt_owner_signatures SET status = 'archived' WHERE attempt_id = ?",
      [attempt.id]
    );
    await expect(repo.requestExecution(scope, claim, owner)).rejects.toThrow("no longer active");
    await repo.release(scope, claim);
    const worker = await repo.claimRecovery(scope, claim.operation.id);
    expect(worker?.attempt.embeddedSigning).toBeNull();
  });

  it("queues execution durably without dispatch and lets a worker claim it once", async () => {
    const claim = await createClaim();
    const requested = await repository().requestExecution(scope, claim);
    expect(requested.executionRequestedAt).not.toBeNull();
    expect(requested.dispatchStartedAt).toBeNull();
    expect((await repository().requestExecution(scope, claim)).executionRequestedAt).toBe(
      requested.executionRequestedAt
    );
    expect(await repository().claimRecovery(scope, claim.operation.id)).toBeNull();
    await repository().release(scope, claim);
    const worker = await repository().claimRecovery(scope, claim.operation.id);
    expect(worker?.attempt.executionRequestedAt).toBe(requested.executionRequestedAt);
    expect(worker?.recoveryRequired).toBe(false);
    const leased = await repository().get(scope, claim.operation.id);
    expect(Date.parse(leased?.claimUntil ?? "") - Date.now()).toBeGreaterThan(175_000);
    expect(await repository().claimRecovery(scope, claim.operation.id)).toBeNull();
  });

  it("claims only due accepted work in the selected environment", async () => {
    const pending = await createClaim();
    await repository().requestExecution(scope, pending);
    await repository().release(scope, pending);
    const unsubmitted = await repository().createOrReplay(input({ requestKey: "unsubmitted" }));
    const productionScope: OperationScope = {
      ...scope,
      projectId: `prj_${ORG}_production`,
      environment: "production",
    };
    const production = await repository().createOrReplay(
      input({ ...productionScope, requestKey: "production" })
    );
    const productionClaim = await repository().claimAction(
      productionScope,
      production.record.operation.id,
      production.record.operation
    );
    await repository().requestExecution(productionScope, productionClaim);
    await repository().release(productionScope, productionClaim);
    const picked = await repository().claimNextRecovery("sandbox");
    expect(picked?.claim.operation.id).toBe(pending.operation.id);
    expect((await repository().claimNextRecovery("production"))?.claim.operation.id).toBe(
      productionClaim.operation.id
    );
    expect(
      await getDb(env).queryOne("SELECT next_check_at FROM operations WHERE id = ?", [
        unsubmitted.record.operation.id,
      ])
    ).toEqual({ next_check_at: null });
    const worker = picked?.claim;
    if (!worker) throw new Error("Expected due recovery claim");
    expect(await repository().claimNextRecovery("sandbox")).toBeNull();
    await repository().releaseRecovery(scope, worker);
    expect(await repository().claimNextRecovery("sandbox")).toBeNull();
    expect(await repository().claimRecovery(scope, worker.operation.id)).toBeNull();
    expect(await repository().getAttempt(scope, unsubmitted.record.operation.id)).toBeNull();
    const index = await getDb(env).queryOne<{ definition: string }>(
      "SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE indexrelid = 'operations_recovery_due'::regclass"
    );
    expect(index?.definition).toContain("environment, next_check_at, id");
    for (const status of TERMINAL_OPERATION_STATUSES) expect(index?.definition).toContain(status);
  });

  it("backs off unchanged recovery, resets on progress and preserves exact bytes and observation-only authority", async () => {
    const claim = await createClaim();
    await repository().recordSignedAttempt(scope, claim, signed);
    await repository().restrictToObservation(scope, claim);
    await repository().release(scope, claim);
    for (const seconds of [15, 30, 60, 120, 240, 300, 300]) {
      const worker = await repository().claimRecovery(scope, claim.operation.id);
      if (worker === null) throw new Error("Expected due recovery claim");
      expect(await repository().releaseRecovery(scope, worker)).toBe(true);
      const schedule = await getDb(env).queryOne<{ seconds: number }>(
        "SELECT EXTRACT(EPOCH FROM next_check_at - now())::float8 AS seconds FROM operations WHERE id = ?",
        [claim.operation.id]
      );
      expect(schedule?.seconds).toBeGreaterThan(seconds - 2);
      expect(schedule?.seconds).toBeLessThanOrEqual(seconds);
      expect(await repository().claimRecovery(scope, claim.operation.id)).toBeNull();
      await getDb(env).execute(
        "UPDATE operations SET next_check_at = now() - interval '1 second' WHERE id = ?",
        [claim.operation.id]
      );
    }
    const progressed = await repository().claimRecovery(scope, claim.operation.id);
    if (progressed === null) throw new Error("Expected due recovery claim");
    await repository().transition(scope, progressed, {
      status: "queued",
      nextAction: { type: "wait", reason: "Recovering" },
      resourceRef: null,
      error: null,
    });
    await repository().releaseRecovery(scope, progressed);
    expect(
      await getDb(env).queryOne("SELECT recovery_check_count FROM operations WHERE id = ?", [
        claim.operation.id,
      ])
    ).toEqual({ recovery_check_count: 0 });
    expect(await repository().getAttempt(scope, claim.operation.id)).toMatchObject({
      ...signed,
      observationOnly: true,
    });
    expect(await repository().releaseRecovery(scope, progressed)).toBe(false);
  });

  it("hints each committed transition to the project's open pages, never a refused one", async () => {
    const listener = new pg.Client({ connectionString: getConnectionString(env) });
    const received: unknown[] = [];
    listener.on("notification", (notification) => {
      if (notification.channel === CHANGES_CHANNEL)
        received.push(JSON.parse(notification.payload ?? "null"));
    });
    await listener.connect();
    await listener.query(`LISTEN ${CHANGES_CHANNEL}`);
    try {
      const claim = await createClaim();
      await repository().requestExecution(scope, claim);
      await repository().transition(scope, claim, {
        status: "queued",
        nextAction: { type: "wait", reason: "Queued" },
        resourceRef: null,
        error: null,
      });
      // A terminal settlement without a resource reference is refused, inside the transaction.
      await expect(
        repository().transition(scope, claim, {
          status: "completed",
          nextAction: null,
          resourceRef: null,
          error: null,
        })
      ).rejects.toThrow();
      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received).toEqual([
        {
          environment: scope.environment,
          projectId: scope.projectId,
          kind: "operation",
          id: claim.operation.id,
        },
      ]);
    } finally {
      await listener.end();
    }
  });

  it.each([0, 3])(
    "caps provider signature polling at age %s minutes and refuses stale fences",
    async (age) => {
      const claim = await createClaim();
      // Seed its first acceptance in the past; accepted execution identity is immutable.
      await getDb(env).execute(
        "UPDATE operation_attempts SET execution_requested_at = sdp_format_timestamp(now() - (?::int * interval '1 minute')) WHERE operation_id = ?",
        [age, claim.operation.id]
      );
      await repository().requestExecution(scope, claim);
      await repository().transition(scope, claim, {
        status: "queued",
        nextAction: { type: "wait", reason: "Queued" },
        resourceRef: null,
        error: null,
      });
      await repository().release(scope, claim);
      const worker = await repository().claimRecovery(scope, claim.operation.id);
      if (worker === null) throw new Error("Expected due recovery claim");
      await repository().transition(scope, worker, {
        status: "awaiting_signature",
        nextAction: {
          type: "sign_in_provider",
          provider: "fireblocks",
          providerTransactionId: "proposal",
          handoffUrl: null,
          instructions: "Sign",
        },
        resourceRef: null,
        error: null,
      });
      await repository().releaseRecovery(scope, worker);
      await getDb(env).execute(
        "UPDATE operations SET recovery_check_count = 5, next_check_at = now() - interval '1 second' WHERE id = ?",
        [claim.operation.id]
      );
      const next = await repository().claimRecovery(scope, claim.operation.id);
      if (next === null) throw new Error("Expected due recovery claim");
      expect(await repository().releaseRecovery(scope, worker)).toBe(false);
      expect(await repository().releaseRecovery(scope, next)).toBe(true);
      const delay = await getDb(env).queryOne<{ seconds: number }>(
        "SELECT EXTRACT(EPOCH FROM next_check_at - now())::float8 AS seconds FROM operations WHERE id = ?",
        [claim.operation.id]
      );
      expect(delay?.seconds).toBeGreaterThan(58);
      expect(delay?.seconds).toBeLessThanOrEqual(60);
    }
  );

  it("publishes only committed submission releases, after the execution lease is free", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    const connected = deferred<void>();
    const notifications: string[] = [];
    const failures: unknown[] = [];
    const listener = listenForOperationNotifications(env, {
      wake: (environment) => {
        notifications.push(environment);
      },
      connected: () => connected.resolve(),
      failed: (error) => {
        failures.push(error);
      },
      track: (work) => {
        void work;
      },
    });
    await connected.promise;
    const released = deferred<void>();
    const commit = deferred<void>();
    const releasing = getDb(env).transaction(async (tx) => {
      expect(
        await createOperationsRepository(asTransactionalClient(tx)).release(scope, claim)
      ).toBe(true);
      released.resolve();
      await commit.promise;
    });
    try {
      await released.promise;
      expect(notifications).toEqual([]);
      commit.resolve();
      await releasing;
      await vi.waitFor(() => expect(notifications).toEqual(["sandbox"]));
      const available = await repository().claimNextRecovery("sandbox");
      expect(available?.claim.operation.id).toBe(claim.operation.id);
      const fresh = await repository().createOrReplay(
        input({ requestKey: "rollback-notification" })
      );
      const rollbackClaim = await repository().claimAction(
        scope,
        fresh.record.operation.id,
        fresh.record.operation
      );
      await repository().requestExecution(scope, rollbackClaim);
      await expect(
        getDb(env).transaction(async (tx) => {
          await createOperationsRepository(asTransactionalClient(tx)).release(scope, rollbackClaim);
          throw new Error("Roll back release");
        })
      ).rejects.toThrow("Roll back release");
      await getDb(env).execute("SELECT pg_notify(?, ?)", [OPERATION_WAKE_CHANNEL, "production"]);
      await vi.waitFor(() => expect(notifications).toEqual(["sandbox", "production"]));
      expect(await repository().claimNextRecovery("sandbox")).toBeNull();
      expect(failures).toEqual([]);
    } finally {
      commit.resolve();
      await releasing;
      await listener.stop();
    }
  });

  it("drains a committed PostgreSQL burst exactly once through bounded workers", async () => {
    const claims: OperationClaim[] = [];
    for (let index = 0; index < 16; index += 1) {
      const claim = await createClaim({ requestKey: `latency-${index}` });
      await repository().requestExecution(scope, claim);
      claims.push(claim);
    }
    const startedIds = new Set<string>();
    const background = new Set<Promise<unknown>>();
    const execute = vi
      .spyOn(operationRecovery, "recoverOperationClaim")
      .mockImplementation(async (_env, _scope, claim) => {
        startedIds.add(claim.operation.id);
        return true;
      });
    const worker = startOperationWorker(
      env,
      {
        run: (task) => {
          background.add(task);
          void task.finally(() => background.delete(task));
        },
        awaitAll: async () => {
          await Promise.allSettled([...background]);
        },
        draining: false,
      },
      ["sandbox"],
      {
        run: (environment, consume) => runInClusterScope({ projectId: null, environment }, consume),
      }
    );
    try {
      await Promise.all(
        claims.map(async (claim) => {
          await repository().release(scope, claim);
        })
      );
      await vi.waitFor(() => expect(startedIds.size).toBe(claims.length));
      expect(execute).toHaveBeenCalledTimes(claims.length);
    } finally {
      await worker.stop();
      execute.mockRestore();
    }
  });

  it("competing consumers claim distinct due accepted work and skip an in-flight row lock", async () => {
    const ids: string[] = [];
    for (const key of ["first", "second", "third"]) {
      const prepared = await repository().createOrReplay(input({ requestKey: key }));
      const claim = await repository().claimAction(
        scope,
        prepared.record.operation.id,
        prepared.record.operation
      );
      await repository().requestExecution(scope, claim);
      await repository().release(scope, claim);
      ids.push(claim.operation.id);
    }
    await repository().createOrReplay(input({ requestKey: "never-accepted" }));
    const locked = deferred<void>();
    const unlock = deferred<void>();
    const holding = getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT id FROM operations WHERE id = ? FOR UPDATE", [ids[0]]);
      locked.resolve();
      await unlock.promise;
    });
    await locked.promise;
    try {
      const claims = await Promise.all(
        Array.from({ length: 4 }, () => repository().claimNextRecovery("sandbox"))
      );
      const obtained = claims.filter((value) => value !== null);
      expect(obtained.map(({ claim }) => claim.operation.id).sort()).toEqual(ids.slice(1).sort());
      expect(obtained.every((value) => value.scope.organizationId === scope.organizationId)).toBe(
        true
      );
      expect(await repository().claimNextRecovery("production")).toBeNull();
    } finally {
      unlock.resolve();
      await holding;
    }
    const remaining = await repository().claimNextRecovery("sandbox");
    expect(remaining?.claim.operation.id).toBe(ids[0]);
    expect(await repository().claimNextRecovery("sandbox")).toBeNull();
  });

  it("does not spend the exponential backoff while recent recovery stays hot", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    await repository().transition(scope, claim, {
      status: "queued",
      nextAction: { type: "wait", reason: "Queued" },
      resourceRef: null,
      error: null,
    });
    await repository().release(scope, claim);
    for (let index = 0; index < 6; index += 1) {
      const next = await repository().claimNextRecovery("sandbox");
      if (!next) throw new Error("Missing recent recovery claim");
      await repository().releaseRecovery(scope, next.claim);
      expect(
        await getDb(env).queryOne("SELECT recovery_check_count FROM operations WHERE id = ?", [
          claim.operation.id,
        ])
      ).toEqual({ recovery_check_count: 0 });
      await getDb(env).execute("UPDATE operations SET next_check_at = now() WHERE id = ?", [
        claim.operation.id,
      ]);
    }
    const old = await createClaim({ requestKey: "aged-after-hot-window" });
    await getDb(env).execute(
      "UPDATE operation_attempts SET execution_requested_at = sdp_format_timestamp(now() - interval '3 minutes') WHERE operation_id = ?",
      [old.operation.id]
    );
    await repository().requestExecution(scope, old);
    await repository().transition(scope, old, {
      status: "queued",
      nextAction: { type: "wait", reason: "Queued" },
      resourceRef: null,
      error: null,
    });
    await repository().release(scope, old);
    const olderClaim = await repository().claimRecovery(scope, old.operation.id);
    const older = olderClaim ? { claim: olderClaim } : null;
    if (!older) throw new Error("Missing older recovery claim");
    await repository().releaseRecovery(scope, older.claim);
    const delay = await getDb(env).queryOne<{ seconds: number }>(
      "SELECT EXTRACT(EPOCH FROM next_check_at - now())::float8 AS seconds FROM operations WHERE id = ?",
      [old.operation.id]
    );
    expect(delay?.seconds).toBeGreaterThan(13);
    expect(delay?.seconds).toBeLessThanOrEqual(15);
  });

  it("checks recent accepted progress every two seconds and backs off once old or unhealthy", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    await repository().transition(scope, claim, {
      status: "queued",
      nextAction: { type: "wait", reason: "Queued" },
      resourceRef: null,
      error: null,
    });
    await repository().release(scope, claim);
    const worker = await repository().claimNextRecovery("sandbox");
    if (worker === null) throw new Error("Expected recent accepted work");
    await repository().releaseRecovery(scope, worker.claim);
    const recent = await getDb(env).queryOne<{ seconds: number }>(
      "SELECT EXTRACT(EPOCH FROM next_check_at - now())::float8 AS seconds FROM operations WHERE id = ?",
      [claim.operation.id]
    );
    expect(recent?.seconds).toBeGreaterThan(0);
    expect(recent?.seconds).toBeLessThanOrEqual(2);
    const oldClaim = await createClaim({ requestKey: "old-accepted" });
    await getDb(env).execute(
      "UPDATE operation_attempts SET execution_requested_at = sdp_format_timestamp(now() - interval '3 minutes') WHERE operation_id = ?",
      [oldClaim.operation.id]
    );
    await repository().requestExecution(scope, oldClaim);
    await repository().transition(scope, oldClaim, {
      status: "queued",
      nextAction: { type: "wait", reason: "Queued" },
      resourceRef: null,
      error: null,
    });
    await repository().release(scope, oldClaim);
    await getDb(env).execute("UPDATE operations SET recovery_check_count = 5 WHERE id = ?", [
      oldClaim.operation.id,
    ]);
    const older = await repository().claimRecovery(scope, oldClaim.operation.id);
    if (older === null) throw new Error("Expected older accepted work");
    await repository().releaseRecovery(scope, older);
    const backoff = await getDb(env).queryOne<{ seconds: number }>(
      "SELECT EXTRACT(EPOCH FROM next_check_at - now())::float8 AS seconds FROM operations WHERE id = ?",
      [oldClaim.operation.id]
    );
    expect(backoff?.seconds).toBeGreaterThan(298);
    expect(backoff?.seconds).toBeLessThanOrEqual(300);
    await getDb(env).execute(
      "UPDATE operations SET next_check_at = now(), recovery_check_count = 5, error = ?::jsonb WHERE id = ?",
      [
        JSON.stringify({ code: "SERVICE_UNAVAILABLE", message: "Provider unavailable" }),
        claim.operation.id,
      ]
    );
    const unhealthy = await repository().claimNextRecovery("sandbox");
    if (unhealthy === null) throw new Error("Expected retryable failed check");
    await repository().releaseRecovery(scope, unhealthy.claim);
    const retry = await getDb(env).queryOne<{ seconds: number }>(
      "SELECT EXTRACT(EPOCH FROM next_check_at - now())::float8 AS seconds FROM operations WHERE id = ?",
      [claim.operation.id]
    );
    expect(retry?.seconds).toBeGreaterThan(298);
  });

  it("uses the database clock to protect a live recovery lease", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    await repository().release(scope, claim);
    const owner = await repository().claimRecovery(scope, claim.operation.id);
    if (!owner) throw new Error("Expected recovery owner");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    try {
      expect(await repository().claimRecovery(scope, claim.operation.id)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("does not let an expired worker postpone its successor's recovery", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim);
    await repository().release(scope, claim);
    const expired = await repository().claimRecovery(scope, claim.operation.id);
    if (expired === null) throw new Error("Expected due recovery claim");
    expect(expired.firstExecutionClaim).toBe(true);
    await expireLease(expired);
    expect(await repository().releaseRecovery(scope, expired)).toBe(false);
    const successor = (await repository().claimNextRecovery("sandbox"))?.claim;
    expect(successor?.operation.id).toBe(claim.operation.id);
    expect(successor?.fence).toBeGreaterThan(expired.fence);
    expect(successor?.firstExecutionClaim).toBe(false);
  });

  it("only an unsigned unexecuted action refreshes without authoritative evidence", async () => {
    const claim = await createClaim();
    await repository().release(scope, claim);
    const refreshed = await repository().replacePreparedAction(
      scope,
      claim.operation.id,
      claim.operation,
      input().prepared,
      { kind: "never_dispatched" }
    );
    expect(refreshed.version).toBe(2);
    expect(refreshed.actionId).not.toBe(claim.operation.actionId);
    const current = await repository().claimAction(scope, refreshed.id, refreshed);
    await repository().recordSignedAttempt(scope, current, signed);
    await repository().release(scope, current);
    await expect(
      repository().replacePreparedAction(
        scope,
        current.operation.id,
        current.operation,
        input().prepared,
        { kind: "never_dispatched" }
      )
    ).rejects.toThrow("must be reconciled");
  });

  it("allows one concurrent route preparation without creating an execution attempt", async () => {
    const { record } = await repository().createOrReplay(
      input({
        intent: { kind: "earn.withdraw", positionId: "position_1", amount: { kind: "all" } },
        prepared: {
          ...input().prepared,
          nextAction: { type: "refresh" },
          buildRef: null,
        },
      })
    );
    const results = await Promise.allSettled(
      ["direct", "queued"].map((id) =>
        repository().replacePreparedAction(
          scope,
          record.operation.id,
          record.operation,
          { ...input().prepared, buildRef: { kind: "earn.strategy_transaction", id } },
          { kind: "never_dispatched" }
        )
      )
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const current = await repository().get(scope, record.operation.id);
    expect(current?.operation.version).toBe(record.operation.version + 1);
    expect(current?.actionPrincipal).toEqual(record.actionPrincipal);
    expect(current?.operation.intent).toEqual(record.operation.intent);
    expect(await repository().getAttempt(scope, record.operation.id)).toBeNull();
  });

  it("cancellation actions remain executable after cancellation intent is durable", async () => {
    const claim = await createClaim();
    await repository().release(scope, claim);
    await repository().requestCancellation(scope, claim.operation.id);
    const cancellation = await repository().replacePreparedAction(
      scope,
      claim.operation.id,
      claim.operation,
      input().prepared,
      { kind: "never_dispatched" },
      "cancel",
      { kind: "member", userId: USER }
    );
    const cancellationClaim = await repository().claimAction(scope, cancellation.id, cancellation);
    expect(cancellationClaim.purpose).toBe("cancel");
    await repository().recordSignedAttempt(scope, cancellationClaim, signed);
    expect(await repository().markDispatchStarted(scope, cancellationClaim)).toBe(true);
  });

  it("settlement requires its original authoritative row and never reopens terminal state", async () => {
    const claim = await createClaim();
    const resourceRef = { kind: "earn.movement", id: "movement_1" };
    await repository().transition(scope, claim, {
      status: "submitted",
      nextAction: { type: "wait", reason: "confirmation" },
      resourceRef,
      error: null,
    });
    await expect(
      repository().transition(scope, claim, {
        status: "completed",
        nextAction: null,
        resourceRef: { ...resourceRef, id: "movement_2" },
        error: null,
      })
    ).rejects.toThrow("resource changed");
    const completed = await repository().transition(scope, claim, {
      status: "completed",
      nextAction: null,
      resourceRef,
      error: null,
    });
    expect(completed.status).toBe("completed");
    expect(completed.nextAction).toBeNull();
    await expect(
      repository().transition(scope, claim, {
        status: "submitted",
        nextAction: null,
        resourceRef,
        error: null,
      })
    ).rejects.toThrow("status transition");
  });

  it("SQL also prevents rewriting intent and initiating authority", async () => {
    const claim = await createClaim();
    await expect(
      getDb(env).execute(
        "UPDATE operations SET intent = jsonb_set(intent, '{strategyId}', '\"different\"') WHERE id = ?",
        [claim.operation.id]
      )
    ).rejects.toThrow("immutable");
    await expect(
      getDb(env).execute(
        'UPDATE operations SET principal = \'{"kind":"member","userId":"different"}\'::jsonb WHERE id = ?',
        [claim.operation.id]
      )
    ).rejects.toThrow("immutable");
  });

  it("only the named worker restores the exact leased action principal", async () => {
    const claim = await createClaim();
    await expect(
      runAsRecordedOperationPrincipal(env, scope, claim, async () => currentMoneyPrincipal())
    ).rejects.toThrow("restricted to its recovery worker");
    const restored = await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runAsRecordedOperationPrincipal(env, scope, claim, async () => currentMoneyPrincipal())
    );
    expect(restored).toEqual({ kind: "member", userId: USER });
    await expireLease(claim);
    await expect(
      runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runAsRecordedOperationPrincipal(env, scope, claim, async () => currentMoneyPrincipal())
      )
    ).rejects.toThrow("lease changed");
  });

  it("reclaims accepted queued work without changing its attempt or reviewed authority", async () => {
    const service = new OperationsService(repository());
    const principal = { kind: "member" as const, userId: USER };
    const operation = createdOperation(
      await runAsMoneyPrincipal(principal, () =>
        service.prepare(scope, {
          source: input().source,
          intent: input().intent,
          requestKey: "accepted-replay",
          fingerprint: input().fingerprint,
          prepared: {
            ...input().prepared,
            terms: {
              ...input().prepared.terms,
              options: [
                { id: "direct", label: "Direct", settlement: "instant", estimatedSeconds: null },
              ],
            },
          },
        })
      )
    );
    const body = {
      actionId: operation.actionId,
      version: operation.version,
      signedTransaction: signed.signedTransaction,
    };
    const first = await runAsMoneyPrincipal(principal, () =>
      service.claimSubmission(scope, operation.id, body)
    );
    await repository().recordSignedAttempt(scope, first, signed);
    const requested = await repository().requestExecution(scope, first);
    await service.transition(scope, first, {
      status: "queued",
      nextAction: { type: "wait", reason: "Execution queued" },
      resourceRef: null,
      error: null,
    });
    await repository().release(scope, first);
    await getDb(env).execute(
      `UPDATE operations SET terms = jsonb_set(terms, '{expiresAt}', '"2020-01-01T00:00:00.000Z"') WHERE id = ?`,
      [operation.id]
    );
    const replay = await runAsMoneyPrincipal(principal, () =>
      service.claimSubmission(scope, operation.id, body)
    );
    expect(replay.operation.status).toBe("queued");
    expect(replay.attempt).toMatchObject({
      id: first.attempt.id,
      executionRequestedAt: requested.executionRequestedAt,
      executionLane: "sync",
      dispatchStartedAt: null,
      signedTransaction: signed.signedTransaction,
    });
    await repository().release(scope, replay);
    await expect(
      runAsMoneyPrincipal({ kind: "member", userId: "another-user" }, () =>
        service.claimSubmission(scope, operation.id, body)
      )
    ).rejects.toThrow("authenticated action principal");
    await expect(
      runAsMoneyPrincipal(principal, () =>
        service.claimSubmission(scope, operation.id, { ...body, version: body.version + 1 })
      )
    ).rejects.toThrow("terms version changed");
    const invalidSelection = { ...body, optionId: "different" };
    await expect(
      runAsMoneyPrincipal(principal, () =>
        service.claimSubmission(scope, operation.id, invalidSelection)
      )
    ).rejects.toThrow("Unrecognized key");
    expect(
      await getDb(env).queryOne(
        "SELECT count(*)::int AS count FROM operation_attempts WHERE operation_id = ?",
        [operation.id]
      )
    ).toEqual({ count: 1 });
  });

  it("expired owner-signed attempts remain recoverable while new expired custody proposals refuse", async () => {
    const service = new OperationsService(repository());
    const expired = {
      ...input().prepared,
      terms: { ...input().prepared.terms, expiresAt: "2020-01-01T00:00:00.000Z" },
    };
    const principal = { kind: "member" as const, userId: USER };
    const ownerOperation = createdOperation(
      await runAsMoneyPrincipal(principal, () =>
        service.prepare(scope, {
          source: input().source,
          intent: input().intent,
          requestKey: "expired-external",
          fingerprint: input().fingerprint,
          prepared: expired,
        })
      )
    );
    await expect(
      runAsMoneyPrincipal(principal, () =>
        service.claimSubmission(scope, ownerOperation.id, {
          actionId: ownerOperation.actionId,
          version: 1,
          signedTransaction: signed.signedTransaction,
        })
      )
    ).resolves.toMatchObject({ recoveryRequired: false });
    const custody = createdOperation(
      await runAsMoneyPrincipal(principal, () =>
        service.prepare(scope, {
          source: input().source,
          intent: input().intent,
          requestKey: "expired-custody",
          fingerprint: input().fingerprint,
          prepared: { ...expired, nextAction: { type: "submit" } },
        })
      )
    );
    await expect(
      runAsMoneyPrincipal(principal, () =>
        service.claimSubmission(scope, custody.id, {
          actionId: custody.actionId,
          version: 1,
        })
      )
    ).rejects.toThrow("terms expired");
  });

  it("retains the submission barrier across action versions", async () => {
    const claim = await createClaim();
    await repository().requestExecution(scope, claim, authorization);
    await repository().release(scope, claim);
    await getDb(env).execute(
      `UPDATE operations SET action_id = 'new-review', action_version = action_version + 1,
         status = 'prepared', next_action = '{"type":"submit"}'::jsonb WHERE id = ?`,
      [claim.operation.id]
    );
    const current = await repository().get(scope, claim.operation.id);
    if (current === null) throw new Error("Missing operation");
    expect(current.operation.canCancel).toBe(false);
    const before = current.operation;
    for (const mutation of [
      () => repository().cancelPreparation(scope, before.id),
      () => repository().requireRefreshablePreparation(scope, before.id, before),
      () =>
        repository().replacePreparedAction(scope, before.id, before, input().prepared, {
          kind: "never_dispatched",
        }),
    ])
      await expect(mutation()).rejects.toMatchObject({
        details: { reason: "operation_already_submitted" },
      });
    expect((await repository().get(scope, before.id))?.operation).toEqual(before);
  });

  it("sees acceptance committed while a cancellation is waiting for its operation lock", async () => {
    const claim = await createClaim();
    let releaseAcceptance = () => {};
    let signalAccepted = () => {};
    const holdAcceptance = new Promise<void>((resolve) => {
      releaseAcceptance = resolve;
    });
    const accepted = new Promise<void>((resolve) => {
      signalAccepted = resolve;
    });
    const acceptance = getDb(env).transaction(async (tx) => {
      await repository().requestExecutionWithin(tx, scope, claim, "acceptance-race", authorization);
      signalAccepted();
      await holdAcceptance;
    });
    await accepted;
    const cancellation = Promise.allSettled([
      repository().cancelPreparation(scope, claim.operation.id),
    ]);
    try {
      const deadline = Date.now() + 5_000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        const result = await getDb(env).queryOne<{ waiting: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid()
               AND wait_event_type = 'Lock' AND query LIKE 'SELECT id, organization_id, project_id,%') AS waiting`
        );
        waiting = result?.waiting === true;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally {
      releaseAcceptance();
    }
    await acceptance;
    expect(await cancellation).toMatchObject([
      { status: "rejected", reason: { details: { reason: "operation_already_submitted" } } },
    ]);
    expect(
      (await repository().get(scope, claim.operation.id))?.operation.cancelRequestedAt
    ).toBeNull();
  });

  async function seedHistoryOperation(
    requestKey: string,
    status: OperationStatus,
    day: number,
    overrides: Partial<CreateOperationInput> = {}
  ) {
    const { record } = await repository().createOrReplay(input({ requestKey, ...overrides }));
    await getDb(env).execute(
      "UPDATE operations SET status = ?, next_action = NULL, created_at = ? WHERE id = ?",
      [status, `2026-11-${String(day).padStart(2, "0")}T12:00:00.000Z`, record.operation.id]
    );
    return record.operation.id;
  }

  it("filters preparations before cursor pagination in movement history", async () => {
    const older = await seedHistoryOperation("older-movement", "awaiting_signature", 1);
    await seedHistoryOperation("preparation", "prepared", 2);
    const completed = await seedHistoryOperation("newer-movement", "completed", 3);
    const service = new OperationsService(repository());
    const movementFilters = { ownerAddress: "owner", status: "movement", limit: 1 } as const;
    const firstMovement = await service.list(scope, movementFilters);
    expect(firstMovement.operations.map(({ id }) => id)).toEqual([completed]);
    expect(firstMovement.nextCursor).not.toBeNull();
    const secondMovement = await service.list(scope, {
      ...movementFilters,
      cursor: firstMovement.nextCursor ?? undefined,
    });
    expect(secondMovement.operations.map(({ id }) => id)).toEqual([older]);
    expect(secondMovement.nextCursor).toBeNull();
  });

  it("paginates old active actions independently of newer terminal and foreign history", async () => {
    const older = await seedHistoryOperation("older-active", "awaiting_signature", 1);
    const newer = await seedHistoryOperation("newer-active", "prepared", 2);
    const completed = await seedHistoryOperation("completed-history", "completed", 3);
    const service = new OperationsService(repository());
    await getDb(env).execute(
      `INSERT INTO operations
         (id, organization_id, project_id, environment, kind, status, intent, source,
          principal, action_principal, request_key, fingerprint, action_id, terms,
          created_at, updated_at)
       SELECT operation.id || '_history_' || history.number,
              organization_id, project_id, environment, kind, status, intent, source,
              principal, action_principal, request_key || '_history_' || history.number,
              fingerprint, action_id || '_history_' || history.number, terms,
              '2026-11-20T12:00:00.000Z', updated_at
         FROM operations operation CROSS JOIN generate_series(1, 1000) history(number)
        WHERE operation.id = ?`,
      [completed]
    );
    await seedHistoryOperation("failed-history", "failed", 4);
    await seedHistoryOperation("cancelled-history", "cancelled", 5);
    await seedHistoryOperation("other-owner", "settling", 6, {
      source: { ownerAddress: "other-owner" },
      intent: {
        kind: "earn.deposit",
        strategyId: "strategy_1",
        source: { ownerAddress: "other-owner" },
        amount: { mint: "mint", value: "1" },
      },
    });
    await seedHistoryOperation("other-project", "queued", 7, { projectId: "sibling-project" });
    const first = await service.list(scope, { ownerAddress: "owner", status: "active", limit: 1 });
    expect(first.operations.map((operation) => operation.id)).toEqual([newer]);
    expect(first.nextCursor).not.toBeNull();
    const second = await service.list(scope, {
      ownerAddress: "owner",
      status: "active",
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.operations.map((operation) => operation.id)).toEqual([older]);
    expect(second.nextCursor).toBeNull();

    await getDb(env).execute("UPDATE operations SET status = 'completed' WHERE id = ?", [newer]);
    expect(
      (await service.list(scope, { ownerAddress: "owner", status: "active" })).operations.map(
        (operation) => operation.id
      )
    ).toEqual([older]);
    expect(
      (await service.list(scope, { ownerAddress: "owner", status: "failed" })).operations
    ).toHaveLength(1);
    const history = await service.list(scope, { ownerAddress: "owner" });
    expect(history.operations).toHaveLength(50);
    expect(history.nextCursor).not.toBeNull();
  });

  it("history filters wallets before pagination and requires an explicit owner address", async () => {
    const ownerOperation = await repository().createOrReplay(input());
    const custodyIntent = {
      kind: "earn.deposit" as const,
      strategyId: "strategy_1",
      source: { walletId: "wallet_1" },
      amount: { mint: "mint", value: "1" },
    };
    const custody = await repository().createOrReplay(
      input({ intent: custodyIntent, requestKey: "custody" })
    );
    await repository().createOrReplay(
      input({
        intent: { ...custodyIntent, source: { walletId: "wallet_2" } },
        requestKey: "other-wallet",
      })
    );
    const visible = await repository().list(scope, {
      before: null,
      limit: 10,
      allowedWalletIds: ["wallet_1"],
    });
    expect(visible.map((row) => row.operation.id)).toEqual([custody.record.operation.id]);
    const filters = { before: null, limit: 10, allowedWalletIds: ["wallet_1"] };
    const customers = await repository().list(scope, { ...filters, scope: "customers" });
    expect(customers.map((row) => row.operation.id)).toEqual([ownerOperation.record.operation.id]);
    const combined = await repository().list(scope, { ...filters, scope: "all" });
    expect(combined.map((row) => row.operation.id).sort()).toEqual(
      [custody.record.operation.id, ownerOperation.record.operation.id].sort()
    );
    expect(
      await repository().list({ ...scope, projectId: "other" }, { ...filters, scope: "customers" })
    ).toEqual([]);
    const owner = await repository().list(scope, {
      before: null,
      limit: 10,
      ownerAddress: "owner",
      allowedWalletIds: [],
    });
    expect(owner.map((row) => row.operation.id)).toEqual([ownerOperation.record.operation.id]);
    expect(
      await repository().list(scope, { before: null, limit: 10, ownerAddress: "someone-else" })
    ).toEqual([]);
  });

  it("cancels custody builds while exposed owner bytes remain uncertain", async () => {
    const ownerOperation = await repository().createOrReplay(input());
    expect(ownerOperation.record.operation.canCancel).toBe(false);
    await expect(
      repository().cancelPreparation(scope, ownerOperation.record.operation.id)
    ).rejects.toMatchObject({ details: { reason: "wallet_transaction_outcome_unknown" } });
    await repository().requestCancellation(scope, ownerOperation.record.operation.id);
    expect(
      await repository().cancelUndispatched(scope, ownerOperation.record.operation.id)
    ).toBeNull();
    const custody = await repository().createOrReplay(
      input({
        requestKey: "custody",
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy_1",
          source: { walletId: "wallet_1" },
          amount: { mint: "mint", value: "1" },
        },
        prepared: { ...input().prepared, nextAction: { type: "submit" } },
      })
    );
    expect(custody.record.operation.canCancel).toBe(true);
    const cancelled = await repository().cancelPreparation(scope, custody.record.operation.id);
    expect(cancelled).toMatchObject({ status: "cancelled", canCancel: false });
    expect(await repository().cancelPreparation(scope, custody.record.operation.id)).toEqual(
      cancelled
    );
  });

  it("still lists a project holding a route choice an earlier revision stored", async () => {
    const intent = { kind: "earn.withdraw", positionId: "p", amount: { kind: "all" } } as const;
    const [choice, other] = await Promise.all(
      ["choice", "other"].map((requestKey) =>
        repository().createOrReplay(input({ requestKey, intent }))
      )
    );
    const id = choice?.record.operation.id ?? "";
    await getDb(env).execute(
      "UPDATE operations SET next_action = ?::jsonb, build_ref = ?::jsonb WHERE id = ?",
      [
        JSON.stringify({ type: "select_option" }),
        JSON.stringify({ kind: "earn.withdrawal_options", id: "choices_1" }),
        id,
      ]
    );
    const listed = await repository().list(scope, {
      before: null,
      limit: 10,
      ownerAddress: "owner",
      status: "active",
    });
    expect(listed.map((row) => row.operation.id).sort()).toEqual(
      [id, other?.record.operation.id].sort()
    );
    // This choice exposed no transaction, even for an external owner.
    expect((await repository().get(scope, id))?.operation).toMatchObject({
      status: "prepared",
      nextAction: { type: "refresh" },
      canCancel: true,
    });
    expect(await repository().cancelPreparation(scope, id)).toMatchObject({
      status: "cancelled",
      canCancel: false,
      nextAction: null,
    });
  });

  it("blocks preparation changes during a submission claim without treating an empty attempt as accepted", async () => {
    const { record } = await repository().createOrReplay(
      input({
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy_1",
          source: { walletId: "wallet_1" },
          amount: { mint: "mint", value: "1" },
        },
        prepared: { ...input().prepared, nextAction: { type: "submit" } },
      })
    );
    const claim = await repository().claimAction(scope, record.operation.id, record.operation);
    expect((await repository().get(scope, record.operation.id))?.operation.canCancel).toBe(false);
    await expect(repository().cancelPreparation(scope, record.operation.id)).rejects.toMatchObject({
      details: { reason: "operation_in_progress" },
    });
    await expect(
      repository().requireRefreshablePreparation(scope, record.operation.id, record.operation)
    ).rejects.toMatchObject({ details: { reason: "operation_in_progress" } });
    await repository().release(scope, claim);
    expect((await repository().get(scope, record.operation.id))?.operation.canCancel).toBe(true);
    expect(await repository().cancelPreparation(scope, record.operation.id)).toMatchObject({
      status: "cancelled",
      canCancel: false,
    });
    await expect(repository().requestExecution(scope, claim)).rejects.toThrow("lease changed");
  });

  it("cancels queued wallet acceptance locally while an owner-signed message stays uncertain", async () => {
    for (const kind of ["wallet", "address"] as const) {
      const source = kind === "wallet" ? { walletId: "wallet_1" } : { ownerAddress: "owner" };
      const { record } = await repository().createOrReplay(
        input({
          requestKey: `queued-${kind}`,
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy_1",
            source,
            amount: { mint: "mint", value: "1" },
          },
        })
      );
      const claim = await repository().claimAction(scope, record.operation.id, record.operation);
      await repository().requestExecution(scope, claim);
      await repository().transition(scope, claim, {
        status: "queued",
        error: null,
        nextAction: { type: "wait", reason: "Execution queued" },
        resourceRef: null,
      });
      await repository().requestCancellation(scope, record.operation.id);
      const cancelled = await repository().cancelUndispatched(scope, record.operation.id);
      if (kind === "wallet") {
        expect(cancelled).toMatchObject({ status: "cancelled", nextAction: null });
        expect((await repository().get(scope, record.operation.id))?.claimToken).toBeNull();
        await expect(repository().recordSignedAttempt(scope, claim, signed)).rejects.toThrow(
          "lease changed"
        );
        expect(await repository().claimRecovery(scope, record.operation.id)).toBeNull();
      } else expect(cancelled).toBeNull();
    }
  });

  it("cancels only exact known-unsent proposal evidence and retains signed or uncertain attempts", async () => {
    for (const mode of ["known-unsent", "signed", "uncertain", "wrong-attempt"] as const) {
      const { record } = await repository().createOrReplay(input({ requestKey: mode }));
      const claim = await repository().claimAction(scope, record.operation.id, record.operation);
      if (mode === "signed") await repository().recordSignedAttempt(scope, claim, signed);
      await repository().recordProposalBinding(scope, claim, {
        provider: "fireblocks",
        externalId: claim.attempt.id,
        connectionId: "connection",
        accountFingerprint: "fingerprint",
        vaultAccountId: "account",
        assetId: "SOL_TEST",
        sourceAddress: "owner",
      });
      await repository().markDispatchStarted(scope, claim);
      const reference =
        mode === "uncertain"
          ? null
          : {
              kind: "custody.proposal_not_sent",
              id: mode === "wrong-attempt" ? "different-attempt" : claim.attempt.id,
            };
      await repository().transition(scope, claim, {
        status: "awaiting_signature",
        nextAction: { type: "wait", reason: "Refresh review" },
        resourceRef: reference,
        error: { code: "SIGNING_REJECTED", message: "Signing request was not sent" },
      });
      expect(await repository().cancelUndispatched(scope, record.operation.id)).toBeNull();
      await repository().requestCancellation(scope, record.operation.id);
      const result = await repository().cancelUndispatched(scope, record.operation.id);
      if (mode === "known-unsent")
        expect(result).toMatchObject({
          status: "cancelled",
          resourceRef: reference,
          nextAction: null,
        });
      else expect(result).toBeNull();
    }
  });

  it("retains authorized withdrawal source across a refresh without relying on a build row", async () => {
    const prepared = {
      ...input().prepared,
      nextAction: { type: "refresh" as const },
      buildRef: null,
    };
    const withdrawal = input({
      intent: { kind: "earn.withdraw", positionId: "discovered-selector", amount: { kind: "all" } },
      source: { walletId: "wallet_1" },
      prepared,
    });
    const { record } = await repository().createOrReplay(withdrawal);
    expect(
      (
        await repository().list(scope, { before: null, limit: 10, allowedWalletIds: ["wallet_1"] })
      ).map((row) => row.operation.id)
    ).toEqual([record.operation.id]);
    expect(
      await repository().list(scope, { before: null, limit: 10, ownerAddress: "owner" })
    ).toEqual([]);
    await repository().replacePreparedAction(
      scope,
      record.operation.id,
      record.operation,
      { ...prepared, buildRef: { kind: "earn.queued_transaction", id: "queued_1" } },
      { kind: "never_dispatched" }
    );
    expect((await repository().get(scope, record.operation.id))?.source).toEqual({
      walletId: "wallet_1",
    });
    await expect(
      repository().createOrReplay({ ...withdrawal, source: { ownerAddress: "owner" } })
    ).rejects.toThrow("different operation input");
    await expect(
      getDb(env).execute("UPDATE operations SET source = ?::jsonb WHERE id = ?", [
        JSON.stringify({ ownerAddress: "owner" }),
        record.operation.id,
      ])
    ).rejects.toThrow("immutable");
    await expect(
      repository().createOrReplay(input({ source: { walletId: "wallet_1" } }))
    ).rejects.toThrow("authorized operation source");
  });

  it("finds a signed discovered queue by durable position without crossing project references", async () => {
    const ownerAddress = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
    const db = getDb(env);
    async function seedRequest(projectId: string, suffix: string) {
      const positionId = `position_${suffix}`;
      const requestId = `request_${suffix}`;
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment,
           provider, kind, owner_address, vault_address, token_mint, share_mint,
           label, activated_at, cost_basis_known)
         VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, 'token',
           'share', 'Discovered strategy', sdp_iso_now(), FALSE)`,
        [positionId, ORG, projectId, ownerAddress, `strategy_${suffix}`]
      );
      await db.execute(
        `INSERT INTO earn_vault_withdrawal_requests (id, organization_id, project_id,
           environment, provider, position_id, owner_address, vault_address,
           token_mint, share_mint, request_address, status, shares, quoted_assets,
           share_decimals, asset_decimals, discount_bps, maturity_timestamp,
           deadline_timestamp, client_request_id, idempotency_fingerprint,
           creation_signature)
         VALUES (?, ?, ?, 'sandbox', 'veda', ?, ?, ?, 'token', 'share', ?,
           'creating', '10', '9', 6, 6, 25, 1700000060, 1700000120, ?, ?, 'signature')`,
        [
          requestId,
          ORG,
          projectId,
          positionId,
          ownerAddress,
          `strategy_${suffix}`,
          `queue_${suffix}`,
          `key_${suffix}`,
          `fingerprint_${suffix}`,
        ]
      );
      return { positionId, requestId };
    }
    const local = await seedRequest(scope.projectId, "local");
    const sibling = await seedRequest(`prj_${ORG}_production`, "sibling");
    async function linkRequest(requestId: string) {
      const { record } = await repository().createOrReplay(
        input({
          requestKey: requestId,
          source: { ownerAddress },
          intent: {
            kind: "earn.withdraw",
            positionId: `earn_discovered_${requestId}`,
            amount: { kind: "all" },
          },
          prepared: {
            ...input().prepared,
            buildRef: { kind: "earn.queued_transaction", id: `build_${requestId}` },
          },
        })
      );
      const claim = await repository().claimAction(scope, record.operation.id, record.operation);
      await repository().transition(scope, claim, {
        status: "submitted",
        error: null,
        nextAction: { type: "wait", reason: "settlement" },
        resourceRef: { kind: "earn.withdrawal_request", id: requestId },
      });
      return record.operation.id;
    }
    const operationId = await linkRequest(local.requestId);
    await linkRequest(sibling.requestId);
    expect(
      (
        await repository().list(scope, {
          positionId: local.positionId,
          ownerAddress,
          before: null,
          limit: 10,
        })
      ).map((row) => row.operation.id)
    ).toEqual([operationId]);
    expect(
      await repository().list(scope, {
        positionId: sibling.positionId,
        ownerAddress,
        before: null,
        limit: 10,
      })
    ).toEqual([]);
  });

  it("finds the operation behind an Earn movement, a queued payout's withdrawal included, in its own project", async () => {
    const ownerAddress = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
    const db = getDb(env);
    /**
     * The ledger rows a build writes for one submitted attempt: a direct movement records the
     * attempt as its request, and a queued payout settles a provider request that records it.
     */
    async function seedLedger(
      projectId: string,
      suffix: string,
      attemptId: string,
      queued: boolean
    ) {
      const positionId = `position_${suffix}`;
      const requestId = queued ? `request_${suffix}` : null;
      // A payout row's id is fixed by its request (migration 0119).
      const movementId =
        requestId === null ? `movement_${suffix}` : `earn_queue_fulfillment_${requestId}`;
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment,
           provider, kind, owner_address, vault_address, token_mint, share_mint,
           label, activated_at, cost_basis_known)
         VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, 'token',
           'share', 'Queued strategy', sdp_iso_now(), FALSE)`,
        [positionId, ORG, projectId, ownerAddress, `strategy_${suffix}`]
      );
      if (requestId !== null) {
        await db.execute(
          `INSERT INTO earn_vault_withdrawal_requests (id, organization_id, project_id,
             environment, provider, position_id, owner_address, vault_address,
             token_mint, share_mint, request_address, status, shares, quoted_assets,
             share_decimals, asset_decimals, discount_bps, maturity_timestamp,
             deadline_timestamp, client_request_id, idempotency_fingerprint,
             creation_signature)
           VALUES (?, ?, ?, 'sandbox', 'veda', ?, ?, ?, 'token', 'share', ?,
             'creating', '10', '9', 6, 6, 25, 1700000060, 1700000120, ?, ?, 'signature')`,
          [
            requestId,
            ORG,
            projectId,
            positionId,
            ownerAddress,
            `strategy_${suffix}`,
            `queue_${suffix}`,
            attemptId,
            `fingerprint_${suffix}`,
          ]
        );
      }
      await db.execute(
        `INSERT INTO earn_movements (id, organization_id, project_id, environment, provider,
           execution_model, direction, position_id, status, confirmed_at, settled_at,
           denomination, amount_requested, amount_settled, owner_address, vault_address,
           destination_address, provider_reference, signature, idempotency_fingerprint,
           request_id, withdrawal_request_id)
         VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', 'withdrawal', ?, 'finalized',
           sdp_iso_now(), sdp_iso_now(), 'share', '10', '10', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          movementId,
          ORG,
          projectId,
          positionId,
          ownerAddress,
          `strategy_${suffix}`,
          ownerAddress,
          `queue_${suffix}`,
          `payout_signature_${suffix}`,
          `payout_fingerprint_${suffix}`,
          requestId === null ? attemptId : null,
          requestId,
        ]
      );
      return movementId;
    }
    async function submitted(
      requestKey: string,
      resourceRef: { kind: "earn.movement" | "earn.withdrawal_request"; id: string }
    ) {
      const { record } = await repository().createOrReplay(
        input({
          requestKey,
          source: { ownerAddress },
          intent: { kind: "earn.withdraw", positionId: "position_local", amount: { kind: "all" } },
        })
      );
      const claim = await repository().claimAction(scope, record.operation.id, record.operation);
      await repository().transition(scope, claim, {
        status: "submitted",
        error: null,
        nextAction: { type: "wait", reason: "settlement" },
        resourceRef,
      });
      return { operationId: record.operation.id, attemptId: claim.attempt.id };
    }
    const direct = await submitted("direct", { kind: "earn.movement", id: "movement_direct" });
    const queued = await submitted("request_local", {
      kind: "earn.withdrawal_request",
      id: "request_local",
    });
    // An attempt in this scope whose ledger rows sit in the sibling project: never a match.
    const crossing = await submitted("request_sibling", {
      kind: "earn.withdrawal_request",
      id: "request_sibling",
    });
    const movement = await seedLedger(scope.projectId, "direct", direct.attemptId, false);
    const payout = await seedLedger(scope.projectId, "local", queued.attemptId, true);
    const sibling = await seedLedger(`prj_${ORG}_production`, "sibling", crossing.attemptId, true);
    const behind = async (movementId: string) =>
      (await repository().list(scope, { movementId, ownerAddress, before: null, limit: 10 })).map(
        (row) => row.operation.id
      );
    expect(await behind(movement)).toEqual([direct.operationId]);
    expect(await behind(payout)).toEqual([queued.operationId]);
    expect(await behind(sibling)).toEqual([]);
    expect(await behind("movement_unknown")).toEqual([]);
  });

  it("lists a strategy's deposits and the withdrawals from its positions, whichever row names the position", async () => {
    const db = getDb(env);
    // One wallet holds one position per vault, so each holding has its own wallet.
    const owner = (wallet: string) => `3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEg${wallet}`;
    for (const strategy of ["a", "b"])
      await db.execute(
        `INSERT INTO earn_strategies (id, provider, provider_reference, name, source_kind,
           deposit_mints, share_mint, apy_type, liquidity_term, environment, host_cluster)
         VALUES (?, 'veda', ?, ?, 'defi', ?::jsonb, ?, 'variable', 'instant', 'sandbox', 'devnet')`,
        [
          `strategy_${strategy}`,
          `vault_${strategy}`,
          `Strategy ${strategy}`,
          JSON.stringify([`token_${strategy}`]),
          `share_${strategy}`,
        ]
      );
    /** A wallet's holding; one written before positions recorded a strategy has none. */
    async function seedPosition(id: string, wallet: string, strategy: string, recorded = true) {
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment,
           provider, kind, owner_address, vault_address, token_mint, share_mint,
           label, activated_at, strategy_id)
         VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, ?, ?, 'Strategy',
           sdp_iso_now(), ?)`,
        [
          id,
          ORG,
          scope.projectId,
          owner(wallet),
          `vault_${strategy}`,
          `token_${strategy}`,
          `share_${strategy}`,
          recorded ? `strategy_${strategy}` : null,
        ]
      );
    }
    await seedPosition("position_a", "A", "a");
    await seedPosition("position_legacy", "L", "a", false);
    await seedPosition("position_b", "B", "b");
    // A discovered holding: its build names the strategy, and its exits claim a position.
    await seedPosition("position_claimed", "D", "a");
    await db.execute(
      `INSERT INTO earn_wallet_transactions (id, organization_id, project_id, environment,
         provider, strategy_id, direction, owner_address, vault_address, token_mint,
         share_mint, label, denomination, amount_requested, unsigned_transaction,
         last_valid_block_height)
       VALUES ('build_discovered', ?, ?, 'sandbox', 'veda', 'strategy_a', 'withdrawal', ?,
         'vault_a', 'token_a', 'share_a', 'Strategy', 'share', '10', 'AQ==', 100)`,
      [ORG, scope.projectId, owner("D")]
    );
    async function create(
      requestKey: string,
      wallet: string,
      intent: CreateOperationInput["intent"],
      buildRef: OperationReference = { kind: "earn.transaction", id: `build_${requestKey}` }
    ) {
      const { record } = await repository().createOrReplay(
        input({
          requestKey,
          source: { ownerAddress: owner(wallet) },
          intent,
          prepared: { ...input().prepared, buildRef },
        })
      );
      return record.operation.id;
    }
    const deposit = (requestKey: string, wallet: string, strategyId: string) =>
      create(requestKey, wallet, {
        kind: "earn.deposit",
        strategyId,
        source: { ownerAddress: owner(wallet) },
        amount: { mint: "token", value: "1" },
      });
    const withdraw = (
      requestKey: string,
      wallet: string,
      positionId: string,
      buildRef?: OperationReference
    ) =>
      create(
        requestKey,
        wallet,
        { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
        buildRef
      );
    async function submitted(operationId: string, resourceRef: OperationReference) {
      const record = await repository().get(scope, operationId);
      if (record === null) throw new Error("Expected the operation");
      const claim = await repository().claimAction(scope, operationId, record.operation);
      await repository().transition(scope, claim, {
        status: "submitted",
        error: null,
        nextAction: { type: "wait", reason: "settlement" },
        resourceRef,
      });
      return claim.attempt.id;
    }
    const intoA = await deposit("deposit_a", "A", "strategy_a");
    const intoB = await deposit("deposit_b", "B", "strategy_b");
    const fromA = await withdraw("withdraw_a", "A", "position_a");
    const fromLegacy = await withdraw("withdraw_legacy", "L", "position_legacy");
    const fromB = await withdraw("withdraw_b", "B", "position_b");
    const fromBuild = await withdraw("withdraw_built", "D", "earn_discovered_built", {
      kind: "earn.strategy_transaction",
      id: "build_discovered",
    });
    const fromRequest = await withdraw("withdraw_queued", "D", "earn_discovered_queued");
    await submitted(fromRequest, { kind: "earn.withdrawal_request", id: "request_a" });
    await db.execute(
      `INSERT INTO earn_vault_withdrawal_requests (id, organization_id, project_id,
         environment, provider, position_id, owner_address, vault_address,
         token_mint, share_mint, request_address, status, shares, quoted_assets,
         share_decimals, asset_decimals, discount_bps, maturity_timestamp,
         deadline_timestamp, client_request_id, idempotency_fingerprint,
         creation_signature)
       VALUES ('request_a', ?, ?, 'sandbox', 'veda', 'position_claimed', ?, 'vault_a',
         'token_a', 'share_a', 'queue_a', 'creating', '10', '9', 6, 6, 25, 1700000060,
         1700000120, 'key_request_a', 'fingerprint_request_a', 'signature')`,
      [ORG, scope.projectId, owner("D")]
    );
    const fromMovement = await withdraw("withdraw_direct", "D", "earn_discovered_direct");
    const attemptId = await submitted(fromMovement, { kind: "earn.movement", id: "movement_a" });
    await db.execute(
      `INSERT INTO earn_movements (id, organization_id, project_id, environment, provider,
         execution_model, direction, position_id, status, confirmed_at, settled_at,
         denomination, amount_requested, amount_settled, owner_address, vault_address,
         destination_address, provider_reference, signature, idempotency_fingerprint,
         request_id)
       VALUES ('movement_a', ?, ?, 'sandbox', 'veda', 'vault_direct', 'withdrawal',
         'position_claimed', 'finalized', sdp_iso_now(), sdp_iso_now(), 'share', '10',
         '10', ?, 'vault_a', ?, 'queue_a', 'payout_signature_a', 'payout_fingerprint_a', ?)`,
      [ORG, scope.projectId, owner("D"), owner("D"), attemptId]
    );
    const listed = async (filters: OperationListFilters) => {
      const pages = await Promise.all(
        ["A", "B", "D", "L"].map((wallet) =>
          repository().list(scope, {
            ...filters,
            ownerAddress: owner(wallet),
            before: null,
            limit: 20,
          })
        )
      );
      return pages
        .flat()
        .map((row) => row.operation.id)
        .sort();
    };
    expect(await listed({ strategyId: "strategy_a" })).toEqual(
      [intoA, fromA, fromLegacy, fromBuild, fromRequest, fromMovement].sort()
    );
    expect(await listed({ strategyId: "strategy_b" })).toEqual([intoB, fromB].sort());
    expect(await listed({ strategyId: "strategy_a", kind: "earn.deposit" })).toEqual([intoA]);
    expect(await listed({ strategyId: "strategy_a", positionId: "position_a" })).toEqual([fromA]);
    expect(await listed({ strategyId: "strategy_unknown" })).toEqual([]);
  });

  it("cancelled owner-signed registration claims recovery without permitting a broadcast", async () => {
    const { record } = await repository().createOrReplay(input());
    await repository().requestCancellation(scope, record.operation.id);
    const claim = await runAsMoneyPrincipal({ kind: "member", userId: USER }, () =>
      new OperationsService(repository()).claimSubmission(scope, record.operation.id, {
        actionId: record.operation.actionId,
        version: 1,
        signedTransaction: signed.signedTransaction,
      })
    );
    expect(claim.recoveryRequired).toBe(true);
    await repository().recordSignedAttempt(scope, claim, signed);
    await expect(repository().markDispatchStarted(scope, claim)).rejects.toThrow(
      "cancellation was requested"
    );
    await repository().release(scope, claim);
    expect((await repository().claimRecovery(scope, record.operation.id))?.attempt.id).toBe(
      claim.attempt.id
    );
  });
});
