import * as custodyClient from "@sdp/custody/client";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { type PrivyIntentStatus, privyProgramCallSchema } from "@sdp/types/custody-proposals";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  AccountRole,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signature,
  type TransactionMessage,
  type TransactionMessageWithBlockhashLifetime,
  type TransactionMessageWithFeePayer,
} from "@solana/kit";
import { getAdvanceNonceAccountInstruction } from "@solana-program/system";
import { Hono } from "hono";
import { afterEach, aroundEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { CustodyAsyncTransactionsRepository } from "@/db/repositories/custody-async-transactions.repository";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { createOperationsRepository } from "@/db/repositories/operations.repository";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import { approvalDeadlines } from "@/routes/operations/approval-deadlines";
import * as auditServices from "@/services/audit.service";
import {
  assertSynchronousCustodyWallet,
  custodyWalletExecutionProfile,
} from "@/services/custody/execution-mode";
import * as admittedSigner from "@/services/custody/signing/admitted-signer";
import { custodyApprovalInstructions } from "@/services/custody/signing/approval-instructions";
import { advanceAsyncOperation } from "@/services/custody/signing/async-operation-execution";
import {
  advanceAsyncCustodyTransaction,
  asyncTransactionFingerprint,
} from "@/services/custody/signing/async-transaction-execution";
import {
  isAsyncCustodySignature,
  verifiedAsyncTransactionReceipt,
} from "@/services/custody/signing/async-transaction-receipt";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import {
  finishAsyncEarnExecution,
  holdQueuedWithdrawalPdaLease,
  reserveAsyncEarnDeposit,
} from "@/services/earn/async-custody";
import { resolveEarnCustodyExecution } from "@/services/earn/custody-resolution";
import { createSponsorshipFeePayment } from "@/services/sponsorship.service";
import { inSandboxScope, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import {
  seedTestFireblocksConnection,
  seedTestPrivyConnection,
} from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { fromProvider, safeProxyRequest } from "@/test/helpers/safe-proxy";
import { seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";

const ORGANIZATION_ID = "org_fireblocks_async";
const PROJECT_ID = "prj_fireblocks_async";
const BYOK_WALLET = "cwlt_fireblocks_byok";
const MANAGED_WALLET = "cwlt_fireblocks_managed";
const WALLET = await generateKeyPairSigner();
const CHAIN_SIGNATURE = getBase58Decoder().decode(new Uint8Array(64).fill(7));
const scope = { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID };
let providerFetch: ReturnType<typeof stubProviderFetch>;
let providerId: string;
let rpcFetch: typeof fetch;
let chainSignature = CHAIN_SIGNATURE;
const rpc = installClusterRpcStub();

const principal = { kind: "member", userId: "usr_async" } as const;
aroundEach((run) => inSandboxScope(() => runAsMoneyPrincipal(principal, run)));
beforeEach(async () => {
  await seedTestDatabase(env);
  const db = getDb(env);
  await db.execute(
    `INSERT INTO organizations (id, name, slug, tier, status, settings)
    VALUES (?, 'Async custody', 'async-custody', 'enterprise', 'active', ?)`,
    [
      ORGANIZATION_ID,
      JSON.stringify({ providerOverrides: { custody: { fireblocks: true, privy: true } } }),
    ]
  );
  await db.execute(`INSERT INTO users (id, email, email_verified, status)
    VALUES ('usr_async', 'async@example.com', 1, 'active')`);
  await db.execute(
    "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES ('om_async', ?, 'usr_async', 'admin', 'active')",
    [ORGANIZATION_ID]
  );
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: "usr_async",
    members: ["usr_async"],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
  await seedTestFireblocksConnection(env, {
    ...scope,
    connectionId: "cconn_async",
    credentialId: "pcred_async",
    createdBy: "usr_async",
    wallet: {
      id: BYOK_WALLET,
      vaultAccountId: "42",
      publicKey: WALLET.address,
      purpose: "transfer",
    },
  });
  await seedManagedCustodyWallet(getDb(env), {
    ...scope,
    provider: "fireblocks",
    id: MANAGED_WALLET,
    walletId: "fb_42",
    publicKey: WALLET.address,
    purpose: "transfer",
  });
  providerId = "uncreated";
  chainSignature = CHAIN_SIGNATURE;
  rpcFetch = globalThis.fetch;
  providerFetch = stubProviderFetch();
  providerFetch.mockImplementation(async (...args) => {
    const request = new Request(...args);
    const parsed = safeProxyRequest(request);
    if (parsed === null) return rpcFetch(...args);
    if (parsed.path.includes("addresses_paginated"))
      return fromProvider({ addresses: [{ address: WALLET.address }] });
    if (request.method === "POST" && parsed.path === "/v1/transactions") {
      const body = await request.json();
      providerId = body.externalTxId;
      return fromProvider({ id: "provider-1", status: "PENDING_AUTHORIZATION" });
    }
    if (parsed.path.endsWith("/cancel")) return fromProvider({ success: true });
    return providerId === "uncreated"
      ? fromProvider({}, { status: 404 })
      : answer("PENDING_AUTHORIZATION");
  });
});
afterEach(() => vi.restoreAllMocks());

function transaction(memo = "approved economic input") {
  return compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(WALLET.address, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 1n },
          message
        ),
      (message) =>
        appendTransactionMessageInstruction(
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [{ address: WALLET.address, role: AccountRole.READONLY_SIGNER }],
            data: new TextEncoder().encode(memo),
          },
          message
        )
    )
  );
}
function answer(status: string) {
  const response = {
    id: "provider-1",
    status,
    externalTxId: providerId,
    operation: "PROGRAM_CALL",
    assetId: "SOL_TEST",
    source: { type: "VAULT_ACCOUNT", id: "42" },
  };
  return status === "COMPLETED"
    ? fromProvider({ ...response, txHash: chainSignature })
    : fromProvider(response);
}
async function seedWithdrawalLease(buildId: string) {
  const db = getDb(env);
  await db.execute(
    `INSERT INTO earn_vault_withdrawal_request_pda_leases
      (environment, request_address, lease_token, expires_at, last_valid_block_height)
      VALUES ('sandbox', ?, ?, '2026-01-01T00:00:00.000Z', 1)`,
    [WALLET.address, buildId]
  );
  await db.execute(
    `INSERT INTO earn_vault_withdrawal_request_reservations
       (id, organization_id, project_id, environment, provider, vault_address, owner_address,
        request_address, client_request_id, idempotency_fingerprint, expires_at)
       VALUES (?, ?, ?, 'sandbox', 'veda', ?, ?, ?, 'lease-key', 'lease-fingerprint', '2026-01-01T00:00:00.000Z')`,
    [buildId, ORGANIZATION_ID, PROJECT_ID, WALLET.address, WALLET.address, WALLET.address]
  );
}

async function setup(
  walletId: string,
  movement: "earn.withdraw" | "earn.queued_withdraw_request" = "earn.withdraw"
) {
  const handle = await new CustodyRuntimeTargets(getDb(env), env).asyncTransactionHandle<"earn">(
    { ...scope, custodyWalletId: walletId },
    movement
  );
  assert.isNotNull(handle);
  return {
    repository: new CustodyAsyncTransactionsRepository(getDb(env), scope),
    handle,
    externalId: "durable-attempt",
    custodyWalletId: walletId,
    transaction: transaction(),
    approvalDeadline: new Date(Date.now() + 60_000),
    authorizeWithin: async () => {},
    allowCreate: true,
    cancelRequested: false,
    resolvedLookupAccounts: {},
    reserve: null,
  };
}

async function prepareExecution(input: Awaited<ReturnType<typeof setup>>) {
  return input.repository.prepare({
    externalId: input.externalId,
    custodyWalletId: input.custodyWalletId,
    movement: input.handle.movement,
    binding: await input.handle.prepare(),
    unsignedTransaction: getBase64EncodedWireTransaction(input.transaction),
    fingerprint: asyncTransactionFingerprint(input.transaction),
    principal,
    approvalDeadline: input.approvalDeadline,
    resolvedLookupAccounts: {},
    reserve: null,
  });
}

