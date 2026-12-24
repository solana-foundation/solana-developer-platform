import {
  supportsDepositEligibility,
  supportsProviderSettlement,
  supportsVaultProviderOrderWithdraw,
} from "@sdp/earn/capabilities";
import { KoraAdapter } from "@sdp/fee-payment/kora.adapter";
import { FeePaymentError } from "@sdp/fee-payment/port";
import { runInClusterScope } from "@sdp/rpc/scope";
import {
  buildTransactionMessage,
  type SdpTransactionVersion,
} from "@sdp/solana/transaction-message";
import {
  EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS,
  EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  type EarnVaultWithdrawalRequestStatus,
} from "@sdp/types/earn";
import { EARN_WITHDRAWAL_ROUTES } from "@sdp/types/earn-withdrawal-routes";
import type { Operation, OperationProposalBinding, SubmitOperation } from "@sdp/types/operations";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import {
  address,
  blockhash,
  compileTransaction,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
} from "@solana/kit";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import {
  type CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import * as earnRepositories from "@/db/repositories/earn.repository.postgres";
import * as movementRepositories from "@/db/repositories/earn-movements.repository";
import * as networkFees from "@/db/repositories/earn-network-fees.repository";
import type {
  EarnVaultWithdrawalRequestReadRow,
  EarnVaultWithdrawalRequestRow,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import * as withdrawalRepositories from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import type { OperationClaim, OperationScope } from "@/db/repositories/operations.repository";
import {
  AppError,
  badRequest,
  conflict,
  custodyPolicyRefused,
  forbidden,
  providerUnavailable,
  serviceUnavailable,
  vaultExposureCapExceeded,
} from "@/lib/errors";
import * as moneyAdmission from "@/lib/money-admission";
import * as idempotency from "@/middleware/idempotency";
import * as depositAdmission from "@/routes/earn/handlers/admission";
import * as catalogue from "@/routes/earn/strategy-catalogue";
import { getLogger } from "@/runtime/logger";
import type {
  CustodyTransactionProposer,
  TransactionProposalObservation,
} from "@/services/custody/signing/admitted-transaction-proposer";
import {
  ProposalAdmissionRefusedError,
  ProposalNotSentError,
} from "@/services/custody/signing/admitted-transfer-proposer";
import {
  asyncTransactionFingerprint,
  type CustodyAsyncTransactionHandle,
} from "@/services/custody/signing/async-transaction-execution";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import * as executionAudit from "@/services/operation-execution-audit.service";
import * as operationServices from "@/services/operations.service";
import { enableCorroboratingTestRpc, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { spyOnCustodyTransactionHandle } from "@/test/helpers/custody-runtime-targets";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import type { Env } from "@/types/env";
import * as providerEligibility from "./deposit-eligibility";
import * as executionRegistry from "./execution-registry";
import { resolveEarnExecutionClient } from "./execution-registry";
import {
  createOperationObservationRpc,
  type OperationObservationRpc,
} from "./operation-observation-rpc";
import * as builds from "./strategy-operation-build.service";
import {
  advanceEarnOperation,
  projectEarnOperation,
  submitEarnOperation,
} from "./strategy-operations.service";
import type { PreparedStrategySigningTarget } from "./strategy-transactions.service";
import * as strategyTransactions from "./strategy-transactions.service";
import { createVaultDeadline } from "./vault-deadline";

const { MoneyMovementRefusedError } = moneyAdmission;
type OperationBuild = Awaited<ReturnType<typeof builds.resolveEarnOperationBuild>>;

const scope: OperationScope = {
  organizationId: "org",
  projectId: "project",
  environment: "sandbox",
};
const scoped = <T>(work: () => T): T =>
  runInClusterScope({ projectId: scope.projectId, environment: scope.environment }, work);
let keyPair: CryptoKeyPair;
let owner: string;
let signed: string;
let transactionSignature: string;
let target: PreparedStrategySigningTarget;
let claim: OperationClaim;
let mocks: ReturnType<typeof spyOnCollaborators>;

/**
 * Real collaborators with spies on exactly what the worker reaches: the shared service and
 * repository instances, the module seams it calls, and the injected observation reads.
 */
function spyOnCollaborators() {
  const operations = operationServices.createOperationsService(env);
  vi.spyOn(operationServices, "createOperationsService").mockReturnValue(operations);
  const strategies = earnRepositories.createPostgresEarnRepository(getDb(env));
  vi.spyOn(earnRepositories, "createPostgresEarnRepository").mockReturnValue(strategies);
  const requests = withdrawalRepositories.createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  );
  vi.spyOn(
    withdrawalRepositories,
    "createPostgresEarnVaultWithdrawalRequestsRepository"
  ).mockReturnValue(requests);
  const ledger = movementRepositories.createPostgresEarnMovementsRepository(getDb(env));
  vi.spyOn(movementRepositories, "createPostgresEarnMovementsRepository").mockReturnValue(ledger);
  return {
    build: vi.spyOn(builds, "resolveEarnOperationBuild"),
    eligibility: vi.spyOn(providerEligibility, "assertVaultDepositEligible"),
    resolveClient: vi.spyOn(executionRegistry, "resolveEarnExecutionClient"),
    submit: vi.fn<OperationBuild["submit"]>(),
    claim: vi.spyOn(operations, "claimSubmission"),
    transition: vi.spyOn(operations, "transition"),
    recordSigned: vi.spyOn(operations, "recordSignedAttempt"),
    recordBinding: vi.spyOn(operations, "recordProposalBinding"),
    dispatch: vi.spyOn(operations, "markDispatchStarted"),
    restrict: vi.spyOn(operations.repository, "restrictToObservation"),
    release: vi.spyOn(operations.repository, "release"),
    request: vi.spyOn(executionAudit, "acceptOperationExecution"),
    committed: vi.spyOn(idempotency, "markIdempotencyCommitted"),
    sign: vi.spyOn(strategyTransactions, "signPreparedStrategyTransaction"),
    sponsor: vi.spyOn(strategyTransactions, "sponsorPreparedStrategyTransaction"),
    transactionHandle: spyOnCustodyTransactionHandle(),
    strategy: vi.mocked(vi.spyOn(strategies, "getStrategyById"), { partial: true }),
    shelf: vi.spyOn(catalogue, "isStrategyRowOnShelf"),
    depositAdmission: vi.spyOn(depositAdmission, "assertRecordedStrategyDepositAdmitted"),
    moneyAdmission: vi.spyOn(moneyAdmission, "assertMoneyStartAdmitted"),
    withdrawal: vi.mocked(vi.spyOn(requests, "getById"), { partial: true }),
    supersedingRelease: vi.spyOn(requests, "findSupersedingRedemptionRelease"),
    movement: vi.mocked(vi.spyOn(ledger, "getMovementById"), { partial: true }),
    position: vi.mocked(vi.spyOn(ledger, "getPositionById"), { partial: true }),
    prepareProposal: vi.fn<CustodyTransactionProposer["prepare"]>(),
    propose: vi.fn<CustodyTransactionProposer["propose"]>(),
    readProposal: vi.fn<CustodyTransactionProposer["read"]>(),
    admitProposal: vi.fn<CustodyTransactionProposer["admit"]>(),
    cancelProposal: vi.fn<CustodyTransactionProposer["cancel"]>(),
    height: vi.fn<OperationObservationRpc["confirmedHeight"]>(),
    signatureStatus: vi.fn<OperationObservationRpc["hasSignature"]>(),
    unsent: vi.fn<OperationObservationRpc["unsentVerdict"]>(),
  };
}

function observations(): OperationObservationRpc {
  return {
    confirmedHeight: mocks.height,
    hasSignature: mocks.signatureStatus,
    unsentVerdict: mocks.unsent,
  };
}

const advance = () => scoped(() => advanceEarnOperation(env, scope, claim, observations()));

/** Submit through a real route, so the handler gets the request context it runs with. */
async function submit(input: SubmitOperation): Promise<Operation> {
  let outcome: PromiseSettledResult<Operation> | undefined;
  const app = new Hono<{ Bindings: Env }>().post("/", async (c) => {
    [outcome] = await Promise.allSettled([submitEarnOperation(env, scope, "operation", input, c)]);
    return c.body(null, 204);
  });
  await scoped(() => app.request("/", { method: "POST" }, env));
  if (outcome === undefined) throw new Error("The submission route did not run");
  if (outcome.status === "rejected") throw outcome.reason;
  return outcome.value;
}

const PROPOSAL_STATUS = {
  pending: "PENDING_SIGNATURE",
  executing: "CANCELLING",
  signed: "SIGNED",
  failed: "REJECTED",
  cancelled: "CANCELLED",
} as const satisfies Record<TransactionProposalObservation["phase"], string>;

function proposal(
  phase: TransactionProposalObservation["phase"],
  signedTransaction: string | null
): TransactionProposalObservation {
  return {
    providerTransactionId: "proposal",
    status: PROPOSAL_STATUS[phase],
    phase,
    signedTransaction,
  };
}

function operation(): Operation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "prepared",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { walletId: "wallet" },
      amount: { mint: "mint", value: "10" },
    },
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: { kind: "earn.strategy_transaction", id: "build" },
    resourceRef: null,
    canCancel: false,
    result: null,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  };
}

async function transaction(message: string, version: SdpTransactionVersion = 0) {
  const compiled = compileTransaction(
    buildTransactionMessage({
      feePayer: address(owner),
      lifetime: {
        blockhash: blockhash("11111111111111111111111111111111"),
        lastValidBlockHeight: 100n,
      },
      instructions: [
        {
          programAddress: MEMO_PROGRAM_ADDRESS,
          accounts: [],
          data: new TextEncoder().encode(message),
        },
      ],
      version,
    })
  );
  const authorized = await partiallySignTransaction([keyPair], compiled);
  return {
    unsigned: Buffer.from(getTransactionEncoder().encode(compiled)).toString("base64"),
    signed: Buffer.from(getTransactionEncoder().encode(authorized)).toString("base64"),
    signature: getSignatureFromTransaction(authorized),
  };
}

const body = (): SubmitOperation => ({
  actionId: claim.operation.actionId,
  version: claim.operation.version,
});

function custodyBuild(currentRelease: boolean): OperationBuild {
  return {
    target,
    transactionScope: { ...scope, custodyWalletId: "wallet" },
    submit: mocks.submit,
    currentRelease,
  };
}

function useExistingProposal() {
  const binding: OperationProposalBinding = {
    provider: "fireblocks",
    externalId: "attempt",
    connectionId: "connection",
    accountFingerprint: "fingerprint",
    vaultAccountId: "account",
    assetId: "SOL_TEST",
    sourceAddress: owner,
  };
  claim.attempt.proposalBinding = binding;
  claim.attempt.dispatchStartedAt = "2026-11-18T00:00:00.000Z";
  claim.recoveryRequired = true;
  mocks.transactionHandle.mockResolvedValue({
    kind: "transaction_proposer",
    proposer: {
      provider: "fireblocks",
      address: owner,
      prepare: mocks.prepareProposal,
      propose: mocks.propose,
      read: mocks.readProposal,
      admit: mocks.admitProposal,
      cancel: mocks.cancelProposal,
    },
  });
  return binding;
}