describe("Fireblocks executes asynchronously", () => {
  it.each([true, false])(
    "claims cancellation once and respects its retry interval (accepted=%s)",
    async (accepted) => {
      const input = await setup(BYOK_WALLET);
      await advanceAsyncCustodyTransaction(input);
      const previous = providerFetch.getMockImplementation();
      assert.isDefined(previous);
      providerFetch.mockImplementation(async (...args) => {
        if (new Request(...args).url.endsWith("/cancel"))
          return fromProvider({ success: accepted });
        return previous(...args);
      });
      const stopping = { ...input, allowCreate: false, cancelRequested: true };
      await advanceAsyncCustodyTransaction(stopping);
      await Promise.all([
        advanceAsyncCustodyTransaction(stopping),
        advanceAsyncCustodyTransaction(stopping),
      ]);
      const cancelCalls = () =>
        providerFetch.mock.calls.filter((call) => new Request(...call).url.endsWith("/cancel"));
      expect(cancelCalls()).toHaveLength(1);
      expect(await input.repository.get(input.externalId)).toMatchObject({
        cancel_state: accepted ? "acknowledged" : "declined",
        cancel_attempt: 1,
      });
      await getDb(env).execute(
        "UPDATE custody_async_transactions SET cancel_requested_at = now() - interval '6 minutes' WHERE external_id = ?",
        [input.externalId]
      );
      await advanceAsyncCustodyTransaction(stopping);
      expect(cancelCalls()).toHaveLength(accepted ? 1 : 2);
    }
  );

  it.each([
    { projectId: PROJECT_ID, executed: false },
    { projectId: null, executed: false },
    { projectId: PROJECT_ID, executed: true },
  ])(
    "withholds repeat principal on a position with project $projectId (executed=$executed)",
    async ({ projectId, executed }) => {
      const db = getDb(env);
      const positionId = "repeat-deposit-position";
      const buildId = "repeat-deposit-build";
      const input = await setup(BYOK_WALLET);
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, custody_wallet_id, vault_address, token_mint, share_mint, label, activated_at, cost_basis_known)
       VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, ?, ?, 'Repeat deposit', sdp_iso_now(), FALSE)`,
        [
          positionId,
          ORGANIZATION_ID,
          projectId,
          BYOK_WALLET,
          WALLET.address,
          WALLET.address,
          WALLET.address,
        ]
      );
      const build = await createPostgresEarnWalletTransactionsRepository(db).create({
        id: buildId,
        ...scope,
        environment: "sandbox",
        provider: "veda",
        custodyWalletId: BYOK_WALLET,
        feeMode: "wallet",
        direction: "deposit",
        ownerAddress: WALLET.address,
        vaultAddress: WALLET.address,
        tokenMint: WALLET.address,
        shareMint: WALLET.address,
        label: "Repeat deposit",
        denomination: WALLET.address,
        amountRequested: "10",
        createsShareAccount: false,
        unsignedTransaction: getBase64EncodedWireTransaction(input.transaction),
        lastValidBlockHeight: "1",
      });
      expect(build.position_id).toBeNull();
      const operations = createOperationsRepository(db);
      const operationScope = { ...scope, environment: "sandbox" as const };
      const { record } = await operations.createOrReplay({
        ...operationScope,
        source: { walletId: BYOK_WALLET },
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy",
          source: { walletId: BYOK_WALLET },
          amount: { mint: WALLET.address, value: "10" },
        },
        principal: { kind: "member", userId: "usr_async" },
        requestKey: "repeat-deposit",
        fingerprint: "repeat",
        prepared: {
          nextAction: { type: "submit" },
          terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
          buildRef: { kind: "earn.strategy_transaction", id: buildId },
        },
      });
      const claim = await operations.claimAction(
        operationScope,
        record.operation.id,
        record.operation
      );
      await operations.requestExecution(operationScope, claim);
      const row = await input.repository.prepare({
        externalId: claim.attempt.id,
        custodyWalletId: BYOK_WALLET,
        movement: "earn.deposit",
        binding: await input.handle.prepare(),
        unsignedTransaction: build.unsigned_transaction,
        fingerprint: asyncTransactionFingerprint(input.transaction),
        principal,
        approvalDeadline: input.approvalDeadline,
        resolvedLookupAccounts: {},
        reserve: async (tx, executionId) => {
          await operations.markAsyncDispatchStarted(operationScope, claim, tx);
          await tx.execute(
            `INSERT INTO earn_async_deposit_reservations
           (execution_id,organization_id,project_id,environment,provider,vault_address,amount,status)
           VALUES (?,?,?,'sandbox','veda',?,10,'active')`,
            [executionId, ORGANIZATION_ID, PROJECT_ID, WALLET.address]
          );
        },
      });
      const exposure = () =>
        db.queryOne("SELECT earn_vault_deposit_exposure('sandbox','veda',?)::text AS amount", [
          WALLET.address,
        ]);
      const totals = () =>
        createPostgresEarnMovementsRepository(db).aggregatePositionLedgers({
          organizationId: ORGANIZATION_ID,
          environment: "sandbox",
          positionIds: [positionId],
          changedSince: "2000-01-01T00:00:00.000Z",
        });
      expect((await totals()).get(positionId)?.unsettledMovementCount).toBe(1);
      const claimed = await input.repository.claim(row);
      assert.isNotNull(claimed);
      expect((await totals()).get(positionId)?.unsettledMovementCount).toBe(1);
      const dispatching = await input.repository.beginCreate(claimed, input.authorizeWithin);
      assert.isNotNull(dispatching);
      expect((await totals()).get(positionId)?.unsettledMovementCount).toBe(1);
      const signed = executed
        ? await partiallySignTransaction([WALLET.keyPair], input.transaction)
        : await signedExecution({ memo: "another action" });
      const wire = getBase64EncodedWireTransaction(signed);
      const landed = getSignatureFromTransaction(signed);
      await input.repository.observe(dispatching, {
        phase: "completed",
        providerId: "provider-1",
        providerStatus: "COMPLETED",
        providerSubStatus: null,
        signature: landed,
      });
      const completed = await input.repository.get(claim.attempt.id);
      assert.isNotNull(completed);
      expect((await totals()).get(positionId)?.unsettledMovementCount).toBe(1);
      answerFinalizedReceipt(wire, []);
      await expect(verifiedAsyncTransactionReceipt(env, completed)).rejects.toMatchObject({
        code: "CUSTODY_EXECUTION_REFUSED",
      });
      expect((await totals()).get(positionId)?.unsettledMovementCount).toBe(1);
      expect(await exposure()).toEqual({ amount: "10" });
      await operations.release(operationScope, claim);
      const retire = runWithSystemDatabaseIdentity("script:resolve-earn-custody", () =>
        resolveEarnCustodyExecution(env, {
          ...operationScope,
          operationId: record.operation.id,
          attemptId: claim.attempt.id,
          executionId: row.id,
          attestation: "confirmed_no_earn_effect",
          signature: landed,
          feeLamports: "5000",
          operator: "operator-1",
          ticket: "INC-42",
          reason: "No vault deposit in finalized instructions or balance changes",
          evidence: "https://example.com/42",
        })
      );
      if (executed) {
        await expect(retire).rejects.toThrow("Cannot retire");
        expect(await exposure()).toEqual({ amount: "10" });
        expect((await totals()).get(positionId)?.unsettledMovementCount).toBe(1);
        return;
      }
      await retire;
      expect((await totals()).get(positionId)?.unsettledMovementCount ?? 0).toBe(0);
      expect(await exposure()).toEqual({ amount: "0" });
    }
  );

  it("protects recovery credentials from a rollback-style Connection retirement", async () => {
    const input = await setup(BYOK_WALLET);
    const row = await advanceAsyncCustodyTransaction(input);
    await expect(
      getDb(env).execute(
        "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = 'cconn_async'"
      )
    ).rejects.toThrow("Open async custody execution still needs this Connection");
    await input.repository.observe(row, {
      phase: "cancelled",
      providerId: "provider-1",
      providerStatus: "CANCELLED",
      providerSubStatus: null,
    });
    expect(
      await getDb(env).execute(
        "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = 'cconn_async'"
      )
    ).toBe(1);
  });

  it.each([
    "cancellation",
    "lease expiry",
    "cancel during preflight",
    "cancel during POST",
    "failed preflight",
  ] as const)(
    "orders %s at the committed dispatch fence without locking over HTTP",
    async (stop) => {
      const db = getDb(env);
      const operations = createOperationsRepository(db);
      const operationScope = { ...scope, environment: "sandbox" as const };
      const { record } = await operations.createOrReplay({
        ...operationScope,
        source: { walletId: BYOK_WALLET },
        intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
        principal: { kind: "member", userId: "usr_async" },
        requestKey: "cancel-before-dispatch",
        fingerprint: "action",
        prepared: {
          nextAction: { type: "submit" },
          terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
          buildRef: { kind: "earn.strategy_transaction", id: "build" },
        },
      });
      const claim = await operations.claimAction(
        operationScope,
        record.operation.id,
        record.operation
      );
      await operations.requestExecution(operationScope, claim);
      const input = await setup(BYOK_WALLET);
      const binding = await input.handle.prepare();
      const unsignedTransaction = getBase64EncodedWireTransaction(input.transaction);
      await input.repository.prepare({
        externalId: claim.attempt.id,
        custodyWalletId: BYOK_WALLET,
        movement: "earn.withdraw",
        binding,
        unsignedTransaction,
        fingerprint: asyncTransactionFingerprint(input.transaction),
        principal,
        resolvedLookupAccounts: {},
        approvalDeadline: input.approvalDeadline,
        reserve: async (tx) => {
          await operations.markAsyncDispatchStarted(operationScope, claim, tx);
        },
      });
      if (stop === "cancellation")
        await operations.cancelPreparation(operationScope, record.operation.id);
      expect(claim.operation.cancelRequestedAt).toBeNull();
      const previous = providerFetch.getMockImplementation();
      assert.isDefined(previous);
      providerFetch.mockImplementation(async (...args) => {
        const request = new Request(...args);
        const path = safeProxyRequest(request)?.path;
        if (stop === "failed preflight" && path?.includes("addresses_paginated"))
          return fromProvider({}, { status: 503 });
        if (stop === "cancel during preflight" && path?.includes("addresses_paginated"))
          await operations.cancelPreparation(operationScope, record.operation.id);
        if (
          stop === "cancel during POST" &&
          path === "/v1/transactions" &&
          request.method === "POST"
        ) {
          await expect(
            operations.cancelPreparation(operationScope, record.operation.id)
          ).rejects.toMatchObject({ details: { reason: "operation_already_submitted" } });
        }
        return previous(...args);
      });
      const advancing = advanceAsyncOperation({
        env,
        scope: operationScope,
        claim,
        handle: input.handle,
        unsignedTransaction,
        approvalDeadline: () => input.approvalDeadline,
        recordedRefusal: null,
        admit: async () => {
          if (stop === "lease expiry")
            await db.execute(
              "UPDATE operations SET claim_until = now() - interval '1 second' WHERE id = ?",
              [record.operation.id]
            );
          return { allowed: true };
        },
        reserve: async () => {
          throw new Error("Already reserved");
        },
        settle: async () => {
          throw new Error("No execution expected");
        },
        finish: (tx, row) => finishAsyncEarnExecution(tx, operationScope, claim, row),
        refuse: () => null,
      });
      if (stop === "lease expiry")
        await expect(advancing).rejects.toMatchObject({
          code: "CONFLICT",
          details: { reason: "stale_operation_claim" },
        });
      else if (stop === "cancel during POST") {
        await expect(advancing).resolves.toMatchObject({
          status: "awaiting_signature",
          cancelRequestedAt: null,
          canCancel: true,
          nextAction: { type: "sign_in_provider" },
        });
        await expect(
          operations.cancelPreparation(operationScope, record.operation.id)
        ).resolves.toMatchObject({
          cancelRequestedAt: expect.any(String),
          nextAction: { type: "wait" },
        });
        expect(await input.repository.get(claim.attempt.id)).toMatchObject({ status: "pending" });
        return;
      } else if (stop === "failed preflight")
        await expect(advancing).resolves.toMatchObject({
          status: "failed",
          error: { code: "CUSTODY_NOT_SENT" },
        });
      else
        await expect(advancing).resolves.toMatchObject({
          status: "cancelled",
          error: null,
          nextAction: null,
        });
      expect(await input.repository.get(claim.attempt.id)).toMatchObject({
        status: "failed",
        error: "not_sent",
      });
      expect(providerFetch.mock.calls.some((call) => new Request(...call).method === "POST")).toBe(
        false
      );
    }
  );

  it("negotiates deadlines and cancels an accepted operation without releasing its lease early", async () => {
    const db = getDb(env);
    const operations = createOperationsRepository(db);
    const operationScope = { ...scope, environment: "sandbox" as const };
    const buildId = "async-lease-build";
    const { record } = await operations.createOrReplay({
      ...operationScope,
      source: { walletId: BYOK_WALLET },
      intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
      principal: { kind: "member", userId: "usr_async" },
      requestKey: "async-cancel",
      fingerprint: "action",
      prepared: {
        nextAction: { type: "submit" },
        terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
        buildRef: { kind: "earn.queued_transaction", id: buildId },
      },
    });
    const claim = await operations.claimAction(
      operationScope,
      record.operation.id,
      record.operation
    );
    await operations.requestExecution(operationScope, claim);
    await seedWithdrawalLease(buildId);
    const input = {
      ...(await setup(BYOK_WALLET)),
      externalId: claim.attempt.id,
      reserve: async (tx: import("@/db/client").DatabaseExecutor) => {
        await operations.markAsyncDispatchStarted(operationScope, claim, tx);
        await holdQueuedWithdrawalPdaLease(buildId)(tx);
      },
    };
    const pending = await advanceAsyncCustodyTransaction(input);
    for (const [status, canCancel] of [
      ["prepared", true],
      ["claimed", true],
      ["dispatching", false],
      ["executing", false],
      ["pending", true],
    ] as const) {
      await db.execute("UPDATE custody_async_transactions SET status = ? WHERE id = ?", [
        status,
        pending.id,
      ]);
      expect((await operations.get(operationScope, claim.operation.id))?.operation.canCancel).toBe(
        canCancel
      );
    }
    await operations.transition(operationScope, claim, {
      status: "awaiting_signature",
      resourceRef: null,
      error: null,
      nextAction: {
        type: "sign_in_provider",
        provider: "fireblocks",
        providerTransactionId: "provider-1",
        instructions: custodyApprovalInstructions(pending.approval_deadline),
        handoffUrl: null,
      },
    });
    const app = new Hono<{ Bindings: Env }>();
    app.get("/", async (c) => {
      const stored = await operations.get(operationScope, claim.operation.id);
      assert.isNotNull(stored);
      const [operation] = await approvalDeadlines(c, operationScope, [stored.operation]);
      return c.json({ operation });
    });
    const legacy = await (await app.request("/", {}, env)).json();
    expect(legacy.operation.nextAction).not.toHaveProperty("expiresAt");
    expect(legacy.operation.nextAction.instructions).toContain(
      pending.approval_deadline.toISOString()
    );
    const modern = await (
      await app.request("/", { headers: { "sdp-operation-features": "custody-deadline" } }, env)
    ).json();
    expect(modern.operation.nextAction.expiresAt).toBe(pending.approval_deadline.toISOString());
    expect(modern.operation.nextAction.instructions).toBe(
      "Approve this transaction with your custody provider"
    );
    expect(modern.operation.canCancel).toBe(true);
    const combined = await app.request(
      "/",
      { headers: { "sdp-operation-features": "other, custody-deadline" } },
      env
    );
    expect(await combined.json()).toEqual(modern);
    const cancellation = await operations.cancelPreparation(operationScope, claim.operation.id);
    expect(cancellation).toMatchObject({
      status: "awaiting_signature",
      canCancel: false,
      nextAction: { type: "wait" },
    });
    expect(cancellation.cancelRequestedAt).not.toBeNull();
    expect(await operations.cancelPreparation(operationScope, claim.operation.id)).toEqual(
      cancellation
    );
    // Simulate the prior revision's cleanup and release takeover after the build expires.
    expect(
      await db.execute("DELETE FROM earn_vault_withdrawal_request_reservations WHERE id = ?", [
        buildId,
      ])
    ).toBe(0);
    expect(
      await db.execute(
        "DELETE FROM earn_vault_withdrawal_request_pda_leases WHERE lease_token = ?",
        [buildId]
      )
    ).toBe(0);
    expect(
      await db.execute(
        "UPDATE earn_vault_withdrawal_request_pda_leases SET lease_token = 'replacement', occupied = TRUE WHERE lease_token = ? AND NOT occupied AND last_valid_block_height IS NULL",
        [buildId]
      )
    ).toBe(0);
    const stopping = { ...input, allowCreate: false, cancelRequested: true };
    expect(await advanceAsyncCustodyTransaction(stopping)).toMatchObject({ status: "pending" });
    expect(
      await db.queryOne(
        `SELECT lease_token FROM earn_vault_withdrawal_request_pda_leases WHERE request_address = ? AND expires_at > ?`,
        [WALLET.address, pending.approval_deadline.toISOString()]
      )
    ).not.toBeNull();
    await expect(
      operations.transition(operationScope, claim, {
        status: "failed",
        resourceRef: null,
        nextAction: null,
        error: null,
      })
    ).rejects.toThrow("Async custody execution still requires observation");
    providerFetch.mockImplementation(async (...args) =>
      safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer("CANCELLED")
    );
    const cancelled = await advanceAsyncCustodyTransaction(stopping);
    // Restart between the provider rejection and the custody transition. A
    // rollback worker would terminate without running the lease cleanup hook.
    for (const resourceRef of [null, { kind: "custody.async_transaction", id: "wrong" }]) {
      await expect(
        operations.transition(operationScope, claim, {
          status: "failed",
          resourceRef,
          nextAction: null,
          error: null,
        })
      ).rejects.toThrow("Async custody execution still requires observation");
    }
    await operations.transition(
      operationScope,
      claim,
      {
        status: "cancelled",
        resourceRef: { kind: "custody.async_transaction", id: cancelled.id },
        nextAction: null,
        error: null,
      },
      (tx) => finishAsyncEarnExecution(tx, operationScope, claim, cancelled)
    );
    expect(
      await db.queryOne(
        `SELECT lease_token FROM earn_vault_withdrawal_request_pda_leases WHERE request_address = ?`,
        [WALLET.address]
      )
    ).toBeNull();
  });

  it.each([BYOK_WALLET, MANAGED_WALLET])(
    "bans sync signing for %s before any provider call",
    async (custodyWalletId) => {
      await expect(
        new CustodyRuntimeTargets(getDb(env), env).signer<"earn">(
          { ...scope, custodyWalletId },
          "earn.withdraw"
        )
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "async_custody_required" },
      });
      expect(providerFetch).not.toHaveBeenCalled();
    }
  );

  it.each([BYOK_WALLET, MANAGED_WALLET])(
    "creates one durable-nonce execution for %s and recovers without signed bytes",
    async (walletId) => {
      const first = await setup(walletId);
      const pending = await advanceAsyncCustodyTransaction(first);
      expect(pending.status).toBe("pending");
      const create = providerFetch.mock.calls
        .map((call) => new Request(...call))
        .find((request) => request.method === "POST");
      assert.isDefined(create);
      expect(await create.json()).toMatchObject({
        operation: "PROGRAM_CALL",
        externalTxId: pending.id,
        extraParameters: {
          programCallData: getBase64EncodedWireTransaction(first.transaction),
          signOnly: false,
          useDurableNonce: true,
        },
      });
      providerFetch.mockImplementation(async (...args) =>
        safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer("COMPLETED")
      );
      const recovered = await advanceAsyncCustodyTransaction(await setup(walletId));
      expect(recovered).toMatchObject({
        id: pending.id,
        status: "completed",
        signature: signature(CHAIN_SIGNATURE),
        verified_transaction: null,
        verification_status: "unverified",
      });
      expect(providerFetch.mock.calls.map((call) => new Request(...call).method)).toEqual([
        "GET",
        "POST",
        "GET",
      ]);
    }
  );

  it.each(["cancel", "expiry", "abandoned preflight"] as const)(
    "ends a claim that crashed before entering create on %s, without guessing about a sent request",
    async (stop) => {
      const input = await setup(BYOK_WALLET);
      const prepared = await prepareExecution(input);
      const claimed = await input.repository.claim(prepared);
      assert.isNotNull(claimed);
      expect(claimed.status).toBe("claimed");
      expect(await input.repository.claim(prepared)).toBeNull();
      expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({ status: "claimed" });
      expect(providerFetch).not.toHaveBeenCalled();
      if (stop === "expiry")
        vi.spyOn(Date, "now").mockReturnValue(input.approvalDeadline.getTime());
      if (stop === "abandoned preflight")
        await getDb(env).execute(
          "UPDATE custody_async_transactions SET updated_at = now() - interval '2 minutes' WHERE id = ?",
          [claimed.id]
        );
      expect(
        await advanceAsyncCustodyTransaction({
          ...input,
          cancelRequested: stop === "cancel",
        })
      ).toMatchObject({
        status: "failed",
        error: stop === "expiry" ? "approval_expired" : "not_sent",
      });
      // A suspended original dispatcher loses its CAS and cannot enter create after recovery ends it.
      expect(await input.repository.beginCreate(claimed, input.authorizeWithin)).toBeNull();
      expect(providerFetch).not.toHaveBeenCalled();
    }
  );

  it("fences a stale refusal once dispatch wins and retains the connection during both stages", async () => {
    const input = await setup(BYOK_WALLET);
    const claimed = await input.repository.claim(await prepareExecution(input));
    assert.isNotNull(claimed);
    const retire = () =>
      getDb(env).execute(
        "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = 'cconn_async'"
      );
    await expect(retire()).rejects.toThrow(
      "Open async custody execution still needs this Connection"
    );
    const dispatching = await input.repository.beginCreate(claimed, input.authorizeWithin);
    assert.isNotNull(dispatching);
    expect(dispatching.status).toBe("dispatching");
    expect(await input.repository.beginCreate(claimed, input.authorizeWithin)).toBeNull();
    await input.repository.refused(claimed, "not_sent");
    await expect(retire()).rejects.toThrow(
      "Open async custody execution still needs this Connection"
    );

    // A crash between the durable transition and the POST leaves no proof of nonexecution.
    expect(await advanceAsyncCustodyTransaction({ ...input, cancelRequested: true })).toMatchObject(
      {
        status: "dispatching",
        error: null,
      }
    );
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
  });

  it("retains a missing dispatch after expiry and recovers a late completion without a new create", async () => {
    const input = await setup(BYOK_WALLET);
    const prepared = await prepareExecution(input);
    const claimed = await input.repository.claim(prepared);
    assert.isNotNull(claimed);
    assert.isNotNull(await input.repository.beginCreate(claimed, input.authorizeWithin));
    vi.spyOn(Date, "now").mockReturnValue(input.approvalDeadline.getTime() + 86_400_000);
    expect(await advanceAsyncCustodyTransaction({ ...input, cancelRequested: true })).toMatchObject(
      {
        status: "dispatching",
        error: null,
      }
    );
    providerId = prepared.id;
    providerFetch.mockImplementationOnce(async () => answer("COMPLETED"));
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      id: prepared.id,
      status: "completed",
      signature: chainSignature,
    });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual([
      "GET",
      "GET",
    ]);
  });

  it("accepts explicit proof that the deadline passed after the fence but before the POST", async () => {
    const input = await setup(BYOK_WALLET);
    const begin = input.repository.beginCreate.bind(input.repository);
    vi.spyOn(input.repository, "beginCreate").mockImplementationOnce(
      async (row, authorizeWithin) => {
        const dispatching = await begin(row, authorizeWithin);
        vi.spyOn(Date, "now").mockReturnValue(input.approvalDeadline.getTime());
        return dispatching;
      }
    );
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      status: "failed",
      error: "approval_expired",
    });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
  });

  it("stops a suspended preflight before POST even if recovery has not run", async () => {
    const input = await setup(BYOK_WALLET);
    input.approvalDeadline = new Date(Date.now() + 3_600_000);
    providerFetch.mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
      return fromProvider({ addresses: [{ address: WALLET.address }] });
    });
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      status: "failed",
      error: "not_sent",
    });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
  });

  it("keeps a preflight unsent and fences a suspended caller after cancellation wins", async () => {
    const input = await setup(BYOK_WALLET);
    providerFetch.mockImplementationOnce(async () => {
      const waiting = await input.repository.get(input.externalId);
      expect(waiting).toMatchObject({ status: "claimed" });
      // Recover as if the original worker stopped during this read. Its old claim must
      // still fail the dispatch CAS if that caller later resumes.
      expect(
        await advanceAsyncCustodyTransaction({ ...input, cancelRequested: true })
      ).toMatchObject({ status: "failed", error: "not_sent" });
      return fromProvider({ addresses: [{ address: WALLET.address }] });
    });
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      status: "failed",
      error: "not_sent",
    });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
  });

  it("keeps an unknown create recoverable under its original identity and never repeats the POST", async () => {
    const input = await setup(BYOK_WALLET);
    providerFetch
      .mockImplementationOnce(async () =>
        fromProvider({ addresses: [{ address: WALLET.address }] })
      )
      .mockImplementationOnce(async (...args) => {
        providerId = (await new Request(...args).json()).externalTxId;
        throw new Error("Response lost after provider acceptance");
      });
    await expect(advanceAsyncCustodyTransaction(input)).rejects.toThrow();
    expect(await input.repository.get(input.externalId)).toMatchObject({
      status: "dispatching",
    });
    expect((await advanceAsyncCustodyTransaction(await setup(BYOK_WALLET))).status).toBe("pending");
    expect(
      providerFetch.mock.calls.filter((call) => new Request(...call).method === "POST")
    ).toHaveLength(1);
  });

  it("refuses changed economic input under the same execution identity", async () => {
    const input = await setup(BYOK_WALLET);
    await advanceAsyncCustodyTransaction(input);
    const calls = providerFetch.mock.calls.length;
    await expect(
      advanceAsyncCustodyTransaction({
        ...input,
        transaction: transaction("different instructions"),
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(providerFetch).toHaveBeenCalledTimes(calls);
    expect(
      await new CustodyAsyncTransactionsRepository(getDb(env), {
        ...scope,
        organizationId: "another_org",
      }).get(input.externalId)
    ).toBeNull();
  });

  it("binds an unsubmitted execution to the original recorded principal", async () => {
    const input = await setup(BYOK_WALLET);
    await input.repository.prepare({
      externalId: input.externalId,
      custodyWalletId: input.handle.scope.custodyWalletId,
      movement: input.handle.movement,
      binding: await input.handle.prepare(),
      unsignedTransaction: getBase64EncodedWireTransaction(input.transaction),
      fingerprint: asyncTransactionFingerprint(input.transaction),
      approvalDeadline: input.approvalDeadline,
      principal: { kind: "member", userId: "a-different-principal" },
      resolvedLookupAccounts: {},
      reserve: null,
    });
    await expect(advanceAsyncCustodyTransaction(input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("does not treat cancel acknowledgement as final cancellation", async () => {
    const input = await setup(BYOK_WALLET);
    await advanceAsyncCustodyTransaction(input);
    const stopping = { ...input, allowCreate: false, cancelRequested: true };
    expect((await advanceAsyncCustodyTransaction(stopping)).status).toBe("pending");
    providerFetch.mockImplementation(async (...args) =>
      safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer("CANCELLED")
    );
    expect((await advanceAsyncCustodyTransaction(stopping)).status).toBe("cancelled");
    expect(
      providerFetch.mock.calls.filter((call) => new Request(...call).method === "POST")
    ).toHaveLength(2);
  });

  it("keeps the original deadline across restarts and cancellation acknowledgement", async () => {
    const input = await setup(BYOK_WALLET);
    const pending = await advanceAsyncCustodyTransaction(input);
    const later = new Date(input.approvalDeadline.getTime() + 86_400_000);
    vi.spyOn(Date, "now").mockReturnValue(input.approvalDeadline.getTime());
    const recovered = await advanceAsyncCustodyTransaction({ ...input, approvalDeadline: later });
    expect(recovered).toMatchObject({
      id: pending.id,
      status: "pending",
      approval_deadline: input.approvalDeadline,
    });
    expect(
      providerFetch.mock.calls.map((args) => safeProxyRequest(new Request(...args))?.path)
    ).toContain("/v1/transactions/provider-1/cancel");
    providerFetch.mockImplementation(async (...args) =>
      safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer("COMPLETED")
    );
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      id: pending.id,
      status: "completed",
      signature: chainSignature,
    });
    expect(
      providerFetch.mock.calls.filter((args) => new Request(...args).method === "POST")
    ).toHaveLength(2);
  });

  it("stops a create when the deadline passes during the vault address read", async () => {
    const input = await setup(BYOK_WALLET);
    providerFetch.mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(input.approvalDeadline.getTime());
      return fromProvider({ addresses: [{ address: WALLET.address }] });
    });
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      status: "failed",
      error: "approval_expired",
    });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
  });

  it("keeps an expired create with an unknown outcome open when the provider cannot find it", async () => {
    const input = await setup(BYOK_WALLET);
    providerFetch
      .mockImplementationOnce(async () =>
        fromProvider({ addresses: [{ address: WALLET.address }] })
      )
      .mockRejectedValueOnce(new Error("Lost response"));
    await expect(advanceAsyncCustodyTransaction(input)).rejects.toThrow();
    vi.spyOn(Date, "now").mockReturnValue(input.approvalDeadline.getTime());
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      status: "dispatching",
      error: null,
    });
    expect(
      providerFetch.mock.calls.filter((args) => new Request(...args).method === "POST")
    ).toHaveLength(1);
  });

  it("records adapter setup failure as unsent before any provider call", async () => {
    const input = await setup(BYOK_WALLET);
    vi.spyOn(admittedSigner, "asyncTransactionsFor").mockRejectedValue(
      new Error("Sender setup failed")
    );
    expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
      status: "failed",
      error: "not_sent",
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("rolls back the execution reservation if domain admission fails", async () => {
    const input = await setup(BYOK_WALLET);
    await expect(
      advanceAsyncCustodyTransaction({
        ...input,
        reserve: async () => {
          throw new Error("Exposure refused");
        },
      })
    ).rejects.toThrow("Exposure refused");
    expect(await input.repository.get(input.externalId)).toBeNull();
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it.each(["rotation", "membership"])(
    "refuses a withdrawal after %s changes during preflight",
    async (change) => {
      const input = await setup(BYOK_WALLET);
      providerFetch.mockImplementationOnce(async () => {
        if (change === "rotation") {
          await getDb(env).execute(
            "UPDATE provider_credentials SET credential_version = credential_version + 1 WHERE id = 'pcred_async'"
          );
        } else {
          await getDb(env).execute(
            "DELETE FROM project_members WHERE user_id = 'usr_async' AND project_id = ?",
            [PROJECT_ID]
          );
        }
        return fromProvider({ addresses: [{ address: WALLET.address }] });
      });
      expect(await advanceAsyncCustodyTransaction(input)).toMatchObject({
        status: "failed",
        error: "not_sent",
      });
      expect(providerFetch).toHaveBeenCalledTimes(1);
      expect(providerId).toBe("uncreated");
    }
  );

  it("records a last-moment admission refusal after the vault GET without sending a POST", async () => {
    const input = await setup(BYOK_WALLET);
    const handle = await new CustodyRuntimeTargets(getDb(env), env).asyncTransactionHandle<"earn">(
      { ...scope, custodyWalletId: BYOK_WALLET },
      "earn.deposit"
    );
    assert.isNotNull(handle);
    const stopped = await runAsMoneyPrincipal({ kind: "member", userId: "usr_async" }, () =>
      advanceAsyncCustodyTransaction({
        ...input,
        handle,
        reserve: async (transaction) => {
          await asTransactionalClient(transaction).execute(
            "UPDATE organizations SET status = 'suspended' WHERE id = ?",
            [ORGANIZATION_ID]
          );
        },
      })
    );
    expect(stopped).toMatchObject({ status: "failed", error: "not_sent" });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
  });

  it("refuses an unadmitted new execution before reserving or contacting the provider", async () => {
    const input = await setup(BYOK_WALLET);
    await expect(
      advanceAsyncCustodyTransaction({ ...input, allowCreate: false })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await input.repository.get(input.externalId)).toBeNull();
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("refuses Kora reads and signing for an async-only wallet", async () => {
    const sponsor = createSponsorshipFeePayment<"earn">(
      env,
      { ...scope, actor: { type: "wallet", id: BYOK_WALLET } },
      "earn.withdraw",
      { custodyWalletId: BYOK_WALLET }
    );
    await expect(sponsor.getFeePayer()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      details: { reason: "async_custody_required" },
    });
    await expect(sponsor.getSponsorshipConfiguration()).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });
});

it("budgets nonce accounts and a separate authority signature", async () => {
  const nonce = await generateKeyPairSigner();
  const authority = await generateKeyPairSigner();
  const ownerMessage = pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(WALLET.address, message),
    (message) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash("11111111111111111111111111111111"),
          lastValidBlockHeight: 1n,
        },
        message
      )
  );
  let requested: TransactionMessage &
    TransactionMessageWithFeePayer &
    TransactionMessageWithBlockhashLifetime = ownerMessage;
  for (let i = 0; i < 63; i++) {
    requested = appendTransactionMessageInstruction(
      {
        programAddress: MEMO_PROGRAM_ADDRESS,
        data: new Uint8Array(),
      },
      requested
    );
  }
  const executed = appendTransactionMessageInstruction(
    getAdvanceNonceAccountInstruction({ nonceAccount: nonce.address, nonceAuthority: authority }),
    requested
  );
  const encode = (message: typeof requested) =>
    getTransactionEncoder().encode(compileTransaction(message)).length;
  const addedBytes = encode(executed) - encode(requested);
  expect(addedBytes).toBe(202);
  expect(custodyClient.asyncTransactionAdditionalBytes("fireblocks")).toBeGreaterThanOrEqual(
    addedBytes
  );
});

async function signedExecution({
  memo = "approved economic input",
  payer = WALLET,
  nonce = true,
  extra = false,
  role = AccountRole.WRITABLE_SIGNER,
}: {
  memo?: string;
  payer?: typeof WALLET;
  nonce?: boolean;
  extra?: boolean;
  role?: AccountRole;
} = {}) {
  const nonceAccount = await generateKeyPairSigner();
  const tx = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(payer.address, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 1n },
          message
        ),
      (message) =>
        nonce
          ? appendTransactionMessageInstruction(
              getAdvanceNonceAccountInstruction({
                nonceAccount: nonceAccount.address,
                nonceAuthority: WALLET,
              }),
              message
            )
          : message,
      (message) =>
        appendTransactionMessageInstruction(
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [{ address: WALLET.address, role }],
            data: new TextEncoder().encode(memo),
          },
          message
        ),
      (message) =>
        extra
          ? appendTransactionMessageInstruction(
              { programAddress: MEMO_PROGRAM_ADDRESS, data: new TextEncoder().encode("extra") },
              message
            )
          : message
    )
  );
  return partiallySignTransaction(
    Object.keys(tx.signatures).map((key) =>
      key === WALLET.address ? WALLET.keyPair : payer.keyPair
    ),
    tx
  );
}

function answerFinalizedReceipt(wire: string, logMessages: string[], fee = 5000) {
  rpc.answer("getTransaction", {
    slot: 50,
    version: 0,
    blockTime: 1,
    transaction: [wire, "base64"],
    meta: {
      err: null,
      fee,
      preBalances: [],
      postBalances: [],
      innerInstructions: [],
      logMessages,
      preTokenBalances: [],
      postTokenBalances: [],
      rewards: [],
      loadedAddresses: { readonly: [], writable: [] },
      computeUnitsConsumed: 123,
    },
  });
}

async function completedExecution(
  options?: Parameters<typeof signedExecution>[0],
  externalId = "durable-attempt",
  movement: "earn.withdraw" | "earn.queued_withdraw_request" = "earn.withdraw"
) {
  const input = { ...(await setup(BYOK_WALLET, movement)), externalId };
  await advanceAsyncCustodyTransaction(input);
  const signed = await signedExecution(options);
  const wire = getBase64EncodedWireTransaction(signed);
  chainSignature = getSignatureFromTransaction(signed);
  providerFetch.mockImplementation(async (...args) =>
    safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer("COMPLETED")
  );
  const row = await advanceAsyncCustodyTransaction(input);
  const answerReceipt = (logs: string[], fee = 5000) => answerFinalizedReceipt(wire, logs, fee);
  rpc.answer("getBlock", {
    blockHeight: 40,
    blockTime: 1,
    parentSlot: 49,
    blockhash: "11111111111111111111111111111111",
    previousBlockhash: "11111111111111111111111111111111",
  });
  answerReceipt([]);
  return { input, row, wire, answerReceipt };
}

describe("audited custody resolution", () => {
  const operationScope = { ...scope, environment: "sandbox" as const };
  const resolve = (input: Parameters<typeof resolveEarnCustodyExecution>[1]) =>
    runWithSystemDatabaseIdentity("script:resolve-earn-custody", () =>
      resolveEarnCustodyExecution(env, input)
    );

  async function heldOperation(queued = false) {
    const db = getDb(env);
    const operations = createOperationsRepository(db);
    const { record } = await operations.createOrReplay({
      ...operationScope,
      source: { walletId: BYOK_WALLET },
      principal,
      intent: { kind: "earn.withdraw", positionId: "position-review", amount: { kind: "all" } },
      requestKey: "review-1",
      fingerprint: "test-review",
      prepared: {
        nextAction: { type: "submit" },
        terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
        buildRef: {
          kind: queued ? "earn.queued_transaction" : "earn.strategy_transaction",
          id: "review-build",
        },
      },
    });
    const operationId = record.operation.id;
    const claim = await operations.claimAction(operationScope, operationId, record.operation);
    await operations.requestExecution(operationScope, claim);
    await db.transaction((tx) => operations.markAsyncDispatchStarted(operationScope, claim, tx));
    await operations.transition(operationScope, claim, {
      status: "awaiting_signature",
      nextAction: { type: "wait", reason: "Waiting for custody" },
      resourceRef: null,
      error: null,
    });
    await operations.release(operationScope, claim);
    const review = {
      ...operationScope,
      operationId,
      attemptId: claim.attempt.id,
      operator: "operator-1",
      ticket: "INC-42",
      reason: "Reviewed the exact provider and on-chain evidence",
      evidence: "https://example.com/incidents/42",
    };
    const audit = () =>
      db.queryMany(
        "SELECT metadata::jsonb AS metadata FROM audit_logs WHERE resource_type = 'earn_operation' AND resource_id = ?",
        [operationId]
      );
    return { review, operations, audit };
  }

  function holds() {
    return getDb(env).queryOne(
      `SELECT EXISTS(SELECT 1 FROM earn_vault_withdrawal_request_reservations WHERE id = 'review-build') AS reserved,
      EXISTS(SELECT 1 FROM earn_vault_withdrawal_request_pda_leases WHERE lease_token = 'review-build') AS leased`
    );
  }
  async function missingDispatch() {
    const held = await heldOperation(true);
    await seedWithdrawalLease("review-build");
    await getDb(env).transaction(holdQueuedWithdrawalPdaLease("review-build"));
    const input = {
      ...(await setup(BYOK_WALLET, "earn.queued_withdraw_request")),
      externalId: held.review.attemptId,
    };
    const prepared = await prepareExecution(input);
    const claimed = await input.repository.claim(prepared);
    assert.isNotNull(claimed);
    const row = await input.repository.beginCreate(claimed, input.authorizeWithin);
    assert.isNotNull(row);
    const review = {
      ...held.review,
      executionId: row.id,
      attestation: "confirmed_never_sent" as const,
    };
    const expire = () =>
      getDb(env).execute(
        "UPDATE custody_async_transactions SET approval_deadline = now() - interval '6 minutes' WHERE id = ?",
        [row.id]
      );
    return { ...held, input, review, expire, row };
  }

  it("requires independent proof, grace, no live lease and a fresh missing lookup before retiring dispatch", async () => {
    const { review, operations, expire, audit, input } = await missingDispatch();
    await expect(resolveEarnCustodyExecution(env, review)).rejects.toThrow("operator command");
    await expect(resolve(review)).rejects.toThrow("grace");
    await expire();
    const claim = await operations.claimRecovery(operationScope, review.operationId);
    assert.isNotNull(claim);
    await expect(resolve(review)).rejects.toThrow("worker holds");
    await operations.release(operationScope, claim);
    await expect(resolve({ ...review, environment: "production" })).rejects.toThrow("cluster");
    await expect(resolve({ ...review, executionId: "other" })).rejects.toThrow("does not match");
    providerId = review.executionId;
    await expect(resolve(review)).rejects.toThrow("no longer missing");
    providerId = "uncreated";
    expect(await holds()).toEqual({ reserved: true, leased: true });
    expect(await audit()).toEqual([]);
    providerFetch.mockClear();
    await expect(resolve(review)).resolves.toMatchObject({ status: "failed" });
    expect(providerFetch.mock.calls.map((args) => new Request(...args).method)).toEqual(["GET"]);
    expect(
      providerFetch.mock.calls.map((args) => safeProxyRequest(new Request(...args))?.path)
    ).toEqual([expect.stringContaining(review.executionId)]);
    expect(await input.repository.get(review.attemptId)).toMatchObject({
      status: "failed",
      error: "not_sent",
    });
    expect((await operations.get(operationScope, review.operationId))?.operation).toMatchObject({
      status: "failed",
      error: { code: "CUSTODY_NOT_SENT" },
      resourceRef: { kind: "custody.async_transaction", id: review.executionId },
    });
    expect(await holds()).toEqual({ reserved: false, leased: false });
    await expect(resolve(review)).rejects.toThrow();
    expect(await audit()).toMatchObject([{ metadata: { ...review, decision: "unsent" } }]);
  });

  it("does not race a newly observed approval or turn a provider outage into absence", async () => {
    const { review, input, row, expire, audit } = await missingDispatch();
    await expire();
    providerFetch.mockRejectedValueOnce(new Error("provider timeout"));
    await expect(resolve(review)).rejects.toThrow();
    providerFetch.mockImplementationOnce(async () => {
      await input.repository.observe(row, {
        phase: "pending",
        providerId: "provider-1",
        providerStatus: "PENDING_AUTHORIZATION",
        providerSubStatus: null,
      });
      return fromProvider({}, { status: 404 });
    });
    await expect(resolve(review)).rejects.toThrow("Dispatch changed");
    expect((await input.repository.get(review.attemptId))?.status).toBe("pending");
    expect(await audit()).toEqual([]);
  });

  it("rolls back the operation and dispatch if the audit write fails", async () => {
    const { review, input, expire, audit, operations } = await missingDispatch();
    await expire();
    const writer = auditServices.createSystemAuditService(env);
    vi.spyOn(auditServices, "createSystemAuditService").mockReturnValue(writer);
    vi.spyOn(writer, "logSystemWithin").mockImplementation(async (work) =>
      getDb(env).transaction(async (tx) => {
        await work(asTransactionalClient(tx));
        throw new Error("audit unavailable");
      })
    );
    await expect(resolve(review)).rejects.toThrow("audit unavailable");
    expect(await holds()).toEqual({ reserved: true, leased: true });
    expect((await input.repository.get(review.attemptId))?.status).toBe("dispatching");
    expect(
      (await operations.get(operationScope, review.operationId))?.operation.resourceRef
    ).toBeNull();
    expect(await audit()).toEqual([]);
  });

  it("does not waive a changed instruction and retires only the exact reviewed no-effect receipt", async () => {
    const { review, audit } = await heldOperation();
    const { input, row } = await completedExecution({ memo: "wrong memo" }, review.attemptId);
    await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
      code: "CUSTODY_EXECUTION_REFUSED",
    });
    const exact = {
      ...review,
      executionId: row.id,
      feeLamports: "5000",
      signature: chainSignature,
    };
    await expect(
      resolve({ ...exact, signature: CHAIN_SIGNATURE, attestation: "confirmed_no_earn_effect" })
    ).rejects.toThrow("exact disputed");
    await expect(resolve({ ...exact, attestation: "confirmed_landed_effect" })).rejects.toThrow(
      "changed transaction"
    );
    await expect(
      resolve({ ...exact, attestation: "confirmed_no_earn_effect" })
    ).resolves.toMatchObject({ status: "failed" });
    expect(await input.repository.get(review.attemptId)).toMatchObject({
      status: "completed",
      signature: chainSignature,
      verification_status: "failed",
      error: "operator_confirmed_no_effect",
    });
    expect(await audit()).toMatchObject([{ metadata: { ...exact, decision: "no_effect" } }]);
  });

  it.each([
    { changedPayer: true, nonce: true },
    { changedPayer: false, nonce: false },
    { changedPayer: true, nonce: false },
  ])(
    "keeps the queued request held until every difference is acknowledged ($changedPayer, $nonce)",
    async ({ changedPayer, nonce }) => {
      const { review, audit } = await heldOperation(true);
      await seedWithdrawalLease("review-build");
      await getDb(env).transaction(holdQueuedWithdrawalPdaLease("review-build"));
      const payer = changedPayer ? await generateKeyPairSigner() : WALLET;
      const { input, row, wire } = await completedExecution(
        { payer, nonce },
        review.attemptId,
        "earn.queued_withdraw_request"
      );
      await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
        code: "CUSTODY_EXECUTION_REFUSED",
      });
      const exact = {
        ...review,
        executionId: row.id,
        feeLamports: "5000",
        signature: chainSignature,
      };
      await expect(resolve({ ...exact, attestation: "confirmed_no_earn_effect" })).rejects.toThrow(
        "Cannot retire"
      );
      const landed = { ...exact, attestation: "confirmed_landed_effect" as const };
      await expect(resolve(landed)).rejects.toThrow("Acknowledge");
      const acknowledged = {
        ...landed,
        acknowledgedFeePayer: changedPayer ? payer.address : undefined,
        acknowledgedLifetime: nonce ? undefined : ("blockhash" as const),
      };
      await expect(
        resolve({ ...acknowledged, acknowledgedFeePayer: WALLET.address })
      ).rejects.toThrow("Acknowledge");
      expect(await audit()).toEqual([]);
      expect(await holds()).toEqual({ reserved: true, leased: true });
      expect(await input.repository.get(review.attemptId)).toMatchObject({
        verification_status: "refused",
      });
      expect(rpc.calls.filter(({ method }) => method === "getBlock")).toHaveLength(0);
      await expect(resolve(acknowledged)).resolves.toMatchObject({ status: "settling" });
      expect(await input.repository.get(review.attemptId)).toMatchObject({
        verification_status: "verified",
        verified_transaction: wire,
      });
      expect(await holds()).toEqual({ reserved: true, leased: true });
      const entries = await audit();
      expect(entries).toMatchObject([{ metadata: { ...landed, decision: "landed" } }]);
      const [entry] = entries;
      if (changedPayer)
        expect(entry).toMatchObject({ metadata: { acknowledgedFeePayer: payer.address } });
      if (!nonce) expect(entry).toMatchObject({ metadata: { acknowledgedLifetime: "blockhash" } });
      expect(rpc.calls.filter(({ method }) => method === "getBlock")).toHaveLength(1);
    }
  );

  it.each(["extra instruction", "missing signer"])(
    "keeps both resolutions closed for an overlapping execution with %s",
    async (change) => {
      const { review, audit } = await heldOperation();
      const payer = await generateKeyPairSigner();
      const { row } = await completedExecution(
        {
          payer,
          nonce: false,
          extra: change === "extra instruction",
          role: change === "missing signer" ? AccountRole.WRITABLE : AccountRole.WRITABLE_SIGNER,
        },
        review.attemptId
      );
      await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
        code: "CUSTODY_EXECUTION_REFUSED",
      });
      const exact = {
        ...review,
        executionId: row.id,
        feeLamports: "5000",
        signature: chainSignature,
      };
      await expect(resolve({ ...exact, attestation: "confirmed_no_earn_effect" })).rejects.toThrow(
        "Cannot retire"
      );
      await expect(
        resolve({
          ...exact,
          attestation: "confirmed_landed_effect",
          acknowledgedFeePayer: payer.address,
          acknowledgedLifetime: "blockhash",
        })
      ).rejects.toThrow("changed transaction");
      expect(await audit()).toEqual([]);
    }
  );

  it("never treats a comparison error as evidence that an instruction was absent", async () => {
    const { review, audit } = await heldOperation();
    const { row } = await completedExecution(undefined, review.attemptId);
    vi.spyOn(custodyClient, "verifyAsyncTransactionExecution").mockImplementation(() => {
      throw new Error("Cannot compare the provider receipt");
    });
    await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
      code: "CUSTODY_EXECUTION_REFUSED",
    });
    const exact = {
      ...review,
      executionId: row.id,
      feeLamports: "5000",
      signature: chainSignature,
    };
    await expect(resolve({ ...exact, attestation: "confirmed_no_earn_effect" })).rejects.toThrow(
      "unreadable"
    );
    await expect(resolve({ ...exact, attestation: "confirmed_landed_effect" })).rejects.toThrow(
      "unreadable"
    );
    expect(await audit()).toEqual([]);
  });

  it("accounts for a reviewed over-ceiling fee through the original observation-only claim", async () => {
    const { review, operations, audit } = await heldOperation();
    const { input, row, wire, answerReceipt } = await completedExecution(
      undefined,
      review.attemptId
    );
    answerReceipt([], 1_000_001);
    await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
      code: "CUSTODY_EXECUTION_REFUSED",
    });
    const exact = {
      ...review,
      executionId: row.id,
      feeLamports: "1000001",
      signature: chainSignature,
    };
    await expect(resolve({ ...exact, attestation: "confirmed_no_earn_effect" })).rejects.toThrow(
      "Cannot retire"
    );
    await expect(
      resolve({ ...exact, feeLamports: "5000", attestation: "confirmed_landed_effect" })
    ).rejects.toThrow("fee differs");
    providerFetch.mockClear();
    await expect(
      resolve({ ...exact, attestation: "confirmed_landed_effect" })
    ).resolves.toMatchObject({ status: "settling" });
    expect(await audit()).toMatchObject([
      { metadata: { ...exact, decision: "landed", previousVerification: "refused" } },
    ]);
    const verified = await input.repository.get(review.attemptId);
    assert.isNotNull(verified);
    expect(await verifiedAsyncTransactionReceipt(env, verified)).toMatchObject({
      transaction: wire,
    });
    const claim = await operations.claimRecovery(operationScope, review.operationId);
    expect(claim?.attempt).toMatchObject({
      id: review.attemptId,
      executionLane: "async",
      observationOnly: true,
    });
    expect(rpc.calls.map(({ method }) => method)).not.toContain("sendTransaction");
    expect(
      providerFetch.mock.calls.filter((args) => safeProxyRequest(new Request(...args)) !== null)
    ).toHaveLength(0);
  });
});

describe("finalized async custody evidence", () => {
  it.each(["cancelled", "failed"] as const)(
    "records a later %s withdrawal outcome after verified execution is handed to Earn",
    async (status) => {
      const db = getDb(env);
      const operations = createOperationsRepository(db);
      const operationScope = { ...scope, environment: "sandbox" as const };
      const positionId = "async-outcome-position";
      const resourceRef = { kind: "earn.withdrawal_request", id: "async-outcome-request" };
      const { record } = await operations.createOrReplay({
        ...operationScope,
        source: { walletId: BYOK_WALLET },
        intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
        principal: { kind: "member", userId: "usr_async" },
        requestKey: `async-outcome-${status}`,
        fingerprint: "action",
        prepared: {
          nextAction: { type: "submit" },
          terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
          buildRef: { kind: "earn.queued_transaction", id: "async-outcome-build" },
        },
      });
      const claim = await operations.claimAction(
        operationScope,
        record.operation.id,
        record.operation
      );
      await operations.requestExecution(operationScope, claim);
      await db.transaction((tx) => operations.markAsyncDispatchStarted(operationScope, claim, tx));
      const { input, row, wire } = await completedExecution(undefined, claim.attempt.id);
      const terminal = {
        status,
        resourceRef,
        nextAction: null,
        error:
          status === "failed"
            ? { code: "REDEMPTION_SUPERSEDED", message: "A finalized release ended tracking" }
            : null,
      };
      // Neither a proposed domain reference nor provider COMPLETED permits dropping unverified work.
      await expect(operations.transition(operationScope, claim, terminal)).rejects.toThrow(
        "Async custody execution still requires observation"
      );
      await expect(
        db.transaction(async (tx) => {
          const within = createOperationsRepository(asTransactionalClient(tx));
          await within.transition(operationScope, claim, {
            status: "submitted",
            resourceRef,
            error: null,
            nextAction: { type: "wait", reason: "Unverified domain handoff" },
          });
          await within.transition(operationScope, claim, terminal);
        })
      ).rejects.toThrow("Async custody execution still requires observation");
      await verifiedAsyncTransactionReceipt(env, row);
      // Verification alone also cannot bypass the accounting handoff.
      await expect(operations.transition(operationScope, claim, terminal)).rejects.toThrow(
        "Async custody execution still requires observation"
      );
      // A custody receipt reference is still execution evidence, not a domain handoff.
      await expect(
        db.transaction(async (tx) => {
          const within = createOperationsRepository(asTransactionalClient(tx));
          const custodyRef = { kind: "custody.async_transaction", id: row.id };
          await within.transition(operationScope, claim, {
            status: "submitted",
            resourceRef: custodyRef,
            error: null,
            nextAction: { type: "wait", reason: "Custody receipt" },
          });
          await within.transition(operationScope, claim, { ...terminal, resourceRef: custodyRef });
        })
      ).rejects.toThrow("Async custody execution still requires observation");
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
           kind, custody_wallet_id, vault_address, token_mint, share_mint, label, activated_at,
           cost_basis_known)
         VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, 'vault', 'token', 'share',
           'Async withdrawal', sdp_iso_now(), FALSE)`,
        [positionId, ORGANIZATION_ID, PROJECT_ID, BYOK_WALLET]
      );
      await db.execute(
        `INSERT INTO earn_vault_withdrawal_requests (id, organization_id, project_id, environment,
           provider, position_id, custody_wallet_id, owner_address, vault_address, token_mint,
           share_mint, request_address, status, shares, quoted_assets, share_decimals, asset_decimals,
           discount_bps, maturity_timestamp, deadline_timestamp, client_request_id,
           idempotency_fingerprint, creation_signature)
         VALUES (?, ?, ?, 'sandbox', 'veda', ?, ?, ?, 'vault', 'token', 'share', ?, 'pending',
           '10', '9', 6, 6, 25, 1700000060, 1700000120, 'async-outcome-key',
           'async-outcome-fingerprint', ?)`,
        [
          resourceRef.id,
          ORGANIZATION_ID,
          PROJECT_ID,
          positionId,
          BYOK_WALLET,
          WALLET.address,
          WALLET.address,
          row.signature,
        ]
      );
      await operations.transition(operationScope, claim, {
        status: "submitted",
        resourceRef,
        nextAction: { type: "wait", reason: "Waiting for payment" },
        error: null,
      });
      await operations.transition(operationScope, claim, {
        status: "settling",
        resourceRef,
        nextAction: { type: "wait", reason: "Waiting for payment" },
        error: null,
      });
      await expect(operations.transition(operationScope, claim, terminal)).resolves.toMatchObject({
        status,
        resourceRef,
        error: terminal.error,
      });
      expect(await input.repository.get(input.externalId)).toMatchObject({
        status: "completed",
        verification_status: "verified",
        verified_transaction: wire,
      });
      expect(rpc.calls.map((call) => call.method)).not.toContain("sendTransaction");
    }
  );

  it("can fill a missing timestamp without losing previously recorded events", async () => {
    const { input, row, answerReceipt } = await completedExecution();
    const logs = ["Program log: release"];
    answerReceipt(logs);
    const original = await verifiedAsyncTransactionReceipt(env, row, "events");
    await getDb(env).execute(
      "UPDATE custody_async_transactions SET finalized_context = jsonb_set(finalized_context, '{blockTime}', 'null') WHERE id = ?",
      [row.id]
    );
    const incomplete = await input.repository.get(input.externalId);
    assert.isNotNull(incomplete);
    await expect(verifiedAsyncTransactionReceipt(env, incomplete, "events")).resolves.toEqual(
      original
    );
    expect((await input.repository.get(input.externalId))?.finalized_context).toEqual({
      slot: "50",
      blockTime: "1",
      logs,
    });
  });

  it("repairs an incomplete receipt once and replays event evidence without another chain read", async () => {
    const { input, row, answerReceipt } = await completedExecution();
    await expect(verifiedAsyncTransactionReceipt(env, row, "events")).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(await input.repository.get(input.externalId)).toMatchObject({
      verification_status: "unverified",
    });
    await verifiedAsyncTransactionReceipt(env, row);
    await getDb(env).execute(
      "UPDATE custody_async_transactions SET finalized_context = finalized_context || '{\"logs\":[]}'::jsonb WHERE id = ?",
      [row.id]
    );
    const incomplete = await input.repository.get(input.externalId);
    assert.isNotNull(incomplete);
    const logs = ["Program log: release"];
    answerReceipt(logs);
    const repaired = await verifiedAsyncTransactionReceipt(env, incomplete, "events");
    expect(repaired.finalizedContext).toEqual({ slot: "50", blockTime: "1", logs });
    const concurrent = await input.repository.verified(
      incomplete,
      repaired.transaction,
      repaired.blockHeight,
      {
        ...repaired.finalizedContext,
        logs: ["other event"],
      }
    );
    expect(concurrent.finalized_context).toEqual(repaired.finalizedContext);
    const cached = await input.repository.get(input.externalId);
    assert.isNotNull(cached);
    const reads = rpc.calls.length;
    expect(await verifiedAsyncTransactionReceipt(env, cached, "events")).toEqual(repaired);
    expect(rpc.calls).toHaveLength(reads);
  });

  it("accepts only the nonce transformation, caches finalized evidence, and never broadcasts", async () => {
    const { input, row, wire } = await completedExecution();
    await expect(verifiedAsyncTransactionReceipt(env, row)).resolves.toEqual({
      transaction: wire,
      blockHeight: "40",
      finalizedContext: { slot: "50", blockTime: "1" },
    });
    const verified = await input.repository.get(input.externalId);
    assert.isNotNull(verified);
    expect(verified.verification_status).toBe("verified");
    assert.isNotNull(row.signature);
    expect(await isAsyncCustodySignature(env, ORGANIZATION_ID, row.signature)).toBe(true);
    expect(await isAsyncCustodySignature(env, "a-different-organization", row.signature)).toBe(
      false
    );
    const reads = rpc.calls.length;
    await expect(verifiedAsyncTransactionReceipt(env, verified)).resolves.toEqual({
      transaction: wire,
      blockHeight: "40",
      finalizedContext: { slot: "50", blockTime: "1" },
    });
    expect(rpc.calls).toHaveLength(reads);
    expect(rpc.calls.map((call) => call.method)).not.toContain("sendTransaction");
    expect(
      rpc.calls.filter((call) => call.method !== "getGenesisHash").map((call) => call.method)
    ).toEqual(["getTransaction", "getBlock"]);
  });

  it("verifies closed lookup tables from saved accounts and landed metadata", async () => {
    const table = await generateKeyPairSigner();
    const account = await generateKeyPairSigner();
    const nonce = await generateKeyPairSigner();
    const lookups = { [table.address]: [account.address] };
    const executedMessage = pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(WALLET.address, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 1n },
          message
        ),
      (message) =>
        appendTransactionMessageInstruction(
          getAdvanceNonceAccountInstruction({
            nonceAccount: nonce.address,
            nonceAuthority: WALLET,
          }),
          message
        ),
      (message) =>
        appendTransactionMessageInstruction(
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [
              { address: WALLET.address, role: AccountRole.READONLY_SIGNER },
              { address: account.address, role: AccountRole.READONLY },
            ],
            data: new TextEncoder().encode("lookup-bound operation"),
          },
          message
        ),
      (message) => compressTransactionMessageUsingAddressLookupTables(message, lookups)
    );
    const input = {
      ...(await setup(BYOK_WALLET)),
      transaction: compileTransaction({
        ...executedMessage,
        instructions: executedMessage.instructions.slice(1),
      }),
      resolvedLookupAccounts: lookups,
    };
    await advanceAsyncCustodyTransaction(input);
    const signed = await partiallySignTransaction(
      [WALLET.keyPair],
      compileTransaction(executedMessage)
    );
    const wire = getBase64EncodedWireTransaction(signed);
    chainSignature = getSignatureFromTransaction(signed);
    providerFetch.mockImplementation(async (...args) =>
      safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer("COMPLETED")
    );
    const row = await advanceAsyncCustodyTransaction(input);
    const receipt = {
      slot: 50,
      version: 0,
      blockTime: 1,
      transaction: [wire, "base64"],
      meta: {
        err: null,
        fee: 5000,
        preBalances: [],
        postBalances: [],
        innerInstructions: [],
        logMessages: [],
        preTokenBalances: [],
        postTokenBalances: [],
        rewards: [],
        loadedAddresses: { writable: [], readonly: [account.address] },
        computeUnitsConsumed: 100,
      },
    };
    rpc.answer("getTransaction", { ...receipt, meta: { ...receipt.meta, loadedAddresses: null } });
    await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect((await input.repository.get(input.externalId))?.verification_status).toBe("unverified");
    rpc.answer("getTransaction", receipt);
    rpc.answer("getBlock", {
      blockHeight: 40,
      blockTime: 1,
      parentSlot: 49,
      blockhash: "11111111111111111111111111111111",
      previousBlockhash: "11111111111111111111111111111111",
    });
    await expect(verifiedAsyncTransactionReceipt(env, row)).resolves.toEqual({
      transaction: wire,
      blockHeight: "40",
      finalizedContext: { slot: "50", blockTime: "1" },
    });
    expect(rpc.calls.map((call) => call.method)).not.toContain("getMultipleAccounts");
    expect(rpc.calls.map((call) => call.method)).not.toContain("sendTransaction");
  });

  it("refuses a finalized transaction whose economic instruction changed", async () => {
    const { input, row } = await completedExecution({ memo: "different economic instruction" });
    await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
      code: "CUSTODY_EXECUTION_REFUSED",
    });
    const refused = await input.repository.get(input.externalId);
    assert.isNotNull(refused);
    expect(refused.verification_status).toBe("refused");
    expect(refused.error).toBeTruthy();
    expect(rpc.calls.map((call) => call.method)).not.toContain("getBlock");
    expect(rpc.calls.map((call) => call.method)).not.toContain("sendTransaction");
    // A later pass answers from the recorded refusal without reading the chain again.
    const reads = rpc.calls.length;
    await expect(verifiedAsyncTransactionReceipt(env, refused)).rejects.toMatchObject({
      code: "CUSTODY_EXECUTION_REFUSED",
    });
    expect(rpc.calls).toHaveLength(reads);
  });

  it("refuses a finalized transaction whose fee exceeds the execution ceiling", async () => {
    const { input, row, wire } = await completedExecution();
    rpc.answer("getTransaction", {
      slot: 50,
      version: 0,
      blockTime: 1,
      transaction: [wire, "base64"],
      meta: {
        err: null,
        fee: 1_000_001,
        preBalances: [],
        postBalances: [],
        innerInstructions: [],
        logMessages: [],
        preTokenBalances: [],
        postTokenBalances: [],
        rewards: [],
        loadedAddresses: { readonly: [], writable: [] },
        computeUnitsConsumed: 123,
      },
    });
    await expect(verifiedAsyncTransactionReceipt(env, row)).rejects.toMatchObject({
      code: "CUSTODY_EXECUTION_REFUSED",
    });
    const refused = await input.repository.get(input.externalId);
    assert.isNotNull(refused);
    expect(refused.verification_status).toBe("refused");
    expect(refused.error).toContain("1000001");
    expect(rpc.calls.map((call) => call.method)).not.toContain("getBlock");
    expect(rpc.calls.map((call) => call.method)).not.toContain("sendTransaction");
  });

  it.each(["CANCELLED", "COMPLETED"])(
    "preserves the correct exposure after %s and counts replay once",
    async (outcome) => {
      const input = await setup(BYOK_WALLET);
      const buildId = "earn_wallet_transaction_async";
      await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
        id: buildId,
        ...scope,
        environment: "sandbox",
        provider: "veda",
        custodyWalletId: BYOK_WALLET,
        feeMode: "wallet",
        direction: "deposit",
        ownerAddress: WALLET.address,
        vaultAddress: WALLET.address,
        tokenMint: WALLET.address,
        shareMint: WALLET.address,
        label: "Async build",
        denomination: WALLET.address,
        amountRequested: "10",
        createsShareAccount: false,
        unsignedTransaction: getBase64EncodedWireTransaction(input.transaction),
        lastValidBlockHeight: "1",
      });
      const reserved = { ...input, reserve: reserveAsyncEarnDeposit(env, scope, buildId) };
      const results = await Promise.all([
        advanceAsyncCustodyTransaction(reserved),
        advanceAsyncCustodyTransaction(reserved),
      ]);
      expect(new Set(results.map((row) => row.id)).size).toBe(1);
      const exposure = await getDb(env).queryOne<{ value: string }>(
        "SELECT earn_vault_deposit_exposure(?, ?, ?)::text AS value",
        ["sandbox", "veda", WALLET.address]
      );
      expect(exposure?.value).toBe("10");
      expect(
        providerFetch.mock.calls.filter((call) => new Request(...call).method === "POST")
      ).toHaveLength(1);
      providerFetch.mockImplementation(async (...args) =>
        safeProxyRequest(new Request(...args)) === null ? rpcFetch(...args) : answer(outcome)
      );
      await advanceAsyncCustodyTransaction({
        ...reserved,
        allowCreate: false,
        cancelRequested: true,
      });
      if (outcome === "COMPLETED") {
        const completed = await input.repository.get(input.externalId);
        assert.isNotNull(completed);
        await input.repository.verificationRefused(completed, "Economic instruction changed");
      }
      const released = await getDb(env).queryOne<{ value: string }>(
        "SELECT earn_vault_deposit_exposure(?, ?, ?)::text AS value",
        ["sandbox", "veda", WALLET.address]
      );
      expect(released?.value).toBe(outcome === "COMPLETED" ? "10" : "0");
    }
  );

  it("runs another custodian adapter through the same durable executor", async () => {
    await seedManagedCustodyWallet(getDb(env), {
      ...scope,
      provider: "privy",
      id: "cwlt_future_async",
      walletId: "privy_future",
      publicKey: WALLET.address,
      purpose: "transfer",
    });
    const create = vi.fn<
      import("./async-transaction-execution").CustodyAsyncTransactionHandle["create"]
    >(async (_binding, _externalId, _transaction, _deadline, beforeDispatch) => {
      await beforeDispatch();
      return {
        phase: "pending",
        providerId: "other-provider-id",
        providerStatus: "AWAITING_QUORUM",
        providerSubStatus: null,
      };
    });
    const handle: import("./async-transaction-execution").CustodyAsyncTransactionHandle = {
      provider: "privy",
      scope: { ...scope, custodyWalletId: "cwlt_future_async" },
      movement: "recurring.cancel",
      address: WALLET.address,
      prepare: async () => ({
        provider: "privy",
        walletId: "privy_future",
        sourceAddress: WALLET.address,
        account: { mode: "managed" },
      }),
      create,
      read: async () => ({
        phase: "completed",
        providerId: "other-provider-id",
        providerStatus: "SETTLED",
        providerSubStatus: null,
        signature: getSignatureFromTransaction(await signedExecution()),
      }),
      cancel: async () => true,
    };
    const input = { ...(await setup(BYOK_WALLET)), handle, custodyWalletId: "cwlt_future_async" };
    expect((await advanceAsyncCustodyTransaction(input)).status).toBe("pending");
    expect((await advanceAsyncCustodyTransaction(input)).status).toBe("completed");
    expect(create).toHaveBeenCalledTimes(1);
    expect(providerFetch).not.toHaveBeenCalled();
  });
});

describe("Privy wallets beside Fireblocks in the shared async lane", () => {
  const walletId = "cwlt_privy_quorum";
  const direct = "cwlt_privy_direct";
  beforeEach(async () => {
    const db = getDb(env);
    await seedTestPrivyConnection(db, {
      ...scope,
      connectionId: "cconn_privy_earn",
      credentialId: "pcred_privy_earn",
      createdBy: principal.userId,
      providerAccountFingerprint: "sha256:privy-earn",
      wallets: [
        { id: walletId, walletId: "privy_quorum", publicKey: WALLET.address, purpose: "transfer" },
        {
          id: direct,
          walletId: "privy_direct",
          publicKey: (await generateKeyPairSigner()).address,
          purpose: "transfer",
        },
      ],
      defaultCustodyWalletId: walletId,
      lastCheckStatus: "success",
    });
    await db.execute(
      "UPDATE custody_wallets SET signing_mode='approval_required',privy_owner_id='reviewers' WHERE id=?",
      [walletId]
    );
    await db.execute("UPDATE custody_wallets SET signing_mode='automated' WHERE id=?", [direct]);
  });
  it("routes by wallet on one connection and refuses sponsorship of approval work", async () => {
    const profile = (custodyWalletId: string) =>
      custodyWalletExecutionProfile(env, { ...scope, custodyWalletId, movement: "earn.deposit" });
    expect(await profile(walletId)).toEqual({ mode: "async", additionalTransactionBytes: 0 });
    expect(await profile(direct)).toEqual({ mode: "sync" });
    const targets = new CustodyRuntimeTargets(getDb(env), env);
    expect(
      await targets.asyncTransactionHandle<"earn">(
        { ...scope, custodyWalletId: direct },
        "earn.deposit"
      )
    ).toBeNull();
    await expect(
      assertSynchronousCustodyWallet(env, { ...scope, custodyWalletId: walletId })
    ).rejects.toMatchObject({ details: { reason: "async_custody_required" } });
    await expect(
      targets.signer<"earn">({ ...scope, custodyWalletId: walletId }, "earn.deposit")
    ).rejects.toThrow(/approval/);
    const { handle } = await setup(walletId);
    const binding = await handle.prepare();
    expect(binding.privyOwnerId).toBe("reviewers");
    await getDb(env).execute("UPDATE custody_wallets SET privy_owner_id='replaced' WHERE id=?", [
      walletId,
    ]);
    await expect(
      handle.create(
        binding,
        "catx_00000000-0000-0000-0000-000000000000",
        transaction(),
        new Date(Date.now() + 60000),
        async () => {}
      )
    ).rejects.toThrow();
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("persists the Privy approval inbox and intent on the Earn operation", async () => {
    const operations = createOperationsRepository(getDb(env));
    const operationScope = { ...scope, environment: "sandbox" as const };
    const { record } = await operations.createOrReplay({
      ...operationScope,
      source: { walletId },
      intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
      principal,
      requestKey: "privy-inbox",
      fingerprint: "action",
      prepared: {
        nextAction: { type: "submit" },
        terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
        buildRef: { kind: "earn.strategy_transaction", id: "build" },
      },
    });
    const claim = await operations.claimAction(
      operationScope,
      record.operation.id,
      record.operation
    );
    await operations.requestExecution(operationScope, claim);
    const input = await setup(walletId);
    providerFetch.mockImplementation(async (...args) => {
      const req = new Request(...args);
      expect(safeProxyRequest(req)?.path).toBe("/v1/intents/wallets/quorum/rpc");
      const { sdp_owner_id, sdp_address, ...body } = await req.json();
      expect(sdp_owner_id).toBe("reviewers");
      expect(sdp_address).toBe(WALLET.address);
      return fromProvider({
        intent_id: "intent_earn",
        intent_type: "RPC",
        resource_id: "quorum",
        status: "pending",
        request_details: { method: "POST", body },
      });
    });
    await advanceAsyncOperation({
      env,
      scope: operationScope,
      claim,
      handle: input.handle,
      unsignedTransaction: getBase64EncodedWireTransaction(input.transaction),
      approvalDeadline: () => input.approvalDeadline,
      recordedRefusal: null,
      admit: async () => ({ allowed: true }),
      reserve: async () => {},
      settle: async () => {
        throw new Error("Approval is still pending");
      },
      finish: (tx, row) => finishAsyncEarnExecution(tx, operationScope, claim, row),
      refuse: () => null,
    });
    expect((await operations.get(operationScope, claim.operation.id))?.operation).toMatchObject({
      status: "awaiting_signature",
      nextAction: {
        type: "sign_in_provider",
        provider: "privy",
        providerTransactionId: "intent_earn",
        handoffUrl: "https://dashboard.privy.io/apps?page=approvals",
      },
    });
  });

  it.each(["approved", "lost-response", "rejected", "changed-instruction"])(
    "recovers one Privy RPC intent through receipt verification (%s)",
    async (outcome) => {
      const input = await setup(walletId);
      const sent: string[] = [];
      const signed = await signedExecution(
        outcome === "changed-instruction" ? { nonce: false, memo: "different" } : { nonce: false }
      );
      const wire = getBase64EncodedWireTransaction(signed);
      const hash = getSignatureFromTransaction(signed);
      let status: PrivyIntentStatus = "pending";
      let terms: ReturnType<typeof privyProgramCallSchema.parse>;
      const intent = () => {
        const request = {
          intent_id: "intent_earn",
          intent_type: "RPC",
          resource_id: "quorum",
          status,
          request_details: { method: "POST", body: terms },
        };
        if (status !== "executed") return request;
        return {
          ...request,
          action_result: {
            status_code: 200,
            response_body: {
              method: "signAndSendTransaction",
              data: { caip2: terms.caip2, hash, reference_id: terms.reference_id },
            },
          },
        };
      };
      providerFetch.mockImplementation(async (...args) => {
        const req = new Request(...args);
        const parsed = safeProxyRequest(req);
        if (!parsed) return rpcFetch(...args);
        sent.push(parsed.path);
        expect(parsed.provider).toBe("privy");
        if (parsed.path === "/v1/intents/wallets/quorum/rpc") {
          const { sdp_owner_id, sdp_address, ...body } = await req.json();
          expect(sdp_address).toBe(WALLET.address);
          expect(sdp_owner_id).toBe("reviewers");
          terms = privyProgramCallSchema.parse(body);
          expect(terms.params.transaction).toBe(getBase64EncodedWireTransaction(input.transaction));
          if (outcome === "lost-response") throw new Error("response lost");
          return fromProvider(intent());
        }
        if (parsed.path === "/v1/intents?intent_type=RPC&resource_id=quorum")
          return fromProvider({ data: [intent()] });
        if (parsed.path === "/v1/intents/intent_earn") return fromProvider(intent());
        throw new Error("Unexpected provider call");
      });
      const advance = () => advanceAsyncCustodyTransaction(input);
      if (outcome === "lost-response") {
        await expect(advance()).rejects.toThrow();
        expect((await input.repository.get(input.externalId))?.status).toBe("dispatching");
      }
      const pending = await advance();
      expect(pending).toMatchObject({ status: "pending", provider_transaction_id: "intent_earn" });
      status = outcome === "rejected" ? "rejected" : "executed";
      const end = await advance();
      expect(sent.filter((path) => path.endsWith("/rpc"))).toHaveLength(1);
      expect(sent.at(-1)).toBe("/v1/intents/intent_earn");
      if (outcome === "rejected") {
        expect(end.status).toBe("cancelled");
        return;
      }
      expect(end).toMatchObject({
        status: "completed",
        signature: hash,
        verification_status: "unverified",
      });
      answerFinalizedReceipt(wire, []);
      rpc.answer("getBlock", {
        blockHeight: 40,
        blockTime: 1,
        parentSlot: 49,
        blockhash: "11111111111111111111111111111111",
        previousBlockhash: "11111111111111111111111111111111",
      });
      if (outcome === "changed-instruction") {
        await expect(verifiedAsyncTransactionReceipt(env, end)).rejects.toMatchObject({
          code: "CUSTODY_EXECUTION_REFUSED",
        });
      } else {
        expect((await verifiedAsyncTransactionReceipt(env, end)).transaction).toBe(wire);
      }
    }
  );
});