beforeEach(async () => {
  mocks = spyOnCollaborators();
  vi.spyOn(CustodyRuntimeTargets.prototype, "asyncTransactionHandle").mockResolvedValue(null);
  keyPair = await generateKeyPair();
  owner = await getAddressFromPublicKey(keyPair.publicKey);
  const built = await transaction("reviewed deposit");
  signed = built.signed;
  transactionSignature = built.signature;
  target = {
    id: "build",
    owner_address: owner,
    provider: "veda",
    vault_address: "vault",
    unsigned_transaction: built.unsigned,
    fee_payer: null,
    fee_mode: "wallet",
    last_valid_block_height: "100",
    movement: "earn.deposit",
    swapLeg: false,
  };
  claim = {
    operation: operation(),
    token: "claim",
    fence: 1,
    purpose: "execute",
    recoveryRequired: false,
    firstExecutionClaim: false,
    attempt: {
      id: "attempt",
      operationId: "operation",
      actionId: "action",
      version: 1,
      principal: { kind: "member", userId: "member" },
      buildRef: { kind: "earn.strategy_transaction", id: "build" },
      signedTransaction: null,
      signature: null,
      lastValidBlockHeight: null,
      executionLane: "sync",
      executionRefusal: null,
      dispatchStartedAt: null,
      executionRequestedAt: null,
      auditIntentId: null,
      observationOnly: false,
      proposalBinding: null,
      resourceRef: null,
    },
  };
  mocks.claim.mockImplementation(async () => claim);
  mocks.build.mockImplementation(async () => custodyBuild(false));
  mocks.transition.mockImplementation(async (_scope, current, update) => ({
    ...current.operation,
    ...update,
  }));
  mocks.recordSigned.mockImplementation(async (_scope, current, record) => ({
    ...current.attempt,
    ...record,
  }));
  mocks.recordBinding.mockImplementation(async (_scope, current, proposalBinding) => ({
    ...current.attempt,
    proposalBinding,
  }));
  mocks.dispatch.mockResolvedValue(true);
  mocks.restrict.mockImplementation(async (_scope, current) => ({
    ...current.attempt,
    observationOnly: true,
  }));
  mocks.release.mockResolvedValue(true);
  mocks.request.mockResolvedValue(undefined);
  mocks.transactionHandle.mockResolvedValue({ kind: "signer" });
  mocks.height.mockResolvedValue(50n);
  mocks.signatureStatus.mockResolvedValue(false);
  mocks.unsent.mockResolvedValue("pending");
  mocks.strategy.mockResolvedValue({ id: "strategy", environment: "sandbox" });
  mocks.shelf.mockReturnValue(true);
  mocks.depositAdmission.mockResolvedValue(undefined);
  mocks.eligibility.mockResolvedValue(undefined);
  mocks.moneyAdmission.mockResolvedValue(undefined);
  mocks.sign.mockResolvedValue(signed);
  mocks.sponsor.mockImplementation(async (_env, _scope, _built, ownerSigned) => ownerSigned);
  mocks.submit.mockResolvedValue({ kind: "earn.movement", id: "movement" });
  mocks.withdrawal.mockResolvedValue(null);
  mocks.supersedingRelease.mockResolvedValue(null);
  mocks.movement.mockResolvedValue(null);
  mocks.position.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function walletBuild() {
  claim.operation.intent = {
    kind: "earn.deposit",
    strategyId: "strategy",
    source: { ownerAddress: owner },
    amount: { mint: "mint", value: "10" },
  };
  claim.operation.nextAction = {
    type: "sign_transaction",
    transaction: target.unsigned_transaction,
    lastValidBlockHeight: "100",
    expiresAt: null,
  };
  mocks.build.mockImplementation(async () => ({
    target,
    transactionScope: { ...scope, custodyWalletId: null },
    submit: mocks.submit,
    currentRelease: false,
  }));
}

describe("asynchronous operation execution", () => {
  it("keeps a pending approval after consecutive transient recovery and admission failures", async () => {
    claim.operation.error = { code: "SERVICE_UNAVAILABLE", message: "Provider read timed out" };
    const row = pendingAsyncRow();
    const handle = asyncProvider(row);
    mocks.moneyAdmission.mockRejectedValue(new Error("Eligibility unavailable"));
    vi.mocked(handle.read).mockResolvedValue({
      phase: "pending",
      providerId: "provider-id",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "observe").mockResolvedValue(undefined);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: null,
      nextAction: { type: "sign_in_provider" },
    });
    expect(handle.cancel).not.toHaveBeenCalled();
    expect(handle.create).not.toHaveBeenCalled();
  });

  it("interprets legacy acceptance clocks as UTC outside UTC", async () => {
    const handle = asyncProvider(null);
    claim.attempt.executionRequestedAt = "2026-12-10 12:00:00";
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-11T12:00:00.000Z"));
    vi.stubEnv("TZ", "America/Los_Angeles");
    try {
      expect(await advance()).toMatchObject({
        status: "failed",
        error: { code: "CUSTODY_APPROVAL_EXPIRED" },
      });
      expect(handle.prepare).not.toHaveBeenCalled();
      expect(handle.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never replaces a missing ledger row for a previously reserved async attempt", async () => {
    const handle = asyncProvider(null);
    claim.attempt.executionLane = "async";
    claim.attempt.observationOnly = true;
    claim.attempt.executionRequestedAt = new Date().toISOString();
    await expect(advance()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.moneyAdmission).not.toHaveBeenCalled();
    expect(handle.prepare).not.toHaveBeenCalled();
    expect(handle.create).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("rejects an unreadable acceptance time before provider dispatch", async () => {
    const handle = asyncProvider(null);
    claim.attempt.executionRequestedAt = "unreadable";
    await expect(advance()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(handle.prepare).not.toHaveBeenCalled();
    expect(handle.create).not.toHaveBeenCalled();
  });

  function asyncProvider(row: CustodyAsyncTransactionRow | null) {
    if (row !== null) {
      claim.attempt.executionLane = "async";
      claim.attempt.observationOnly = true;
    }
    const handle: CustodyAsyncTransactionHandle = {
      provider: "fireblocks",
      scope: {
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        custodyWalletId: "wallet",
      },
      movement: target.movement,
      address: address(owner),
      prepare: vi.fn(),
      create: vi.fn(),
      read: vi.fn(),
      cancel: vi.fn(),
    };
    vi.mocked(CustodyRuntimeTargets.prototype.asyncTransactionHandle).mockResolvedValue(handle);
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "get").mockResolvedValue(row);
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "claimCancellation").mockImplementation(
      async (current) => ({
        ...current,
        cancel_state: "requested",
        cancel_attempt: current.cancel_attempt + 1,
        cancel_requested_at: new Date(),
      })
    );
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "recordCancellation").mockResolvedValue(
      undefined
    );
    return handle;
  }

  function pendingAsyncRow(): CustodyAsyncTransactionRow {
    return {
      id: "catx_test",
      organization_id: scope.organizationId,
      project_id: scope.projectId,
      environment: scope.environment,
      custody_wallet_id: "wallet",
      external_id: claim.attempt.id,
      movement: target.movement,
      principal: claim.attempt.principal,
      binding: {
        provider: "fireblocks",
        walletId: "fb_42",
        sourceAddress: owner,
        account: { mode: "managed" },
      },
      unsigned_transaction: target.unsigned_transaction,
      fingerprint: asyncTransactionFingerprint(
        getTransactionDecoder().decode(getBase64Encoder().encode(target.unsigned_transaction))
      ),
      status: "pending",
      provider_transaction_id: "provider-id",
      provider_status: "PENDING_AUTHORIZATION",
      signature: null,
      verification_status: "unverified",
      finalized_context: null,
      cancel_state: "not_requested",
      cancel_attempt: 0,
      cancel_requested_at: null,
      verified_transaction: null,
      executed_block_height: null,
      resolved_lookup_accounts: {},
      error: null,
      version: 1,
      approval_deadline: new Date(Date.now() + 60_000),
      created_at: new Date(claim.operation.createdAt),
      updated_at: new Date(claim.operation.updatedAt),
    };
  }

  it("observes an old Managed signed attempt without opening another execution", async () => {
    const handle = asyncProvider(null);
    claim.attempt.signedTransaction = signed;
    await advance();
    expect(handle.create).not.toHaveBeenCalled();
    expect(handle.prepare).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.sponsor).not.toHaveBeenCalled();
  });

  it("does not start async custody after a new operation loses authority", async () => {
    claim.attempt.executionRequestedAt = new Date().toISOString();
    const handle = asyncProvider(null);
    mocks.moneyAdmission.mockRejectedValue(forbidden("Permission withdrawn"));
    expect(await advance()).toMatchObject({
      status: "failed",
      error: { code: "SIGNING_REJECTED" },
    });
    expect(handle.prepare).not.toHaveBeenCalled();
    expect(handle.create).not.toHaveBeenCalled();
    expect(handle.read).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.sponsor).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("asks for a fresh review before signing a legacy redemption release", async () => {
    claim.attempt.executionRequestedAt = new Date().toISOString();
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    target.movement = "earn.queued_withdraw_cancel";
    target.release = {
      request_address: "request",
      release_creation_signature: null,
      release_created_at: null,
      release_amount: null,
      intermediate_mint: "mint",
      share_decimals: 6,
      asset_decimals: 6,
    };
    mocks.build.mockImplementation(async () => custodyBuild(true));
    const handle = asyncProvider(null);
    expect(await advance()).toMatchObject({
      status: "failed",
      error: {
        code: "SIGNING_REJECTED",
        message:
          "The pending withdrawal changed after this cancellation was reviewed. If it's still pending, cancel it again.",
      },
    });
    expect(handle.prepare).not.toHaveBeenCalled();
    expect(handle.create).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps the original async deposit refusal while observing and cancelling a pending request", async () => {
    const refusal = { code: "DEPOSIT_REFUSED", message: "Strategy no longer accepts deposits" };
    claim.attempt.executionRefusal = refusal;
    claim.operation.error = { code: "SERVICE_UNAVAILABLE", message: "Provider read timed out" };
    claim.attempt.observationOnly = true;
    const row = pendingAsyncRow();
    const handle = asyncProvider(row);
    vi.mocked(handle.read).mockResolvedValue({
      phase: "pending",
      providerId: "provider-id",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    vi.mocked(handle.cancel).mockResolvedValue(true);
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "observe").mockResolvedValue(undefined);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: refusal,
      nextAction: { type: "wait" },
    });
    expect(handle.create).not.toHaveBeenCalled();
    expect(handle.cancel).toHaveBeenCalledExactlyOnceWith(row.binding, "provider-id");
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.sponsor).not.toHaveBeenCalled();
  });

  it.each(["standard", "swap"] as const)(
    "closes the %s approval window before the provider sees a stale queued operation",
    async (policy) => {
      const now = Date.now();
      const age = policy === "standard" ? 86_400_000 : 300_000;
      claim.attempt.executionRequestedAt = new Date(now - age).toISOString();
      if (policy === "swap")
        claim.operation.terms.swap = {
          quotedOutput: { mint: "mint", value: "11" },
          depositAmount: { mint: "mint", value: "10" },
        };
      const handle = asyncProvider(null);
      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(await advance()).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "CUSTODY_APPROVAL_EXPIRED" },
      });
      expect(handle.prepare).not.toHaveBeenCalled();
      expect(handle.create).not.toHaveBeenCalled();
      expect(mocks.moneyAdmission).not.toHaveBeenCalled();
    }
  );

  it("checks current permission without repeating deposit eligibility during approval", async () => {
    const handle = asyncProvider(pendingAsyncRow());
    vi.mocked(handle.read).mockResolvedValue(null);
    mocks.depositAdmission.mockRejectedValue(forbidden("Shelf changed"));
    await advance();
    expect(mocks.moneyAdmission).toHaveBeenCalledTimes(1);
    expect(mocks.depositAdmission).not.toHaveBeenCalled();
    expect(mocks.eligibility).not.toHaveBeenCalled();
    expect(handle.cancel).not.toHaveBeenCalled();
  });

  it("requests cancellation on permission loss without re-running deposit admission", async () => {
    const row = pendingAsyncRow();
    const handle = asyncProvider(row);
    mocks.moneyAdmission.mockRejectedValue(forbidden("Permission withdrawn"));
    vi.mocked(handle.read).mockResolvedValue({
      phase: "pending",
      providerId: "provider-id",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "observe").mockResolvedValue(undefined);
    vi.mocked(handle.cancel).mockResolvedValue(true);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: { code: "SIGNING_REJECTED" },
      nextAction: { type: "wait" },
    });
    expect(handle.cancel).toHaveBeenCalledExactlyOnceWith(row.binding, "provider-id");
    expect(mocks.depositAdmission).not.toHaveBeenCalled();
    expect(mocks.eligibility).not.toHaveBeenCalled();
  });

  it.each([1, 300_000])("keeps a missing dispatch open %d ms after the cutoff", async (elapsed) => {
    const row = pendingAsyncRow();
    row.status = "dispatching";
    row.provider_transaction_id = null;
    row.approval_deadline = new Date(Date.now() - elapsed);
    const handle = asyncProvider(row);
    vi.mocked(handle.read).mockResolvedValue(null);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: { code: "CUSTODY_APPROVAL_EXPIRED" },
      nextAction: {
        type: "wait",
        reason:
          elapsed < 300_000
            ? "Waiting for custody provider execution"
            : expect.stringContaining("support"),
      },
    });
    expect(handle.create).not.toHaveBeenCalled();
    expect(handle.cancel).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("withdraws the approval prompt at the stored deadline, even if eligibility is unavailable", async () => {
    claim.operation.error = { code: "SERVICE_UNAVAILABLE", message: "Recovery read timed out" };
    const row = pendingAsyncRow();
    row.approval_deadline = new Date(Date.now() - 1);
    const handle = asyncProvider(row);
    mocks.moneyAdmission.mockRejectedValue(new Error("admission unavailable"));
    vi.mocked(handle.read).mockResolvedValue({
      phase: "pending",
      providerId: "provider-id",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "observe").mockResolvedValue(undefined);
    vi.mocked(handle.cancel).mockResolvedValue(true);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: { code: "CUSTODY_APPROVAL_EXPIRED" },
      nextAction: { type: "wait" },
    });
    expect(handle.cancel).toHaveBeenCalledExactlyOnceWith(row.binding, "provider-id");
    expect(mocks.moneyAdmission).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps an open approval's durable deadline internal until every reader accepts it", async () => {
    const row = pendingAsyncRow();
    const handle = asyncProvider(row);
    vi.mocked(handle.read).mockResolvedValue(null);
    const operation = await advance();
    expect(operation).toMatchObject({
      status: "awaiting_signature",
      error: null,
      nextAction: { type: "sign_in_provider" },
    });
    // Previous releases read `sign_in_provider` with a strict schema that rejects `expiresAt`,
    // so returning the deadline waits for a release whose readers all accept it.
    expect(operation.nextAction).not.toHaveProperty("expiresAt");
    expect(handle.cancel).not.toHaveBeenCalled();
  });

  it("cancels a pending async request without inventing an authority refusal", async () => {
    claim.operation.error = { code: "SERVICE_UNAVAILABLE", message: "Recovery read timed out" };
    claim.operation.cancelRequestedAt = claim.operation.updatedAt;
    const row = pendingAsyncRow();
    const handle = asyncProvider(row);
    vi.mocked(handle.read).mockResolvedValue({
      phase: "pending",
      providerId: "provider-id",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    vi.mocked(handle.cancel).mockResolvedValue(true);
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "observe").mockResolvedValue(undefined);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: null,
      nextAction: { type: "wait" },
    });
    expect(handle.create).not.toHaveBeenCalled();
    expect(handle.cancel).toHaveBeenCalledExactlyOnceWith(row.binding, "provider-id");
    expect(mocks.moneyAdmission).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("ends a reservation cap refusal before the provider can accept it", async () => {
    claim.attempt.executionRequestedAt = new Date().toISOString();
    const handle = asyncProvider(null);
    vi.spyOn(CustodyAsyncTransactionsRepository.prototype, "prepare").mockRejectedValue(
      new AppError("VAULT_EXPOSURE_CAP", "Vault cap reached")
    );
    expect(await advance()).toMatchObject({ status: "failed", error: { code: "DEPOSIT_REFUSED" } });
    expect(handle.create).not.toHaveBeenCalled();
  });

  it("observes a pending request through an eligibility outage", async () => {
    const row = pendingAsyncRow();
    const handle = asyncProvider(row);
    mocks.moneyAdmission.mockRejectedValue(new Error("Eligibility unavailable"));
    vi.mocked(handle.read).mockResolvedValue(null);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "sign_in_provider" },
    });
    expect(handle.read).toHaveBeenCalled();
    expect(handle.create).not.toHaveBeenCalled();
  });

  describe("finalized withdrawal evidence", () => {
    const rpc = installClusterRpcStub();

    function cachedWithdrawal(
      mechanism: EarnVaultWithdrawalRequestRow["mechanism"],
      currentRelease: boolean,
      blockTime: string | null
    ) {
      claim.operation.kind = "earn.withdraw";
      claim.operation.intent = {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
      };
      target.movement = currentRelease
        ? "earn.queued_withdraw_cancel"
        : "earn.queued_withdraw_request";
      target.mechanism = mechanism;
      mocks.build.mockImplementation(async () => custodyBuild(currentRelease));
      asyncProvider({
        ...pendingAsyncRow(),
        status: "completed",
        signature: transactionSignature,
        verification_status: "verified",
        verified_transaction: signed,
        executed_block_height: "40",
        finalized_context: { corroborated: true, slot: "50", blockTime, feeLamports: "5000" },
      });
    }

    it.each([
      { currentRelease: false, blockTime: null, missing: "request timestamp" },
      { currentRelease: true, blockTime: "1", missing: "release events" },
    ])(
      "rechecks an operator redemption missing its $missing before settlement",
      async ({ currentRelease, blockTime }) => {
        enableCorroboratingTestRpc();
        cachedWithdrawal("operator_redemption", currentRelease, blockTime);
        rpc.answer("getTransaction", { slot: 50, meta: null, transaction: [signed, "base64"] });
        await expect(advance()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
        expect(rpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(2);
        expect(mocks.recordSigned).not.toHaveBeenCalled();
        expect(mocks.submit).not.toHaveBeenCalled();
      }
    );

    it.each([
      { mechanism: "solver_queue", blockTime: null },
      { mechanism: "operator_redemption", blockTime: "1" },
    ] as const)(
      "reuses sufficient $mechanism request evidence without a chain read",
      async ({ mechanism, blockTime }) => {
        cachedWithdrawal(mechanism, false, blockTime);
        const recordFee = vi.spyOn(networkFees, "insertNetworkFee").mockResolvedValue(1);
        mocks.submit.mockResolvedValue({ kind: "earn.withdrawal_request", id: target.id });
        expect(await advance()).toMatchObject({ status: "submitted" });
        expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, false, claim.attempt.id);
        expect(recordFee).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
          attemptId: claim.attempt.id,
          organizationId: scope.organizationId,
          lamports: "5000",
          feePayer: owner,
          blockTime,
        });
        expect(rpc.calls).toHaveLength(0);
      }
    );
  });

  it.each([
    { code: "CUSTODY_APPROVAL_EXPIRED", status: "submitted" },
    { code: "SERVICE_UNAVAILABLE", status: "submitted" },
    { code: "CUSTODY_EXECUTION_REFUSED", status: "settling" },
  ] as const)(
    "records a finalized current-release receipt without carrying a stale $code error",
    async ({ code, status }) => {
      if (code === "CUSTODY_EXECUTION_REFUSED") claim.operation.status = "settling";
      claim.operation.error = { code, message: "Earlier recovery error" };
      mocks.moneyAdmission.mockRejectedValue(new Error("Eligibility unavailable"));
      target.movement = "earn.queued_withdraw_cancel";
      claim.operation.kind = "earn.withdraw";
      claim.operation.intent = {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
      };
      mocks.build.mockImplementation(async () => custodyBuild(true));
      const row: CustodyAsyncTransactionRow = {
        ...pendingAsyncRow(),
        status: "completed",
        approval_deadline: new Date(Date.now() - 1),
        signature: transactionSignature,
        verification_status: "verified",
        verified_transaction: signed,
        executed_block_height: "40",
        finalized_context: {
          corroborated: true,
          slot: "50",
          blockTime: "1",
          logs: ["provider event"],
        },
      };
      asyncProvider(row);
      const recordFee = vi.spyOn(networkFees, "insertNetworkFee").mockResolvedValue(1);
      mocks.submit.mockResolvedValue({ kind: "earn.redemption_release", id: target.id });
      expect(await advance()).toMatchObject({
        status,
        error: null,
        resourceRef: { kind: "earn.redemption_release", id: target.id },
      });
      expect(mocks.recordSigned).toHaveBeenCalledExactlyOnceWith(scope, claim, {
        signedTransaction: signed,
        signature: transactionSignature,
        lastValidBlockHeight: target.last_valid_block_height,
      });
      expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, false, claim.attempt.id);
      // A receipt verified before the fee was kept leaves it unknown.
      expect(recordFee).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.sponsor).not.toHaveBeenCalled();
    }
  );

  it("keeps the historical request fenced pending review of a disputed release", async () => {
    const fatal = vi.spyOn(getLogger(), "fatal").mockImplementation(() => {});
    target.movement = "earn.queued_withdraw_cancel";
    target.mechanism = "operator_redemption";
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    mocks.build.mockImplementation(async () => custodyBuild(true));
    asyncProvider({
      ...pendingAsyncRow(),
      status: "completed",
      signature: transactionSignature,
      verification_status: "refused",
      verified_transaction: null,
      executed_block_height: null,
    });
    claim.operation = await advance();
    expect(claim.operation).toMatchObject({
      status: "settling",
      resourceRef: null,
      error: { code: "CUSTODY_EXECUTION_REFUSED" },
      nextAction: { type: "wait", reason: expect.stringContaining("Contact support") },
    });
    expect(await advance()).toEqual(claim.operation);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(fatal).toHaveBeenCalledTimes(1);
  });

  it("alerts when a refused execution lands after cancellation was requested", async () => {
    const fatal = vi.spyOn(getLogger(), "fatal").mockImplementation(() => {});
    claim.attempt.executionRefusal = { code: "SIGNING_REJECTED", message: "Access withdrawn" };
    claim.operation.error = { code: "SERVICE_UNAVAILABLE", message: "Provider read timed out" };
    claim.operation.cancelRequestedAt = claim.operation.updatedAt;
    asyncProvider({
      ...pendingAsyncRow(),
      status: "completed",
      signature: transactionSignature,
      verification_status: "verified",
      verified_transaction: signed,
      executed_block_height: "40",
      finalized_context: { corroborated: true, slot: "50", blockTime: "1" },
    });
    mocks.submit.mockResolvedValue({ kind: "earn.movement", id: "movement" });
    expect(await advance()).toMatchObject({
      status: "submitted",
      error: { code: "SIGNING_REJECTED" },
    });
    expect(fatal).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_custody_async_committed_after_refusal",
        execution_id: "catx_test",
      })
    );
  });

  it("acknowledges a custody action without resolving a signer, proposal or broadcast", async () => {
    expect(await submit(body())).toMatchObject({
      status: "queued",
      nextAction: { type: "wait" },
      result: null,
    });
    expect(mocks.request).toHaveBeenCalledWith(expect.anything(), scope, claim, undefined);
    expect(mocks.committed).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.committed.mock.invocationCallOrder[0] ?? 0
    );
    expect(mocks.committed.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.transition.mock.invocationCallOrder[0] ?? 0
    );
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(scope, claim);
  });

  it("reports a custody deposit its strategy stopped admitting as DEPOSIT_REFUSED", async () => {
    mocks.depositAdmission.mockRejectedValue(
      forbidden("Vault deposits are paused for this strategy")
    );
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "DEPOSIT_REFUSED", message: "Vault deposits are paused for this strategy" },
    });
    expect(mocks.restrict).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ code: "DEPOSIT_REFUSED" })
    );
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it.each(["pending", "expired", "landed"] as const)(
    "observes a capped deposit until its signed bytes are %s without retrying admission",
    async (verdict) => {
      walletBuild();
      claim.attempt.signedTransaction = signed;
      claim.attempt.signature = transactionSignature;
      claim.attempt.lastValidBlockHeight = target.last_valid_block_height;
      const refusal = vaultExposureCapExceeded(target.vault_address);
      mocks.submit.mockRejectedValueOnce(refusal);

      claim.operation = await advance();
      expect(claim.operation).toMatchObject({
        status: "awaiting_signature",
        nextAction: { type: "wait" },
        error: { code: "DEPOSIT_REFUSED", message: refusal.message },
      });
      expect(mocks.restrict).toHaveBeenCalledWith(
        scope,
        claim,
        expect.objectContaining({ code: "DEPOSIT_REFUSED" })
      );
      expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, true);
      claim.attempt.observationOnly = true;
      mocks.signatureStatus.mockResolvedValue(verdict === "landed");
      mocks.unsent.mockResolvedValue(verdict === "expired" ? "expired" : "pending");

      const result = await advance();
      if (verdict === "landed") {
        expect(result).toMatchObject({
          status: "submitted",
          error: null,
          resourceRef: { kind: "earn.movement", id: "movement" },
        });
        expect(mocks.submit).toHaveBeenLastCalledWith(signed, false);
      } else {
        expect(result).toMatchObject({
          status: verdict === "expired" ? "failed" : "awaiting_signature",
          error: { code: "DEPOSIT_REFUSED", message: refusal.message },
        });
        expect(mocks.submit).toHaveBeenCalledTimes(1);
      }
      expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    }
  );

  it("keeps a custody deposit's withdrawn permission as SIGNING_REJECTED", async () => {
    mocks.moneyAdmission.mockRejectedValue(
      new MoneyMovementRefusedError("action_not_held", "earn.execute")
    );
    expect(await advance()).toMatchObject({
      status: "failed",
      error: { code: "SIGNING_REJECTED", message: "Permission was withdrawn before signing" },
    });
    expect(mocks.depositAdmission).not.toHaveBeenCalled();
  });

  it("verifies and durably records owner-signed bytes before acknowledging queued work", async () => {
    walletBuild();
    expect(await submit({ ...body(), signedTransaction: signed })).toMatchObject({
      status: "queued",
      result: null,
    });
    expect(mocks.request).toHaveBeenCalledWith(expect.anything(), scope, claim, {
      stage: "fully_signed",
      signedTransaction: signed,
      signature: transactionSignature,
      lastValidBlockHeight: "100",
    });
    // The acceptance transaction, not an earlier write, owns signed outbox bytes.
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps acceptance committed when the later response transition fails", async () => {
    mocks.transition.mockRejectedValue(serviceUnavailable("Response transition unavailable"));
    await expect(submit(body())).rejects.toThrow("Response transition unavailable");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.committed).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledWith(scope, claim);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("rejects a genuine owner signature over forged bytes before requesting execution", async () => {
    walletBuild();
    const forged = await transaction("different unreviewed deposit");
    await expect(submit({ ...body(), signedTransaction: forged.signed })).rejects.toThrow(
      "does not match the built transaction"
    );
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.committed).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(scope, claim);
  });

  it("rejects a changed owner-signed replay even after the original bytes were retained", async () => {
    walletBuild();
    claim.attempt.signedTransaction = signed;
    claim.recoveryRequired = true;
    const forged = await transaction("changed replay after acceptance");
    await expect(submit({ ...body(), signedTransaction: forged.signed })).rejects.toThrow(
      "does not match the built transaction"
    );
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("passes a verified exact signed replay through atomic acceptance", async () => {
    walletBuild();
    claim.attempt.signedTransaction = signed;
    claim.recoveryRequired = true;
    await submit({ ...body(), signedTransaction: signed });
    expect(mocks.request).toHaveBeenCalledWith(expect.anything(), scope, claim, {
      stage: "fully_signed",
      signedTransaction: signed,
      signature: transactionSignature,
      lastValidBlockHeight: "100",
    });
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("refuses caller-supplied signed bytes on custody actions during recovery", async () => {
    claim.attempt.signedTransaction = signed;
    claim.recoveryRequired = true;
    await expect(submit({ ...body(), signedTransaction: signed })).rejects.toThrow(
      "Custody transactions are signed through their configured provider"
    );
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("lets the worker sign only after acceptance and persists its bytes before submission", async () => {
    expect(await advance()).toMatchObject({
      status: "submitted",
      resourceRef: { kind: "earn.movement", id: "movement" },
    });
    expect(mocks.sign).toHaveBeenCalledTimes(1);
    expect(mocks.recordSigned).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ signedTransaction: signed, signature: transactionSignature })
    );
    expect(mocks.recordSigned.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.submit.mock.invocationCallOrder[0] ?? 0
    );
    expect(mocks.submit).toHaveBeenCalledWith(signed, true);
  });

  it("persists a signed v1 transaction larger than any v0 one before submission", async () => {
    const large = await transaction("x".repeat(3_000), 1);
    expect(large.signed.length).toBeGreaterThan(1_700);
    target.unsigned_transaction = large.unsigned;
    mocks.sign.mockResolvedValue(large.signed);
    // The service's own input check runs; only the database write is stubbed.
    mocks.recordSigned.mockRestore();
    const persisted = vi
      .spyOn(operationServices.createOperationsService(env).repository, "recordSignedAttempt")
      .mockImplementation(async (_scope, current, record) => ({ ...current.attempt, ...record }));

    expect(await advance()).toMatchObject({ status: "submitted" });
    expect(persisted).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ signedTransaction: large.signed })
    );
    expect(mocks.submit).toHaveBeenCalledWith(large.signed, true);
  });
});

describe("custody proposal recovery", () => {
  it.each([false, true])(
    "fails an unsigned expired action before requesting signing (async=%s)",
    async (asyncSigning) => {
      if (asyncSigning) {
        useExistingProposal();
        claim.attempt.proposalBinding = null;
        claim.attempt.dispatchStartedAt = null;
      }
      mocks.height.mockResolvedValue(101n);
      expect(await advance()).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "TRANSACTION_EXPIRED" },
      });
      expect(mocks.prepareProposal).not.toHaveBeenCalled();
      expect(mocks.propose).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it("fails an expired incomplete sponsored signature without offering refresh", async () => {
    useExistingProposal();
    target.fee_mode = "sponsored";
    mocks.height.mockResolvedValue(101n);
    mocks.readProposal.mockResolvedValue(proposal("signed", signed));
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "TRANSACTION_EXPIRED" },
    });
    expect(mocks.sponsor).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("waits for wallet-provider signing and broadcasts its signature without another submission", async () => {
    const binding = useExistingProposal();
    claim.operation.status = "queued";
    claim.attempt.executionRequestedAt = "2026-11-18T00:00:00.000Z";
    mocks.readProposal.mockResolvedValueOnce(proposal("pending", null));
    const pending = await advance();
    expect(pending).toMatchObject({
      status: "awaiting_signature",
      nextAction: {
        type: "sign_in_provider",
        provider: "fireblocks",
        providerTransactionId: "proposal",
        instructions: "Sign this transaction with your wallet provider",
      },
      error: null,
    });
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    claim.operation = pending;
    mocks.readProposal.mockResolvedValueOnce(proposal("signed", signed));
    const submitted = await advance();
    expect(submitted).toMatchObject({
      status: "submitted",
      resourceRef: { kind: "earn.movement", id: "movement" },
      nextAction: { type: "wait" },
    });
    expect(mocks.readProposal).toHaveBeenCalledTimes(2);
    expect(mocks.readProposal).toHaveBeenLastCalledWith({
      binding,
      unsignedTransaction: target.unsigned_transaction,
    });
    expect(mocks.recordSigned).toHaveBeenCalledOnce();
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, true);
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("keeps WisdomTree custody signing and issuer settlement as separate waits", async () => {
    const client = resolveEarnExecutionClient(env, "wisdomtree", createVaultDeadline());
    if (client === null) throw new Error("Expected the registered WisdomTree adapter");
    expect(supportsVaultProviderOrderWithdraw(client)).toBe(true);
    expect(supportsProviderSettlement(client)).toBe(true);
    const fund = WISDOMTREE_FUNDS[0];
    if (fund === undefined) throw new Error("Expected a registered WisdomTree fund");
    target.provider = "wisdomtree";
    target.vault_address = fund.mint;
    mocks.resolveClient.mockClear();
    const binding = useExistingProposal();
    claim.operation.status = "queued";
    claim.attempt.executionRequestedAt = "2026-11-18T00:00:00.000Z";
    mocks.strategy.mockResolvedValue({
      id: "strategy",
      environment: scope.environment,
      provider: "wisdomtree",
    });
    mocks.readProposal.mockResolvedValue(proposal("pending", null));
    claim.operation = await advance();
    expect(claim.operation).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "sign_in_provider", provider: "fireblocks" },
    });
    claim.operation = await advance();
    expect(claim.operation.status).toBe("awaiting_signature");
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.eligibility).not.toHaveBeenCalled();
    expect(mocks.resolveClient).not.toHaveBeenCalled();

    mocks.readProposal.mockResolvedValue(proposal("signed", signed));
    claim.operation = await advance();
    expect(claim.operation).toMatchObject({
      status: "submitted",
      resourceRef: { kind: "earn.movement", id: "movement" },
    });
    expect(mocks.readProposal).toHaveBeenLastCalledWith({
      binding,
      unsignedTransaction: target.unsigned_transaction,
    });
    expect(mocks.recordSigned).toHaveBeenCalledOnce();
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, true);
    expect(mocks.recordSigned.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.submit.mock.invocationCallOrder[0]
    );

    expect(mocks.eligibility).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: "wisdomtree" }),
      { env, environment: scope.environment },
      { providerReference: fund.mint, owner }
    );
    expect(mocks.resolveClient).toHaveBeenCalledOnce();

    const opening = {
      environment: scope.environment,
      project_id: scope.projectId,
      provider: "wisdomtree",
      provider_data: {},
      position_id: "position",
      status: "confirmed" as const,
      signature: transactionSignature,
      token_amount_settled: null,
      chain_finalized_at: "2026-11-18T00:01:00.000Z",
      updated_at: "2026-11-18T00:01:00.000Z",
    };
    mocks.movement.mockResolvedValue(opening);
    mocks.position.mockResolvedValue({
      id: "position",
      strategy_id: "strategy",
      custody_wallet_id: "wallet",
      token_mint: "mint",
      share_mint: fund.mint,
    });
    const settling = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    expect(settling).toMatchObject({
      status: "settling",
      nextAction: { type: "wait", reason: "Waiting for provider settlement" },
      result: { signature: transactionSignature, settledAmount: null, settlementOutcome: null },
    });

    // The real-reader reconciliation suite establishes this canonical receipt at finality.
    mocks.movement.mockResolvedValue({
      ...opening,
      status: "finalized",
      shares_out: "2.5",
      token_amount_settled: "10",
      provider_data: {
        providerSettlement: {
          outcome: "delivered",
          sourceSignature: transactionSignature,
          destinationSignature: (await transaction("issuer delivery")).signature,
          ownerAddress: owner,
          providerReference: fund.mint,
          tokenMint: fund.mint,
          amount: "2.5",
          observedSlot: "42",
        },
      },
    });
    const completed = await scoped(() => projectEarnOperation(env, scope, settling));
    expect(completed).toMatchObject({
      status: "completed",
      nextAction: null,
      result: { settledAmount: { mint: "mint", value: "10" }, settlementOutcome: "delivered" },
    });
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.readProposal).toHaveBeenCalledTimes(3);
    expect(mocks.eligibility).toHaveBeenCalledOnce();
  });

  it.each(["custody", "wallet"])(
    "stops a signed %s deposit when WisdomTree pauses the fund",
    async (signer) => {
      const client = resolveEarnExecutionClient(env, "wisdomtree", createVaultDeadline());
      if (!client || !supportsDepositEligibility(client)) throw new Error("Missing deposit check");
      mocks.eligibility.mockRestore();
      mocks.resolveClient.mockReturnValue(client);
      const pause = Object.assign(new Error("Fund is paused"), { code: "DEPOSIT_REFUSED" });
      vi.spyOn(client, "checkDepositEligibility").mockRejectedValue(pause);
      if (signer === "custody") {
        useExistingProposal();
        mocks.readProposal.mockResolvedValue(proposal("signed", signed));
      } else {
        walletBuild();
        claim.attempt.signedTransaction = signed;
      }
      target.provider = "wisdomtree";
      target.vault_address = WISDOMTREE_FUNDS[0].mint;

      const refusal = { code: "DEPOSIT_REFUSED", message: pause.message };
      expect(await advance()).toMatchObject({ error: refusal });
      expect(mocks.restrict).toHaveBeenCalledWith(scope, claim, refusal);
      expect(mocks.dispatch).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it("retains an approved signature when issuer eligibility is lost during approval", async () => {
    useExistingProposal();
    target.provider = "wisdomtree";
    mocks.readProposal.mockResolvedValueOnce(proposal("pending", null));
    claim.operation = await advance();
    expect(claim.operation.status).toBe("awaiting_signature");
    expect(mocks.eligibility).not.toHaveBeenCalled();
    mocks.eligibility.mockRejectedValue(
      providerEligibility.depositIneligible("wisdomtree", owner, "Issuer eligibility was withdrawn")
    );
    mocks.readProposal.mockResolvedValueOnce(proposal("signed", signed));

    claim.operation = await advance();
    expect(claim.operation).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "wait", reason: "Reconciling the signed transaction without sending it" },
      error: { code: "DEPOSIT_REFUSED", message: "Issuer eligibility was withdrawn" },
    });
    expect(mocks.recordSigned).toHaveBeenCalledExactlyOnceWith(scope, claim, {
      signedTransaction: signed,
      signature: transactionSignature,
      lastValidBlockHeight: target.last_valid_block_height,
    });
    expect(mocks.restrict).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ code: "DEPOSIT_REFUSED" })
    );
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.eligibility).toHaveBeenCalledOnce();

    claim.attempt.observationOnly = true;
    claim.attempt.signedTransaction = signed;
    mocks.unsent.mockResolvedValue("expired");
    expect(await advance()).toMatchObject({
      status: "failed",
      error: { code: "DEPOSIT_REFUSED", message: "Issuer eligibility was withdrawn" },
    });
    expect(mocks.eligibility).toHaveBeenCalledOnce();
    expect(mocks.readProposal).toHaveBeenCalledTimes(2);
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("does not turn unrelated conflicts into a permanent deposit refusal", async () => {
    walletBuild();
    target.provider = "wisdomtree";
    claim.attempt.signedTransaction = signed;
    const failure = conflict("Unrelated state conflict");
    mocks.eligibility.mockRejectedValueOnce(failure);
    await expect(advance()).rejects.toBe(failure);
    expect(mocks.restrict).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("retries a provider outage before broadcast with the original durable signed bytes", async () => {
    useExistingProposal();
    target.provider = "wisdomtree";
    mocks.readProposal.mockResolvedValue(proposal("signed", signed));
    mocks.eligibility.mockRejectedValueOnce(providerUnavailable("Issuer is unavailable"));

    await expect(advance()).rejects.toThrow("Issuer is unavailable");
    expect(mocks.recordSigned).toHaveBeenCalledOnce();
    expect(mocks.restrict).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.eligibility).toHaveBeenCalledOnce();

    claim.attempt.signedTransaction = signed;
    claim.attempt.signature = transactionSignature;
    claim.attempt.lastValidBlockHeight = target.last_valid_block_height;
    expect(await advance()).toMatchObject({ status: "submitted" });
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, true);
    expect(mocks.eligibility).toHaveBeenCalledTimes(2);
    expect(mocks.recordSigned).toHaveBeenCalledOnce();
    expect(mocks.readProposal).toHaveBeenCalledOnce();
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it.each(["pending", "landed", "expired"] as const)(
    "rechecks caller-signed deposit eligibility and observes refused bytes as %s",
    async (verdict) => {
      walletBuild();
      target.provider = "wisdomtree";
      claim.attempt.signedTransaction = signed;
      mocks.eligibility.mockRejectedValue(
        providerEligibility.depositIneligible(
          "wisdomtree",
          owner,
          "Issuer eligibility was withdrawn"
        )
      );
      expect(await advance()).toMatchObject({
        status: "awaiting_signature",
        error: { code: "DEPOSIT_REFUSED", message: "Issuer eligibility was withdrawn" },
      });
      expect(mocks.restrict).toHaveBeenCalledWith(
        scope,
        claim,
        expect.objectContaining({ code: "DEPOSIT_REFUSED" })
      );
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.eligibility).toHaveBeenCalledOnce();

      claim.operation.error = {
        code: "DEPOSIT_REFUSED",
        message: "Issuer eligibility was withdrawn",
      };
      claim.attempt.observationOnly = true;
      mocks.signatureStatus.mockResolvedValue(verdict === "landed");
      mocks.unsent.mockResolvedValue(verdict === "expired" ? "expired" : "pending");
      const observed = await advance();
      if (verdict === "landed") {
        expect(observed).toMatchObject({
          status: "submitted",
          error: null,
          resourceRef: { kind: "earn.movement", id: "movement" },
        });
        expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, false);
      } else {
        expect(observed).toMatchObject({
          status: verdict === "expired" ? "failed" : "awaiting_signature",
          error: { code: "DEPOSIT_REFUSED", message: "Issuer eligibility was withdrawn" },
        });
        expect(mocks.submit).not.toHaveBeenCalled();
      }
      expect(mocks.eligibility).toHaveBeenCalledOnce();
      expect(mocks.resolveClient).toHaveBeenCalledOnce();
      expect(mocks.sign).not.toHaveBeenCalled();
    }
  );

  it("keeps exits independent of issuer deposit eligibility", async () => {
    walletBuild();
    target.movement = "earn.withdraw";
    target.provider = "wisdomtree";
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    claim.attempt.signedTransaction = signed;
    mocks.eligibility.mockRejectedValue(badRequest("Issuer eligibility was withdrawn"));
    expect(await advance()).toMatchObject({ status: "submitted" });
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, true);
    expect(mocks.resolveClient).not.toHaveBeenCalled();
    expect(mocks.eligibility).not.toHaveBeenCalled();
  });

  it("refuses a stored deposit whose provider can no longer be resolved", async () => {
    walletBuild();
    target.provider = "future_provider";
    claim.attempt.signedTransaction = signed;
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: { code: "DEPOSIT_REFUSED", message: "This deposit provider is no longer available" },
    });
    expect(mocks.restrict).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ code: "DEPOSIT_REFUSED" })
    );
    expect(mocks.eligibility).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each(["failed", "cancelled"] as const)(
    "ends the accepted operation after provider signing is %s",
    async (phase) => {
      useExistingProposal();
      mocks.readProposal.mockResolvedValue(proposal(phase, null));
      expect(await advance()).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "SIGNING_REJECTED" },
        resourceRef: { kind: "custody.proposal", id: "proposal" },
      });
      expect(mocks.propose).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it.each([
    [false, 50n],
    [true, 101n],
  ] as const)(
    "waits on a proposal the provider is executing without admitting or cancelling it (expired=%s)",
    async (_expired, height) => {
      useExistingProposal();
      mocks.height.mockResolvedValue(height);
      mocks.readProposal.mockResolvedValue(proposal("executing", null));
      expect(await advance()).toMatchObject({
        status: "awaiting_signature",
        error: null,
        nextAction: {
          type: "wait",
          reason: "Waiting for the provider to finish the signing request",
        },
      });
      expect(mocks.admitProposal).not.toHaveBeenCalled();
      expect(mocks.cancelProposal).not.toHaveBeenCalled();
      expect(mocks.recordSigned).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it("waits for verified signing cancellation before declaring the expired operation failed", async () => {
    const binding = useExistingProposal();
    mocks.height.mockResolvedValue(101n);
    mocks.readProposal.mockResolvedValueOnce(proposal("pending", null));
    const pending = await advance();
    expect(pending).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "wait" },
    });
    expect(mocks.cancelProposal).toHaveBeenCalledExactlyOnceWith({
      binding,
      unsignedTransaction: target.unsigned_transaction,
    });
    claim.operation = pending;
    mocks.readProposal.mockResolvedValueOnce(proposal("cancelled", null));
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "TRANSACTION_EXPIRED" },
    });
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps a deposit refusal through an unexpired custody cancellation", async () => {
    useExistingProposal();
    mocks.readProposal.mockResolvedValueOnce(proposal("pending", null));
    mocks.depositAdmission.mockRejectedValue(
      forbidden("This strategy is available for discovery only")
    );
    const pending = await advance();
    expect(pending).toMatchObject({
      status: "awaiting_signature",
      nextAction: {
        type: "wait",
        reason: "Waiting for the original signing request to be cancelled",
      },
      error: { code: "DEPOSIT_REFUSED", message: "This strategy is available for discovery only" },
    });
    expect(mocks.restrict).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ code: "DEPOSIT_REFUSED" })
    );
    expect(mocks.cancelProposal).toHaveBeenCalledTimes(1);
    // The cancellation ends the signing request on a later pass; the refusal
    // recorded while approval was pending stays the reason it failed.
    claim.operation = pending;
    claim.attempt.observationOnly = true;
    mocks.readProposal.mockResolvedValueOnce(proposal("cancelled", null));
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "DEPOSIT_REFUSED", message: "This strategy is available for discovery only" },
    });
    expect(mocks.depositAdmission).toHaveBeenCalledTimes(1);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reports the recorded refusal when a recovered custody pass ends unsent signatures", async () => {
    useExistingProposal();
    claim.attempt.dispatchStartedAt = null;
    claim.attempt.observationOnly = true;
    claim.operation.error = {
      code: "DEPOSIT_REFUSED",
      message: "Vault deposits are paused for this strategy",
    };
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "DEPOSIT_REFUSED", message: "Vault deposits are paused for this strategy" },
    });
    expect(mocks.depositAdmission).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps a recorded deposit refusal when a signed sponsored proposal ends observation-only", async () => {
    useExistingProposal();
    target.fee_mode = "sponsored";
    claim.attempt.observationOnly = true;
    claim.operation.error = {
      code: "DEPOSIT_REFUSED",
      message: "Vault deposits are paused for this strategy",
    };
    mocks.readProposal.mockResolvedValue(proposal("signed", signed));
    // The proposal finished signing during custody recovery; ending the
    // sponsored attempt without a sponsor signature must not clear the
    // refusal an earlier pass recorded while approval was pending.
    expect(await advance()).toMatchObject({
      status: "cancelled",
      resourceRef: { kind: "custody.proposal", id: "proposal" },
      error: { code: "DEPOSIT_REFUSED", message: "Vault deposits are paused for this strategy" },
    });
    expect(mocks.sponsor).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reports a refusal recorded this pass while the provider is executing the signing request", async () => {
    useExistingProposal();
    mocks.depositAdmission.mockRejectedValue(
      forbidden("This strategy is available for discovery only")
    );
    mocks.readProposal.mockResolvedValueOnce(proposal("executing", null));
    // The claimed operation still carries no error; the refusal this pass
    // recorded must reach the customer instead of a stale (or null) one.
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: { code: "DEPOSIT_REFUSED", message: "This strategy is available for discovery only" },
    });
    expect(mocks.cancelProposal).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reports a refusal recorded this pass when the provider already ended the signing request", async () => {
    useExistingProposal();
    mocks.depositAdmission.mockRejectedValue(
      forbidden("This strategy is available for discovery only")
    );
    mocks.readProposal.mockResolvedValueOnce(proposal("failed", null));
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      resourceRef: { kind: "custody.proposal", id: "proposal" },
      error: { code: "DEPOSIT_REFUSED", message: "This strategy is available for discovery only" },
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("reports a refusal recorded this pass while reconciling a proposal the provider has lost", async () => {
    useExistingProposal();
    mocks.depositAdmission.mockRejectedValue(
      forbidden("This strategy is available for discovery only")
    );
    mocks.readProposal.mockResolvedValueOnce(null);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      error: { code: "DEPOSIT_REFUSED", message: "This strategy is available for discovery only" },
    });
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("yields before creating a proposal when the remaining action budget is exhausted", async () => {
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const binding = useExistingProposal();
    claim.attempt.dispatchStartedAt = null;
    claim.attempt.proposalBinding = null;
    mocks.prepareProposal.mockImplementation(async () => {
      elapsed = 101_000;
      return binding;
    });
    await expect(advance()).rejects.toThrow("worker yielded");
    expect(mocks.recordBinding).toHaveBeenCalledTimes(1);
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("persists a completed signature before yielding an exhausted send budget", async () => {
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    mocks.sign.mockImplementation(async () => {
      elapsed = 105_000;
      return signed;
    });
    await expect(advance()).rejects.toThrow("worker yielded");
    expect(mocks.recordSigned).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("ends a definitively unsent signing request without another provider POST", async () => {
    useExistingProposal();
    claim.attempt.dispatchStartedAt = null;
    claim.recoveryRequired = false;
    mocks.propose.mockRejectedValue(new ProposalNotSentError(forbidden("Revoked credential")));
    const result = await advance();
    expect(result).toMatchObject({
      status: "failed",
      resourceRef: { kind: "custody.proposal_not_sent", id: claim.attempt.id },
      error: { code: "SIGNING_REJECTED" },
      nextAction: null,
    });
    claim.operation = result;
    await advance();
    expect(mocks.propose).toHaveBeenCalledTimes(1);
    expect(mocks.readProposal).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("does not claim unsent evidence after an uncertain provider error", async () => {
    useExistingProposal();
    claim.attempt.dispatchStartedAt = null;
    mocks.propose.mockRejectedValue(serviceUnavailable("Provider timed out"));
    await expect(advance()).rejects.toThrow("Provider timed out");
    expect(mocks.transition).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("withdraws authority durably before sponsoring a late signed proposal", async () => {
    useExistingProposal();
    target.fee_mode = "sponsored";
    mocks.readProposal.mockResolvedValue(proposal("signed", signed));
    mocks.admitProposal.mockRejectedValue(
      new ProposalAdmissionRefusedError("credential_revoked", forbidden("Revoked credential"))
    );
    await advance();
    expect(mocks.restrict).toHaveBeenCalledWith(scope, claim);
    expect(mocks.sponsor).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("re-admits persisted custody bytes before their first broadcast", async () => {
    claim.attempt.signedTransaction = signed;
    claim.attempt.signature = transactionSignature;
    mocks.moneyAdmission.mockRejectedValue(forbidden("Signing authority revoked"));
    const result = await advance();
    expect(mocks.moneyAdmission).toHaveBeenCalledWith(
      env,
      scope,
      expect.objectContaining({ movement: "earn.deposit" }),
      { custodyWalletId: "wallet" }
    );
    expect(mocks.restrict).toHaveBeenCalledWith(scope, claim);
    expect(result).toMatchObject({ nextAction: { type: "wait" } });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.sponsor).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("only looks up an uncertain proposal and never creates another after a missing lookup", async () => {
    const binding = useExistingProposal();
    mocks.readProposal.mockResolvedValue(null);
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "wait" },
    });
    expect(mocks.readProposal).toHaveBeenCalledWith({
      binding,
      unsignedTransaction: target.unsigned_transaction,
    });
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.prepareProposal).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("withdraws authority durably before asking the provider to cancel a refused pending proposal", async () => {
    const binding = useExistingProposal();
    mocks.readProposal.mockResolvedValue(proposal("pending", null));
    mocks.admitProposal.mockRejectedValue(
      new ProposalAdmissionRefusedError("credential_revoked", forbidden("Revoked credential"))
    );
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "wait" },
    });
    expect(mocks.restrict).toHaveBeenCalledWith(scope, claim);
    expect(mocks.cancelProposal).toHaveBeenCalledWith({
      binding,
      unsignedTransaction: target.unsigned_transaction,
    });
    expect(required(mocks.restrict.mock.invocationCallOrder[0])).toBeLessThan(
      required(mocks.cancelProposal.mock.invocationCallOrder[0])
    );
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps authority unchanged when the live admission read is temporarily unavailable", async () => {
    useExistingProposal();
    mocks.readProposal.mockResolvedValue(proposal("pending", null));
    mocks.admitProposal.mockRejectedValue(serviceUnavailable("Admission unavailable"));
    await expect(advance()).rejects.toThrow("Admission unavailable");
    expect(mocks.restrict).not.toHaveBeenCalled();
    expect(mocks.cancelProposal).not.toHaveBeenCalled();
    expect(mocks.transition).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("observation reads", () => {
  const rpc = installClusterRpcStub();

  it("uses one confirmed-height read while preparing and observing a new custody proposal", async () => {
    rpc.answer("getBlockHeight", 50);
    const binding = useExistingProposal();
    mocks.prepareProposal.mockResolvedValue(binding);
    claim.attempt.proposalBinding = null;
    claim.attempt.dispatchStartedAt = null;
    mocks.propose.mockResolvedValue(proposal("pending", null));
    await scoped(() => advanceEarnOperation(env, scope, claim, createOperationObservationRpc()));
    expect(mocks.prepareProposal).toHaveBeenCalledTimes(1);
    expect(mocks.propose).toHaveBeenCalledTimes(1);
    expect(rpc.calls.filter((call) => call.method === "getBlockHeight")).toHaveLength(1);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("operation settlement projection", () => {
  let request: Partial<EarnVaultWithdrawalRequestReadRow>;

  function queue(
    status: EarnVaultWithdrawalRequestStatus,
    mechanism: EarnVaultWithdrawalRequestRow["mechanism"]
  ) {
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    claim.operation.status = "settling";
    claim.operation.resourceRef = { kind: "earn.withdrawal_request", id: "request" };
    request = {
      project_id: scope.projectId,
      status,
      mechanism,
      creation_timestamp: null,
      maturity_timestamp: mechanism === "solver_queue" ? "1763424000" : null,
      deadline_timestamp: mechanism === "solver_queue" ? "1763683200" : null,
      position_id: "position",
      custody_wallet_id: "wallet",
      owner_address: owner,
      token_mint: "underlying",
      creation_signature: "escrow-signature",
      closing_signature: null,
      cancel_signature: null,
      cancel_requested_at: null,
      assets_paid: null,
      failure_reason: null,
      updated_at: claim.operation.updatedAt,
    };
    mocks.withdrawal.mockImplementation(async () => request);
  }

  it.each(["solver_queue", "operator_redemption"] as const)(
    "keeps an unobserved %s creation submitted even when its signature is recorded",
    async (mechanism) => {
      queue("creating", mechanism);
      claim.operation.status = "submitted";
      expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
        status: "submitted",
        nextAction: { type: "wait", reason: "Waiting for transaction confirmation" },
        result: { signature: "escrow-signature", settledAmount: null, settlementOutcome: null },
      });
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it.each(["solver_queue", "operator_redemption"] as const)(
    "reports proven expiry of a %s creation from its recorded code",
    async (mechanism) => {
      queue("failed", mechanism);
      request.failure_code = "TRANSACTION_EXPIRED";
      request.failure_reason = "No transaction landed";
      expect(await advance()).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "TRANSACTION_EXPIRED", message: request.failure_reason },
      });
    }
  );

  it("projects provider-observed queue entry as semantic progress without changing its signature", async () => {
    queue("creating", "solver_queue");
    claim.operation.status = "submitted";
    const creating = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    const observedAt = "2026-11-18T00:00:10.000Z";
    request = {
      ...request,
      status: "pending",
      creation_timestamp: "1763337600",
      quoted_assets: "9.8",
      updated_at: observedAt,
    };
    const pending = await scoped(() => projectEarnOperation(env, scope, creating));
    expect(creating.status).toBe("submitted");
    expect(creating.updatedAt).toBe(claim.operation.updatedAt);
    expect(creating.result?.requestAmount).toBeUndefined();
    expect(pending.status).toBe("settling");
    expect(pending.updatedAt).toBe(observedAt);
    expect(pending.result).toEqual({
      ...creating.result,
      requestAmount: { mint: "underlying", value: "9.8" },
      withdrawalRequest: {
        status: "pending",
        paymentCanStartAt: "2025-11-18T00:00:00.000Z",
        sharesRecoverableAfter: "2025-11-21T00:00:00.000Z",
      },
    });
    expect(pending.nextAction).toEqual({ type: "wait", reason: "Waiting for provider settlement" });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("names a fulfilled request's recorded payout, and nothing before SDP records it", async () => {
    queue("fulfilled", "solver_queue");
    request = {
      ...request,
      closing_signature: "payout-signature",
      assets_paid: "4.1",
      payout_movement_id: null,
    };
    const unrecorded = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    expect(unrecorded.result?.movementId).toBeUndefined();

    request = { ...request, payout_movement_id: "payout-movement" };
    const recorded = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    expect(recorded.result?.movementId).toBe("payout-movement");
    expect(recorded.resourceRef).toEqual({ kind: "earn.withdrawal_request", id: "request" });
  });

  it("retains later operation metadata when request evidence has an older timestamp", async () => {
    queue("pending", "solver_queue");
    request = { ...request, updated_at: "2026-11-18T00:00:10.000Z" };
    claim.operation.updatedAt = "2026-11-18T00:00:20.000Z";
    const projected = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    expect(projected.updatedAt).toBe(claim.operation.updatedAt);
    expect(projected.status).toBe("settling");
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("does not regress an older stored settling operation while creation remains unobserved", async () => {
    queue("creating", "solver_queue");
    expect(await advance()).toMatchObject({
      status: "settling",
      nextAction: { type: "wait", reason: "Waiting for provider settlement" },
    });
    expect(mocks.transition).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ status: "settling" })
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps a confirmed escrow request settling without claiming an underlying payout", async () => {
    queue("pending", "solver_queue");
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "settling",
      result: { signature: "escrow-signature", settledAmount: null, settlementOutcome: null },
    });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it("does not call a cancelled par redemption an underlying payout or recreated shares", async () => {
    queue("cancelled", "operator_redemption");
    const projected = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    expect(projected.result?.withdrawalRequest).toBeUndefined();
    expect(projected).toMatchObject({
      status: "cancelled",
      nextAction: null,
      result: {
        settledAmount: null,
        settlementOutcome: "cancelled",
        source: { walletId: "wallet" },
      },
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  const mechanisms = EARN_WITHDRAWAL_ROUTES.filter((route) => route.purpose === "recovery").map(
    (route) => route.takesBack
  );
  it.each(
    mechanisms.flatMap((mechanism) =>
      EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES.map((status) => ({ mechanism, status }))
    )
  )(
    "checks whether a $mechanism request in $status can be cancelled",
    async ({ mechanism, status }) => {
      queue(status, mechanism);
      const canCancel = status === EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS[mechanism];
      // The stored flag describes the preparation, which this withdrawal is long past.
      claim.operation.canCancel = !canCancel;
      const projected = await scoped(() => projectEarnOperation(env, scope, claim.operation));
      expect(projected).toMatchObject({ canCancel, cancelRequestedAt: null });
    }
  );

  it.each(mechanisms)(
    "offers no second cancellation while a %s request's own one is on its way",
    async (mechanism) => {
      queue(EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS[mechanism], mechanism);
      const requestedAt = "2026-11-18T00:00:30.000Z";
      request = { ...request, cancel_requested_at: requestedAt };
      const projected = await scoped(() => projectEarnOperation(env, scope, claim.operation));
      expect(projected).toMatchObject({
        status: "settling",
        canCancel: false,
        cancelRequestedAt: requestedAt,
      });
    }
  );

  it.each([false, true])(
    "withholds the amount while a closed redemption awaits proof (release %s)",
    async (released) => {
      queue(released ? "pending" : "closed_or_unknown", "operator_redemption");
      if (released)
        mocks.supersedingRelease.mockResolvedValue({
          acceptedAt: "2026-11-18T00:00:30.000Z",
          finalizedAt: "2026-11-18T00:01:00.000Z",
          cancelsRequest: null,
          signature: "release-signature",
        });
      expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
        status: "settling",
        canCancel: false,
        error: null,
        result: {
          settledAmount: null,
          settlementOutcome: null,
          withdrawalRequest: {
            status: "closed_or_unknown",
            paymentCanStartAt: null,
            sharesRecoverableAfter: null,
          },
        },
      });
    }
  );

  it.each(["REDEMPTION_SUPERSEDED", "ORIGINAL_FAILURE"])(
    "only repairs a proven superseded failure before the sweep (%s)",
    async (code) => {
      queue("pending", "operator_redemption");
      claim.operation.status = "failed";
      claim.operation.error = { code, message: "Earlier worker" };
      mocks.supersedingRelease.mockResolvedValue({
        acceptedAt: "2026-11-18T00:00:30.000Z",
        finalizedAt: "2026-11-18T00:01:00.000Z",
        cancelsRequest: true,
        signature: "release-signature",
      });
      const repaired = code === "REDEMPTION_SUPERSEDED";
      expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
        status: repaired ? "cancelled" : "failed",
        error: repaired ? null : claim.operation.error,
        result: { settledAmount: null, settlementOutcome: repaired ? "cancelled" : null },
      });
    }
  );

  it("ends a redemption as cancelled once its own release finalizes", async () => {
    queue("pending", "operator_redemption");
    const acceptedAt = "2026-11-18T00:00:30.000Z";
    const finalizedAt = "2026-11-18T00:01:00.000Z";
    mocks.supersedingRelease.mockResolvedValue({
      acceptedAt,
      finalizedAt,
      cancelsRequest: true,
      signature: "release-signature",
    });
    const cancelled = await scoped(() => projectEarnOperation(env, scope, claim.operation));
    expect(cancelled).toMatchObject({
      status: "cancelled",
      updatedAt: finalizedAt,
      nextAction: null,
      canCancel: false,
      cancelRequestedAt: acceptedAt,
      error: null,
      result: {
        signature: "release-signature",
        settledAmount: null,
        settlementOutcome: "cancelled",
      },
    });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("ends superseded redemption activity without claiming payout or cancellation", async () => {
    queue("pending", "operator_redemption");
    const finalizedAt = "2026-11-18T00:01:00.000Z";
    mocks.supersedingRelease.mockResolvedValue({
      acceptedAt: "2026-11-18T00:00:30.000Z",
      finalizedAt,
      cancelsRequest: false,
      signature: "release-signature",
    });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "failed",
      updatedAt: finalizedAt,
      nextAction: null,
      error: { code: "REDEMPTION_SUPERSEDED" },
      result: {
        signature: "escrow-signature",
        settledAmount: null,
        settlementOutcome: null,
      },
    });
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "REDEMPTION_SUPERSEDED" },
    });
    expect(mocks.transition).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({
        status: "failed",
        error: { code: "REDEMPTION_SUPERSEDED", message: expect.any(String) },
      })
    );
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps an existing terminal operation after a later release supersedes its request", async () => {
    queue("pending", "operator_redemption");
    claim.operation.status = "failed";
    claim.operation.error = { code: "ORIGINAL_FAILURE", message: "Original failure" };
    mocks.supersedingRelease.mockResolvedValue({
      acceptedAt: "2026-11-18T00:00:30.000Z",
      finalizedAt: "2026-11-18T00:01:00.000Z",
      cancelsRequest: false,
      signature: "release-signature",
    });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "failed",
      error: claim.operation.error,
      result: { settledAmount: null, settlementOutcome: null },
    });
  });

  it("keeps a closed position's strategy on its withdrawal history", async () => {
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    claim.operation.resourceRef = { kind: "earn.movement", id: "movement" };
    mocks.movement.mockResolvedValue({
      environment: scope.environment,
      project_id: scope.projectId,
      provider_data: {},
      position_id: "position",
      status: "finalized",
      signature: "signature",
      token_amount_settled: "10",
      chain_finalized_at: "2026-11-18T00:00:00.000Z",
    });
    mocks.position.mockResolvedValue({
      id: "position",
      strategy_id: "held-strategy",
      custody_wallet_id: "wallet",
      token_mint: "mint",
      closed_at: "2026-11-18T00:00:00.000Z",
    });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "completed",
      result: { strategyId: "held-strategy", positionId: "position" },
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("includes the held strategy in queued withdrawal history", async () => {
    queue("pending", "solver_queue");
    mocks.position.mockResolvedValue({ strategy_id: "held-strategy" });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      result: { strategyId: "held-strategy" },
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("shows the accepted cancellation signature while its outcome is pending", async () => {
    queue("cancelling", "solver_queue");
    request = { ...request, cancel_signature: "cancel-signature" };
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "settling",
      result: { signature: "cancel-signature", settledAmount: null, settlementOutcome: null },
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("live operation exit permission", () => {
  const exits = [
    "earn.withdraw",
    "earn.queued_withdraw_request",
    "earn.queued_withdraw_cancel",
  ] as const;
  beforeEach(() => {
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
  });

  it.each(exits)("refuses new %s signing after its execute grant is removed", async (movement) => {
    target.movement = movement;
    mocks.moneyAdmission.mockRejectedValue(
      new MoneyMovementRefusedError("action_not_held", "earn.execute")
    );
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: { code: "SIGNING_REJECTED" },
    });
    expect(mocks.moneyAdmission).toHaveBeenCalledWith(
      env,
      scope,
      expect.objectContaining({ movement, requiredAction: "earn.execute" }),
      { custodyWalletId: "wallet" }
    );
    expect(mocks.restrict).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ code: "SIGNING_REJECTED" })
    );
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("rechecks membership after a slow read before requesting a signature", async () => {
    target.movement = "earn.queued_withdraw_cancel";
    mocks.moneyAdmission
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new MoneyMovementRefusedError("principal_not_live"));
    expect(await advance()).toMatchObject({ status: "failed" });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("refuses a new provider proposal after its reviewed operation loses execute permission", async () => {
    target.movement = "earn.queued_withdraw_cancel";
    useExistingProposal();
    claim.attempt.dispatchStartedAt = null;
    mocks.moneyAdmission
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new MoneyMovementRefusedError("action_not_held", "earn.execute"));
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
    });
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.propose).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("retains caller-signed withdrawal bytes after execute permission is removed", async () => {
    walletBuild();
    target.movement = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    claim.attempt.signedTransaction = signed;
    mocks.moneyAdmission.mockRejectedValue(
      new MoneyMovementRefusedError("action_not_held", "earn.execute")
    );
    expect(await advance()).toMatchObject({
      nextAction: { type: "wait" },
    });
    expect(mocks.moneyAdmission).toHaveBeenCalledWith(
      env,
      scope,
      expect.objectContaining({ movement: "earn.withdraw", requiredAction: "earn.execute" }),
      { custodyWalletId: null }
    );
    expect(mocks.restrict).toHaveBeenCalledWith(scope, claim);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(claim.attempt.signedTransaction).toBe(signed);
  });

  it.each(["action_not_held", "principal_not_live"] as const)(
    "keeps provider cleanup available after %s without another proposal",
    async (reason) => {
      target.movement = "earn.queued_withdraw_cancel";
      const binding = useExistingProposal();
      mocks.moneyAdmission.mockRejectedValue(
        reason === "action_not_held"
          ? new MoneyMovementRefusedError(reason, "earn.execute")
          : new MoneyMovementRefusedError(reason)
      );
      mocks.readProposal.mockResolvedValue(proposal("pending", null));
      expect(await advance()).toMatchObject({
        status: "awaiting_signature",
        nextAction: { type: "wait" },
      });
      expect(mocks.readProposal).toHaveBeenCalledWith({
        binding,
        unsignedTransaction: target.unsigned_transaction,
      });
      expect(mocks.cancelProposal).toHaveBeenCalledWith({
        binding,
        unsignedTransaction: target.unsigned_transaction,
      });
      expect(mocks.propose).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.sponsor).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );

  it.each(["action_not_held", "principal_not_live"] as const)(
    "observes persisted recovery bytes after %s without broadcasting",
    async (reason) => {
      target.movement = "earn.queued_withdraw_cancel";
      claim.attempt.signedTransaction = signed;
      mocks.moneyAdmission.mockRejectedValue(
        reason === "action_not_held"
          ? new MoneyMovementRefusedError(reason, "earn.execute")
          : new MoneyMovementRefusedError(reason)
      );
      expect(await advance()).toMatchObject({
        nextAction: { type: "wait" },
      });
      expect(mocks.restrict).toHaveBeenCalledWith(scope, claim);
      expect(mocks.signatureStatus).toHaveBeenCalledTimes(1);
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
    }
  );

  it("records an already observed signature after revocation without sending it", async () => {
    target.movement = "earn.queued_withdraw_cancel";
    claim.attempt.signedTransaction = signed;
    mocks.moneyAdmission.mockRejectedValue(
      new MoneyMovementRefusedError("action_not_held", "earn.execute")
    );
    mocks.signatureStatus.mockResolvedValue(true);
    await advance();
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, false);
    expect(mocks.unsent).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("adopts a revoked release for observation before its signature appears", async () => {
    target.movement = "earn.queued_withdraw_cancel";
    claim.attempt.signedTransaction = signed;
    mocks.build.mockImplementation(async () => custodyBuild(true));
    mocks.moneyAdmission.mockRejectedValue(
      new MoneyMovementRefusedError("action_not_held", "earn.execute")
    );
    mocks.signatureStatus.mockResolvedValue(false);
    await advance();
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, false);
    // The release proves its own absence after adoption.
    expect(mocks.unsent).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("does not sponsor a proposal signed after its operation loses permission", async () => {
    target.movement = "earn.queued_withdraw_cancel";
    target.fee_mode = "sponsored";
    useExistingProposal();
    mocks.moneyAdmission
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new MoneyMovementRefusedError("principal_not_live"));
    mocks.readProposal.mockResolvedValue(proposal("signed", signed));
    await advance();
    expect(mocks.restrict).toHaveBeenCalledWith(
      scope,
      claim,
      expect.objectContaining({ code: "SIGNING_REJECTED" })
    );
    expect(mocks.sponsor).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("unsent signed transactions", () => {
  beforeEach(() => {
    walletBuild();
    target.movement = "earn.withdraw";
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    claim.attempt.signedTransaction = signed;
    mocks.moneyAdmission.mockRejectedValue(
      new MoneyMovementRefusedError("action_not_held", "earn.execute")
    );
  });

  it("fails revoked bytes once retained history proves they expired unsent", async () => {
    mocks.unsent.mockResolvedValue("expired");
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: { code: "TRANSACTION_EXPIRED" },
    });
    expect(mocks.unsent).toHaveBeenCalledExactlyOnceWith(scope, transactionSignature, 100n);
    expect(mocks.signatureStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.unsent.mock.invocationCallOrder[0] ?? 0
    );
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("fails cancellation-pending bytes as expired once they provably never landed", async () => {
    // A terminal cancellation needs an authoritative resource reference; unsent bytes have none.
    claim.operation.cancelRequestedAt = "2026-11-18T00:00:05.000Z";
    mocks.unsent.mockResolvedValue("expired");
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: { code: "TRANSACTION_EXPIRED" },
    });
    expect(mocks.moneyAdmission).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("keeps reconciling bytes that can still land, without sending them", async () => {
    expect(await advance()).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "wait", reason: "Reconciling the signed transaction without sending it" },
      error: null,
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("observes bytes that every endpoint's history found after the pooled read missed them", async () => {
    mocks.unsent.mockResolvedValue("landed");
    expect(await advance()).toMatchObject({
      status: "submitted",
      resourceRef: { kind: "earn.movement", id: "movement" },
    });
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(signed, false);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});

describe("deterministic sponsorship refusal", () => {
  it.each(["custody signer", "custody proposal"] as const)(
    "ends Kora -32092 from the %s without retrying the refused bytes",
    async (path) => {
      target.fee_mode = "sponsored";
      const refusal = new FeePaymentError(
        "Kora Error -32092: Serialization error",
        "PROVIDER_REJECTED"
      );
      if (path === "custody proposal") {
        useExistingProposal();
        mocks.readProposal.mockResolvedValue(proposal("signed", signed));
        mocks.sponsor.mockRejectedValue(refusal);
      } else {
        mocks.sign.mockRejectedValue(refusal);
      }
      const failed = await advance();
      expect(failed).toMatchObject({
        status: "failed",
        nextAction: null,
        resourceRef: null,
        error: {
          code: "SIGNING_REJECTED",
          message: expect.stringContaining("Retrying will not help"),
        },
      });
      expect(mocks.recordSigned).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
      claim.operation = failed;
      expect(await advance()).toBe(failed);
      expect(mocks.sign).toHaveBeenCalledTimes(path === "custody signer" ? 1 : 0);
      expect(mocks.sponsor).toHaveBeenCalledTimes(path === "custody proposal" ? 1 : 0);
    }
  );

  it("records a rejected simulation as SIGNING_REJECTED without retry copy", async () => {
    mocks.sign.mockRejectedValue(
      new FeePaymentError(
        "Kora Error -32000: Error processing Instruction 0: custom program error: 0x1",
        "PROVIDER_REJECTED"
      )
    );
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      error: {
        code: "SIGNING_REJECTED",
        message: expect.stringContaining("Retrying will not help"),
      },
    });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each(["discovery", "authorization"] as const)(
    "keeps a real Kora %s refusal under worker recovery",
    async (stage) => {
      target.fee_mode = "sponsored";
      const getPayerSigner = vi.fn(async () => {
        if (stage === "discovery") throw new Error("Kora Error -32092: discovery refused");
        return { signer_address: owner };
      });
      const signTransaction = vi.fn(async () => {
        throw new Error("Kora Error -32032: Unauthorized");
      });
      const unexpectedRead = async (): Promise<never> => {
        throw new Error("Unexpected Kora read");
      };
      const adapter = new KoraAdapter({
        rpcUrl: `https://worker-${stage}-refusal.mock.invalid`,
        userId: "worker-refusal-test",
        client: {
          getPayerSigner,
          signTransaction,
          getConfig: unexpectedRead,
          getSupportedTokens: unexpectedRead,
          estimateTransactionFee: unexpectedRead,
        },
      });
      mocks.sign.mockImplementation(async () =>
        Buffer.from(await adapter.signAsFeePayer(Uint8Array.of(1))).toString("base64")
      );
      await expect(advance()).rejects.toMatchObject({ code: "PROVIDER_NOT_AVAILABLE" });
      expect(mocks.transition).not.toHaveBeenCalled();
      expect(mocks.recordSigned).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(getPayerSigner).toHaveBeenCalledTimes(1);
      expect(signTransaction).toHaveBeenCalledTimes(stage === "discovery" ? 0 : 1);
    }
  );

  it.each(["NETWORK_ERROR", "SIGNING_FAILED", "PROVIDER_NOT_AVAILABLE"] as const)(
    "keeps %s recoverable instead of claiming nonexecution",
    async (code) => {
      const uncertain = new FeePaymentError("Sponsor response unavailable", code);
      mocks.sign.mockRejectedValue(uncertain);
      await expect(advance()).rejects.toBe(uncertain);
      expect(mocks.transition).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
    }
  );
});

describe("custody policy refusal", () => {
  it("ends a signature its wallet policy refused instead of asking again", async () => {
    mocks.sign.mockRejectedValue(custodyPolicyRefused(new Error("Policy rule 4"), "fireblocks"));
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: { code: "CUSTODY_POLICY_REFUSED" },
    });
    expect(mocks.recordSigned).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("leaves any other signing failure to recovery", async () => {
    mocks.sign.mockRejectedValue(serviceUnavailable("Custody provider unavailable"));
    await expect(advance()).rejects.toThrow("Custody provider unavailable");
    expect(mocks.transition).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe("projected errors and statuses", () => {
  const recoveryError = {
    code: "SERVICE_UNAVAILABLE",
    message: "The operation could not advance; recovery will retry",
  };

  function movementOperation(
    status: "finalized" | "confirmed" | "failed",
    reason: string | null = null
  ) {
    claim.operation.status = "submitted";
    claim.operation.resourceRef = { kind: "earn.movement", id: "movement" };
    claim.operation.error = recoveryError;
    mocks.movement.mockResolvedValue({
      environment: scope.environment,
      project_id: scope.projectId,
      provider_data: {},
      position_id: "position",
      status,
      signature: transactionSignature,
      token_amount_settled: "10",
      chain_finalized_at: null,
      failure_code: null,
      failure_reason: reason,
    });
    mocks.position.mockResolvedValue({
      id: "position",
      strategy_id: "strategy",
      custody_wallet_id: "wallet",
      owner_address: null,
      token_mint: "mint",
    });
  }

  it("keeps a provider settlement hold visible without inventing completion or failure", async () => {
    movementOperation("confirmed");
    mocks.movement.mockResolvedValue({
      environment: scope.environment,
      project_id: scope.projectId,
      position_id: "position",
      status: "confirmed",
      signature: transactionSignature,
      token_amount_settled: null,
      chain_finalized_at: "2026-11-18T00:00:00.000Z",
      provider_data: {
        providerSettlementHold: {
          reason: "amount_mismatch",
          message: "Provider amount differs from finalized receipt",
          observedAt: "2026-11-18T00:00:00.000Z",
        },
      },
    });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "settling",
      nextAction: { type: "wait", reason: "Provider settlement requires investigation" },
      error: { code: "PROVIDER_SETTLEMENT_MISMATCH" },
      result: { settledAmount: null, settlementOutcome: null },
    });
  });

  it("says when the provider has not reported a settling order, unless a hold explains the wait", async () => {
    movementOperation("confirmed");
    const settling = {
      environment: scope.environment,
      project_id: scope.projectId,
      position_id: "position",
      status: "confirmed" as const,
      signature: transactionSignature,
      token_amount_settled: null,
      chain_finalized_at: "2026-12-20T00:00:00.000Z",
    };
    const observedAt = "2026-12-21T00:00:00.000Z";
    const providerReport = { status: "unreported", changedAt: observedAt };
    mocks.movement.mockResolvedValue({ ...settling, provider_data: { providerReport } });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "settling",
      nextAction: { type: "wait", reason: "Waiting for the provider to report this order" },
      error: null,
      result: { settledAmount: null, settlementOutcome: null },
    });
    mocks.movement.mockResolvedValue({
      ...settling,
      provider_data: {
        providerReport,
        providerSettlementHold: { reason: "identity_mismatch", message: "Conflict", observedAt },
      },
    });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      nextAction: { type: "wait", reason: "Provider settlement requires investigation" },
      error: { code: "PROVIDER_SETTLEMENT_MISMATCH" },
    });
    mocks.movement.mockResolvedValue({
      ...settling,
      provider_data: { providerReport: { ...providerReport, status: "expected" } },
    });
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      nextAction: { type: "wait", reason: "Waiting for provider settlement" },
    });
  });

  it.each(["finalized", "confirmed"] as const)(
    "drops an earlier recovery error once a %s movement is observed",
    async (status) => {
      movementOperation(status);
      expect(await advance()).toMatchObject({ error: null });
      expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
        error: null,
      });
    }
  );

  it("reports a failed movement's own failure instead of a recovery error", async () => {
    movementOperation("failed");
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "failed",
      error: { code: "TRANSACTION_FAILED", message: "Strategy transaction failed" },
    });
  });

  it("does not infer proven expiry from legacy failure text", async () => {
    const message = "Transaction blockhash expired before confirmation";
    movementOperation("failed", message);
    expect(await advance()).toMatchObject({
      status: "failed",
      error: { code: "TRANSACTION_FAILED", message },
    });
  });

  it("keeps a terminal operation's error when later evidence arrives", async () => {
    movementOperation("finalized");
    claim.operation.status = "failed";
    const terminalError = { code: "TRANSACTION_EXPIRED", message: "The signing request expired" };
    claim.operation.error = terminalError;
    expect(await scoped(() => projectEarnOperation(env, scope, claim.operation))).toMatchObject({
      status: "failed",
      error: terminalError,
    });
  });

  it("refuses a custodial movement as an operation's evidence", async () => {
    movementOperation("finalized");
    mocks.movement.mockResolvedValue({
      environment: scope.environment,
      project_id: scope.projectId,
      provider_data: {},
      position_id: "position",
      status: "cancelled",
      chain_finalized_at: null,
    });
    await expect(scoped(() => projectEarnOperation(env, scope, claim.operation))).rejects.toThrow(
      "Operation movement is not a vault transaction"
    );
  });

  it.each([
    ["creating", "submitted", "Waiting for transaction confirmation", null],
    ["pending", "settling", "Waiting for provider settlement", null],
    ["fulfillable", "settling", "Waiting for provider settlement", null],
    ["expired_cancelable", "settling", "Waiting for provider settlement", null],
    ["cancelling", "settling", "Waiting for provider settlement", null],
    ["closed_or_unknown", "settling", "Waiting for provider settlement", null],
    ["fulfilled", "completed", null, "delivered"],
    ["cancelled", "cancelled", null, "cancelled"],
    ["failed", "failed", null, null],
  ] as const)(
    "projects a %s withdrawal request as %s",
    async (requestStatus, status, waitingFor, outcome) => {
      claim.operation.kind = "earn.withdraw";
      claim.operation.intent = {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
      };
      claim.operation.status = "submitted";
      claim.operation.resourceRef = { kind: "earn.withdrawal_request", id: "request" };
      claim.operation.error = recoveryError;
      mocks.withdrawal.mockResolvedValue({
        project_id: scope.projectId,
        status: requestStatus,
        mechanism: "solver_queue",
        creation_timestamp: null,
        maturity_timestamp: null,
        deadline_timestamp: null,
        cancel_requested_at: null,
        position_id: "position",
        custody_wallet_id: "wallet",
        owner_address: owner,
        token_mint: "underlying",
        creation_signature: "escrow-signature",
        closing_signature: null,
        cancel_signature: null,
        assets_paid: null,
        failure_reason: null,
        updated_at: claim.operation.updatedAt,
      });
      const projected = await scoped(() => projectEarnOperation(env, scope, claim.operation));
      expect(projected).toMatchObject({
        status,
        nextAction: waitingFor === null ? null : { type: "wait", reason: waitingFor },
        error:
          status === "failed"
            ? { code: "TRANSACTION_FAILED", message: "Withdrawal request failed" }
            : null,
        result: { settlementOutcome: outcome },
      });
    }
  );
});

describe("withdrawal recovery races", () => {
  beforeEach(() => {
    target = { ...target, movement: "earn.queued_withdraw_cancel" };
    claim.operation.kind = "earn.withdraw";
    claim.operation.intent = {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    };
    claim.attempt.signedTransaction = signed;
  });

  it("ends only a recovery whose original request was definitively closed", async () => {
    mocks.submit.mockRejectedValue(
      conflict("Closed", { reason: "withdrawal_recovery_unavailable" })
    );
    expect(await advance()).toMatchObject({
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: { code: "TRANSACTION_FAILED" },
    });
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("does not turn an uncertain provider conflict into nonexecution", async () => {
    const error = conflict("Provider state is unknown");
    mocks.submit.mockRejectedValue(error);
    await expect(advance()).rejects.toBe(error);
    expect(mocks.transition).not.toHaveBeenCalled();
  });
});
