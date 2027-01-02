import { RpcTimeoutError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope, runInClusterScope } from "@sdp/rpc/scope";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { VedaVaultDirectClient } from "@sdp/veda/client";
import {
  getBase58Encoder,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_FILTER_TRANSACTION_NOT_FOUND,
  SolanaError,
} from "@solana/kit";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as networkFees from "@/db/repositories/earn-network-fees.repository";
import {
  type CreateSignedQueuedWithdrawalRequestInput,
  type EarnVaultWithdrawalRequestActionRow,
  type EarnVaultWithdrawalRequestRow,
  type EarnVaultWithdrawalRequestsRepository,
  QueuedWithdrawalLeaseConflictError,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import * as custodyReceipts from "@/services/custody/signing/async-transaction-receipt";
import {
  enableCorroboratingTestRpc,
  installClusterRpcResponder,
  type JsonRpcResult,
} from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { recordSignedWalletQueuedRequest } from "./vault-queued-withdraw.service";
import {
  assertClosingIdentity,
  currentRedemptionCycle,
  findClosingEvent,
  findClosingParEventInHistoryPage,
  nextQueuedWithdrawalCheckAt,
  projectClosingEvent,
  reconcileAction,
  reconcileParRequest,
  releasedRedemptionCreation,
  visitOpenRequestsJustInTime,
} from "./vault-queued-withdrawal-reconciliation.service";

const provider = vi.hoisted(() => ({ client: null as Record<string, unknown> | null }));
const parProvider = vi.hoisted(() => ({ client: null as Record<string, unknown> | null }));
const broadcast = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("@/services/earn/vault-execution.service", () => ({
  broadcastVaultTransaction: broadcast,
}));

vi.mock("@/services/earn/execution-registry", () => ({
  resolveVaultQueuedWithdrawClient: () => provider.client,
  resolveVaultParRedemptionClient: () => parProvider.client,
}));

const OWNER = "7YfVedaQueueOwner111111111111111111111111111";
const VAULT = "8VfVedaQueueVault111111111111111111111111111";
const TOKEN_MINT = "9VfVedaQueueToken111111111111111111111111111";
const SHARE_MINT = "AVfVedaQueueShare111111111111111111111111111";
const REQUEST_ADDRESS = "QueueRequestAddress11111111111111111111";
const PAR_REQUEST_ADDRESS = "11111111111111111111111111111111";
const INTERMEDIATE_MINT = "BVfHastraWylds1111111111111111111111111111";

function request(
  overrides: Partial<EarnVaultWithdrawalRequestRow> = {}
): EarnVaultWithdrawalRequestRow {
  return {
    id: "earn_vault_withdrawal_request_test",
    organization_id: "org_test",
    project_id: "prj_test",
    environment: "sandbox",
    provider: "veda",
    position_id: "earn_position_test",
    custody_wallet_id: "cwlt_test",
    owner_address: OWNER,
    vault_address: VAULT,
    token_mint: TOKEN_MINT,
    share_mint: SHARE_MINT,
    request_address: REQUEST_ADDRESS,
    status: "creating",
    mechanism: "solver_queue",
    shares: "10",
    quoted_assets: "9.9",
    share_decimals: 6,
    asset_decimals: 6,
    intermediate_mint: null,
    intermediate_amount: null,
    discount_bps: 25,
    nonce: null,
    creation_timestamp: null,
    provider_state_observed: false,
    maturity_timestamp: "1700000060",
    deadline_timestamp: "1700000120",
    client_request_id: "request-key",
    idempotency_fingerprint: "request-fingerprint",
    creation_signature: "request-signature",
    cancel_signature: null,
    closing_signature: null,
    assets_paid: null,
    failure_code: null,
    failure_reason: null,
    last_index_error: null,
    fulfilled_at: null,
    cancelled_at: null,
    created_by: "usr_test",
    initiated_by_key_id: null,
    created_at: "2026-09-18T00:00:00.000Z",
    updated_at: "2026-09-18T00:00:00.000Z",
    last_checked_at: null,
    next_check_at: null,
    ...overrides,
  };
}

function action(
  overrides: Partial<EarnVaultWithdrawalRequestActionRow> = {}
): EarnVaultWithdrawalRequestActionRow {
  return {
    id: "earn_vault_withdrawal_action_test",
    organization_id: "org_test",
    project_id: "prj_test",
    environment: "sandbox",
    withdrawal_request_id: "earn_vault_withdrawal_request_test",
    action: "request",
    status: "requested",
    signature: "request-signature",
    signed_transaction: "AQ==",
    last_valid_block_height: "1",
    client_request_id: "request-key",
    idempotency_fingerprint: "request-fingerprint",
    failure_code: null,
    failure_reason: null,
    confirmed_at: null,
    settled_at: null,
    created_by: "usr_test",
    initiated_by_key_id: null,
    created_at: "2026-09-18T00:00:00.000Z",
    updated_at: "2026-09-18T00:00:00.000Z",
    last_checked_at: null,
    unknown_signature_observed_at: "2026-09-18T00:00:00.000Z",
    absent_creation_observed_at: null,
    ...overrides,
  };
}

function parRequest(
  overrides: Partial<EarnVaultWithdrawalRequestRow> = {}
): EarnVaultWithdrawalRequestRow {
  return request({
    provider: "hastra",
    mechanism: "operator_redemption",
    request_address: PAR_REQUEST_ADDRESS,
    intermediate_mint: INTERMEDIATE_MINT,
    intermediate_amount: "10.25",
    quoted_assets: "10.25",
    discount_bps: null,
    maturity_timestamp: null,
    deadline_timestamp: null,
    ...overrides,
  });
}

function signedRequestInput(
  current: EarnVaultWithdrawalRequestRow
): CreateSignedQueuedWithdrawalRequestInput {
  return {
    requestId: current.id,
    actionId: action().id,
    organizationId: current.organization_id,
    projectId: "prj_test",
    environment: current.environment,
    provider: current.provider,
    positionId: current.position_id,
    ownerAddress: current.owner_address,
    vaultAddress: current.vault_address,
    tokenMint: current.token_mint,
    shareMint: current.share_mint,
    requestAddress: current.request_address,
    mechanism: current.mechanism,
    shares: current.shares,
    quotedAssets: current.quoted_assets,
    shareDecimals: current.share_decimals,
    assetDecimals: current.asset_decimals,
    intermediateMint: current.intermediate_mint,
    intermediateAmount: current.intermediate_amount,
    discountBps: current.discount_bps,
    maturityTimestamp: current.maturity_timestamp,
    deadlineTimestamp: current.deadline_timestamp,
    signature: "request-signature",
    signedTransaction: "AQ==",
    lastValidBlockHeight: "1",
    clientRequestId: current.client_request_id,
    idempotencyFingerprint: current.idempotency_fingerprint,
    pdaLeaseToken: "external-build",
    walletTransactionId: "external-build",
  };
}

function historicalTransaction(
  blockTime = 1_700_000_000,
  err: string | null = null,
  signature = action().signature
) {
  return {
    slot: 123,
    blockTime,
    transaction: {
      message: { accountKeys: [], instructions: [], recentBlockhash: PAR_REQUEST_ADDRESS },
      signatures: [signature],
    },
    meta: {
      err,
      logMessages: ["authenticated provider log"],
      fee: 5_000,
      preBalances: [],
      postBalances: [],
      preTokenBalances: [],
      postTokenBalances: [],
    },
  };
}

/** A successful transaction in an address's history, by default after `request()` was created. */
function historyEntry(signature: string, blockTime: bigint | null = 1_800_000_200n) {
  return { signature, err: null, blockTime };
}

const insertNetworkFee = vi.spyOn(networkFees, "insertNetworkFee").mockResolvedValue(1);
/** A fee the owner paid, against the attempt that submitted the action. */
const recordedFee = {
  attemptId: "request-key",
  organizationId: "org_test",
  lamports: "5000",
  feePayer: OWNER,
  blockTime: "1700000000",
};

function fakeLedger(current: EarnVaultWithdrawalRequestRow) {
  return {
    getById: vi.fn().mockResolvedValue(current),
    isRequestFencedByCurrentRedemptionRelease: vi.fn().mockResolvedValue(false),
    observeExpiredUnknownSignature: vi.fn().mockResolvedValue("repeat"),
    advanceAction: vi.fn().mockResolvedValue(null),
    advanceRequest: vi.fn().mockResolvedValue(null),
    failActionAndRecoverRequest: vi.fn().mockResolvedValue(null),
  } as unknown as EarnVaultWithdrawalRequestsRepository;
}

function cancellationHistory(receipt: ReturnType<typeof historicalTransaction> | null) {
  return {
    getTransaction: vi.fn().mockReturnValue({ send: vi.fn().mockResolvedValue(receipt) }),
    getSignaturesForAddress: vi.fn(),
  };
}

const emptyRpc = {
  getTransaction: vi.fn(),
  getSignaturesForAddress: vi.fn(),
};

/** Sweep work runs inside its environment's cluster scope, as the Worker opens it. */
function inSandboxScope<T>(work: () => Promise<T>): Promise<T> {
  return runInClusterScope({ projectId: null, environment: "sandbox" }, work);
}

describe("queued withdrawal reconciliation", () => {
  const clusterRpc = installClusterRpcResponder();

  beforeEach(() => {
    enableCorroboratingTestRpc();
    vi.clearAllMocks();
    vi.spyOn(custodyReceipts, "asyncCustodySignatures").mockResolvedValue(new Set());
    provider.client = null;
    parProvider.client = null;
  });

  it("uses the last authenticated creation in the newest transaction and refuses incomplete logs", async () => {
    const current = parRequest();
    const event = {
      requestAddress: current.request_address,
      owner: OWNER,
      intermediateAmount: "3",
      intermediateMint: INTERMEDIATE_MINT,
      occurredAt: "1700000000",
    };
    const client = {
      decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue([
        { ...event, kind: "redemptionCancelled" },
        { ...event, kind: "redemptionRequested" },
      ]),
    };
    clusterRpc.answer("getSignaturesForAddress", [
      { signature: "latest", slot: 123, err: null },
      { signature: "old", slot: 122, err: null },
    ]);
    const read = () =>
      inSandboxScope(() => currentRedemptionCycle(env, client, current, OWNER, "3"));
    clusterRpc.respond("getTransaction", ({ params }) => ({
      result: historicalTransaction(1700000000, null, String(params[0])),
    }));
    expect(await read()).toEqual({
      signature: "latest",
      amount: "3",
      mint: INTERMEDIATE_MINT,
      createdAt: "2023-11-14T22:13:20.000Z",
    });
    expect(client.decodeParRedemptionLifecycleEvents).toHaveBeenCalledTimes(1);
    const latest = historicalTransaction(1700000000, null, "latest");
    clusterRpc.respond("getTransaction", () => ({
      result: { ...latest, meta: { ...latest.meta, logMessages: ["Log truncated"] } },
    }));
    await expect(read()).rejects.toMatchObject({
      code: "RPC_UNAVAILABLE",
      message: expect.stringContaining("complete finalized creation evidence"),
    });
  });

  it.each(["getSignaturesForAddress", "getTransaction"])(
    "types a redemption check cut off in %s as an RPC timeout, which a caller can retry",
    async (slowRead) => {
      const limit = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      onTestFinished(() => timeout.mockRestore());
      clusterRpc.answer("getSignaturesForAddress", [{ signature: "latest", slot: 123, err: null }]);
      clusterRpc.respond(slowRead, () => {
        const elapsed = new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError"
        );
        limit.abort(elapsed);
        throw elapsed;
      });
      const client = { decodeParRedemptionLifecycleEvents: vi.fn() };
      await expect(
        inSandboxScope(() => currentRedemptionCycle(env, client, parRequest(), OWNER, "3"))
      ).rejects.toBeInstanceOf(RpcTimeoutError);
      expect(client.decodeParRedemptionLifecycleEvents).not.toHaveBeenCalled();
    }
  );

  describe("which redemption a cancellation closed", () => {
    const RELEASE = "1".repeat(64);
    const lifecycle = (kind: "redemptionRequested" | "redemptionCancelled", amount = "3") => ({
      kind,
      requestAddress: PAR_REQUEST_ADDRESS,
      owner: OWNER,
      intermediateAmount: amount,
      intermediateMint: INTERMEDIATE_MINT,
      occurredAt: "1700000000",
    });
    function prove(
      history: Array<{ signature: string; err: string | null }>,
      events: Array<ReturnType<typeof lifecycle>>
    ) {
      clusterRpc.answer("getSignaturesForAddress", history);
      clusterRpc.respond("getTransaction", ({ params }) => ({
        result: historicalTransaction(1_700_000_000, null, String(params[0])),
      }));
      return inSandboxScope(() =>
        releasedRedemptionCreation(
          env,
          { decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue(events) },
          parRequest(),
          { signature: RELEASE, owner: OWNER, amount: "3", reviewedCreation: "reviewed" }
        )
      );
    }
    const receiptReads = () => clusterRpc.calls.filter(({ method }) => method === "getTransaction");

    it("takes the reviewed one when nothing succeeded after it, with no receipt read", async () => {
      await expect(
        prove(
          [
            { signature: "bounced", err: "AccountNotFound" },
            { signature: "reviewed", err: null },
          ],
          []
        )
      ).resolves.toBe("reviewed");
      expect(receiptReads()).toHaveLength(0);
      // Kit leaves the default commitment off the wire, so none named means finalized.
      expect(
        clusterRpc.requests.find(({ method }) => method === "getSignaturesForAddress")?.params
      ).toEqual([PAR_REQUEST_ADDRESS, { before: RELEASE, limit: 16 }]);
    });

    it("names the replacement the cancellation closed instead", async () => {
      await expect(
        prove(
          [
            { signature: "replacement", err: null },
            { signature: "reviewed", err: null },
          ],
          [lifecycle("redemptionRequested")]
        )
      ).resolves.toBe("replacement");
      // One receipt, read from both providers.
      expect(receiptReads()).toHaveLength(2);
    });

    it.each([
      ["the newest event is a cancellation", [lifecycle("redemptionCancelled")]],
      ["the newest creation is another amount", [lifecycle("redemptionRequested", "4")]],
      ["no transaction authenticates an event", []],
    ])("proves nothing when %s", async (_case, events) => {
      await expect(prove([{ signature: "later", err: null }], events)).resolves.toBeNull();
    });

    it("proves nothing from an empty history", async () => {
      await expect(prove([], [])).resolves.toBeNull();
    });

    it("throws while the history has no complete logs", async () => {
      clusterRpc.answer("getSignaturesForAddress", [{ signature: "later", err: null }]);
      const latest = historicalTransaction(1_700_000_000, null, "later");
      clusterRpc.respond("getTransaction", () => ({
        result: { ...latest, meta: { ...latest.meta, logMessages: ["Log truncated"] } },
      }));
      await expect(
        inSandboxScope(() =>
          releasedRedemptionCreation(
            env,
            { decodeParRedemptionLifecycleEvents: vi.fn() },
            parRequest(),
            { signature: RELEASE, owner: OWNER, amount: "3", reviewedCreation: null }
          )
        )
      ).rejects.toMatchObject({ code: "RPC_UNAVAILABLE" });
    });
  });

  describe.each([true, false])("late par submissions with own lease held: %s", (leaseHeld) => {
    it.each([
      null,
      "1699999800",
      "1700000001",
      "busy",
      "failed",
      "not_landed",
      "expired_unknown",
    ] as const)(
      "checks finalized closing history %s before claiming a reusable PDA",
      async (closedAt) => {
        const current = parRequest();
        const input = signedRequestInput(current);
        const write = vi
          .fn<EarnVaultWithdrawalRequestsRepository["createSignedRequest"]>()
          .mockResolvedValue({ request: current, action: action(), replayed: false });
        if (!leaseHeld) write.mockRejectedValueOnce(new QueuedWithdrawalLeaseConflictError());
        clusterRpc.respond("getTransaction", ({ params }) => ({
          result:
            closedAt === "not_landed" || closedAt === "expired_unknown"
              ? null
              : historicalTransaction(
                  params[0] === "closing" ? Number(closedAt) : 1_700_000_000,
                  closedAt === "failed" ? "AccountNotFound" : null,
                  String(params[0])
                ),
        }));
        clusterRpc.answer("getBlockHeight", closedAt === "expired_unknown" ? 2 : 1);
        let history: Array<{ signature: string; err: null }>;
        let transactionReads: number;
        switch (closedAt) {
          case "busy":
            history = Array.from({ length: 16 }, (_, index) => ({
              signature: `mention-${index}`,
              err: null,
            }));
            transactionReads = 17;
            break;
          case null:
          case "failed":
          case "not_landed":
          case "expired_unknown":
            history = [];
            transactionReads = 1;
            break;
          case "1699999800":
          case "1700000001":
            history = [{ signature: "closing", err: null }];
            transactionReads = 2;
            break;
          default: {
            const exhaustive: never = closedAt;
            throw new Error(`Unexpected recovery case ${exhaustive}`);
          }
        }
        clusterRpc.answer("getSignaturesForAddress", history);
        parProvider.client = {
          decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue(
            closedAt === "busy"
              ? []
              : [
                  {
                    kind: "redemptionCancelled",
                    requestAddress: PAR_REQUEST_ADDRESS,
                    owner: OWNER,
                    intermediateMint: INTERMEDIATE_MINT,
                    intermediateAmount: "10.25",
                    occurredAt: closedAt,
                  },
                ]
          ),
        };
        const pending = inSandboxScope(() =>
          recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input)
        );
        if (closedAt === "failed" || closedAt === "expired_unknown") {
          await expect(pending).rejects.toMatchObject({
            code: closedAt === "failed" ? "TRANSACTION_FAILED" : "SERVICE_UNAVAILABLE",
          });
          expect(write).not.toHaveBeenCalled();
          expect(clusterRpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(
            2
          );
          return;
        }
        if (closedAt === "not_landed") {
          if (leaseHeld) {
            await expect(pending).resolves.toMatchObject({ alreadyFinalized: false });
          } else {
            await expect(pending).rejects.toMatchObject({ code: "CONFLICT" });
          }
          expect(write).toHaveBeenCalledTimes(1);
          expect(clusterRpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(
            2
          );
          return;
        }
        if (closedAt === "1700000001" || closedAt === "busy") {
          await expect(pending).rejects.toMatchObject({
            code: closedAt === "busy" ? "SERVICE_UNAVAILABLE" : "CONFLICT",
          });
          expect(write).not.toHaveBeenCalled();
        } else {
          await expect(pending).resolves.toMatchObject({ alreadyFinalized: true });
          expect(write).toHaveBeenCalledTimes(leaseHeld ? 1 : 2);
        }
        const read = clusterRpc.requests.find(
          (request) => request.method === "getSignaturesForAddress"
        );
        expect(read?.params).toEqual([
          PAR_REQUEST_ADDRESS,
          expect.objectContaining({ until: "request-signature", limit: 16 }),
        ]);
        expect(clusterRpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(
          transactionReads * 2
        );
      }
    );
  });

  it("does not claim a redemption from another transaction's failure", async () => {
    const input = signedRequestInput(parRequest());
    const write = vi.fn<EarnVaultWithdrawalRequestsRepository["createSignedRequest"]>();
    clusterRpc.answer(
      "getTransaction",
      historicalTransaction(1_700_000_000, "AccountNotFound", "other")
    );
    await expect(
      inSandboxScope(() =>
        recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input)
      )
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(write).not.toHaveBeenCalled();
    expect(clusterRpc.calls.filter(({ method }) => method === "getTransaction")).toHaveLength(2);
  });

  it("rejects foreign async creation evidence before recording a solver request", async () => {
    const input = signedRequestInput(request());
    const write = vi.fn<EarnVaultWithdrawalRequestsRepository["createSignedRequest"]>();
    await expect(
      inSandboxScope(() =>
        recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input, {
          signature: "other",
          executionResultKnown: true,
          err: null,
          blockTime: 1_700_000_000n,
        })
      )
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(write).not.toHaveBeenCalled();
    expect(clusterRpc.calls).toHaveLength(0);
  });

  it("reuses verified async creation evidence while still checking live redemption closure history", async () => {
    const current = parRequest();
    const input = signedRequestInput(current);
    const write = vi
      .fn<EarnVaultWithdrawalRequestsRepository["createSignedRequest"]>()
      .mockResolvedValue({ request: current, action: action(), replayed: false });
    clusterRpc.answer("getSignaturesForAddress", []);
    parProvider.client = { decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue([]) };
    const evidence = {
      signature: input.signature,
      executionResultKnown: true,
      err: null,
      blockTime: 1_700_000_000n,
    };
    await expect(
      inSandboxScope(() =>
        recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input, evidence)
      )
    ).resolves.toMatchObject({ alreadyFinalized: true });
    expect(write).toHaveBeenCalledExactlyOnceWith({ ...input, chainFinalized: true });
    expect(clusterRpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(0);
    expect(clusterRpc.calls.filter((call) => call.method === "getBlockHeight")).toHaveLength(0);
    expect(
      clusterRpc.calls.filter((call) => call.method === "getSignaturesForAddress")
    ).toHaveLength(1);

    clusterRpc.answer("getSignaturesForAddress", [{ signature: "closing", err: null }]);
    clusterRpc.answer("getTransaction", historicalTransaction(1_700_000_001, null, "closing"));
    parProvider.client = {
      decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue([
        {
          kind: "redemptionCancelled",
          requestAddress: PAR_REQUEST_ADDRESS,
          owner: OWNER,
          intermediateMint: INTERMEDIATE_MINT,
          intermediateAmount: "10.25",
          occurredAt: "1700000001",
        },
      ]),
    };
    await expect(
      inSandboxScope(() =>
        recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input, evidence)
      )
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "missing", result: null, code: "CONFLICT", statusCode: 409 },
    {
      name: "foreign success",
      result: historicalTransaction(1_700_000_000, null, "other"),
      code: "CONFLICT",
      statusCode: 409,
    },
    {
      name: "unknown execution",
      result: { ...historicalTransaction(), meta: null },
      code: "CONFLICT",
      statusCode: 409,
    },
    {
      name: "finalized failure",
      result: historicalTransaction(1_700_000_000, "AccountNotFound"),
      code: "TRANSACTION_FAILED",
      statusCode: 400,
    },
    { name: "finalized success", result: historicalTransaction(), code: null, statusCode: 200 },
  ])("classifies $name before reclaiming a queue build", async ({ result, code, statusCode }) => {
    const current = request();
    const input = signedRequestInput(current);
    const write = vi
      .fn<EarnVaultWithdrawalRequestsRepository["createSignedRequest"]>()
      .mockRejectedValueOnce(new QueuedWithdrawalLeaseConflictError())
      .mockResolvedValue({ request: current, action: action(), replayed: false });
    clusterRpc.respond("getTransaction", () => ({ result }));

    const pending = inSandboxScope(() =>
      recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input)
    );
    if (code !== null) {
      await expect(pending).rejects.toMatchObject({ code, statusCode });
      expect(write).toHaveBeenCalledTimes(1);
    } else {
      await expect(pending).resolves.toMatchObject({ alreadyFinalized: true });
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenLastCalledWith({
        ...input,
        chainFinalized: false,
        recoverFinalizedWalletBuild: true,
      });
    }
    expect(clusterRpc.requests.filter((call) => call.method === "getTransaction")).toHaveLength(2);
  });

  it.each([
    "par_creation",
    "queue_creation",
    "par_history",
    "par_closing_transaction",
    "par_height",
  ] as const)("sanitizes a %s RPC outage without reclaiming the build", async (stage) => {
    const current = stage === "queue_creation" ? request() : parRequest();
    const input = signedRequestInput(current);
    const write = vi
      .fn<EarnVaultWithdrawalRequestsRepository["createSignedRequest"]>()
      .mockResolvedValue({ request: current, action: action(), replayed: false });
    if (stage === "queue_creation") {
      write.mockRejectedValueOnce(new QueuedWithdrawalLeaseConflictError());
    }
    const unavailable = { error: { code: -32603, message: "Private RPC endpoint is unavailable" } };
    clusterRpc.respond("getTransaction", ({ params }) => {
      switch (stage) {
        case "par_creation":
        case "queue_creation":
          return unavailable;
        case "par_height":
          return { result: null };
        case "par_history":
          return { result: historicalTransaction() };
        case "par_closing_transaction":
          return params[0] === "closing" ? unavailable : { result: historicalTransaction() };
        default: {
          const exhaustive: never = stage;
          throw new Error(`Unexpected recovery stage ${exhaustive}`);
        }
      }
    });
    clusterRpc.respond("getSignaturesForAddress", () =>
      stage === "par_history" ? unavailable : { result: [{ signature: "closing", err: null }] }
    );
    clusterRpc.respond("getBlockHeight", () => unavailable);
    parProvider.client = { decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue([]) };

    await expect(
      inSandboxScope(() =>
        recordSignedWalletQueuedRequest(env, { createSignedRequest: write }, input)
      )
    ).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      statusCode: 503,
      message: "Earn provider is temporarily unavailable. Try again.",
    });
    expect(write).toHaveBeenCalledTimes(stage === "queue_creation" ? 1 : 0);
    expect(write).not.toHaveBeenCalledWith(
      expect.objectContaining({ recoverFinalizedWalletBuild: true })
    );
  });

  it("keeps finalized provider-owned actions pending through a history miss beyond the input lifetime", async () => {
    vi.mocked(custodyReceipts.asyncCustodySignatures).mockResolvedValueOnce(
      new Set([action().signature])
    );
    const ledger = fakeLedger(request());
    await expect(
      inSandboxScope(() =>
        reconcileAction(env, ledger, action(), null, {
          rpc: createClusterRpc(),
          currentHeight: 999n,
        })
      )
    ).resolves.toBe("unchanged");
    expect(ledger.advanceAction).not.toHaveBeenCalled();
    expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("backs pending provider reads off without adding delay past maturity", () => {
    const now = Date.parse("2026-09-22T12:00:00.000Z");
    expect(nextQueuedWithdrawalCheckAt("pending", String(now / 1_000 + 30), now)).toBe(
      "2026-09-22T12:01:00.000Z"
    );
    expect(nextQueuedWithdrawalCheckAt("pending", String(now / 1_000 + 600), now)).toBe(
      "2026-09-22T12:10:00.000Z"
    );
    expect(nextQueuedWithdrawalCheckAt("pending", String(now / 1_000 + 3_600), now)).toBe(
      "2026-09-22T12:15:00.000Z"
    );
    expect(nextQueuedWithdrawalCheckAt("fulfillable", "0", now)).toBe("2026-09-22T12:01:00.000Z");
    expect(nextQueuedWithdrawalCheckAt("fulfilled", "0", now)).toBeNull();
  });

  it("claims each open request only when the prior request has finished", async () => {
    const events: string[] = [];
    const due = [request({ id: "request-1" }), request({ id: "request-2" })];
    const claimOpenRequests = vi.fn(async () => {
      events.push("claim");
      return due.splice(0, 1);
    });

    await expect(
      inSandboxScope(() =>
        visitOpenRequestsJustInTime({ claimOpenRequests }, 3, async (row) => {
          events.push(`start:${row.id}`);
          await Promise.resolve();
          events.push(`finish:${row.id}`);
        })
      )
    ).resolves.toBe(2);

    expect(claimOpenRequests).toHaveBeenCalledTimes(3);
    expect(claimOpenRequests).toHaveBeenCalledWith({ environment: "sandbox", limit: 1 });
    expect(events).toEqual([
      "claim",
      "start:request-1",
      "finish:request-1",
      "claim",
      "start:request-2",
      "finish:request-2",
      "claim",
    ]);
  });

  function offlineVeda() {
    const unexpected = async (): Promise<never> => {
      throw new Error("Receipt decoding must stay offline");
    };
    return new VedaVaultDirectClient(unexpected, unexpected);
  }

  // USDC PRIME on Dec 18. Keep the actual Anchor event bytes and vary the emitter.
  const queueProgram = "DcUCQaCoHqdq1F2UjRry8uBKGFxG9qXScVxdydsEo4Jh";
  const solverEventData =
    "TDnKDSh5uyn9oBkmxuWioZskQoV3DvqY6i2Y2dvfTVs1UeXNLYgfa2iH4iuB8XWHigPuJRJe4XLJ2uBcuuAbom2iBTfEFNh2bEyJSgLuVRTP7mLDnRhCLZ5Ny7M4zgRjzBAoMri7xshBAMdVdef8mAG71TAetbsK65sjkGCdBhiCWGsbPzVxpcysz3GRjABGVw6ZExnJyVM41oAxKsuXryYVType4mYVAGY4jjkYPajyhH8WF8PyrFa3cdosBWSaRCMjkBngk4pwVj5Avs5axRHxgKN5D1n6uXcqsNXaRgkRLaoBJx5437tcisSis";

  function solverRequest() {
    return request({
      environment: "production",
      vault_address: "DGeRAzJtHf3uCtTYq1juFdZA4WdmRGVaq68HYJmFVP86",
      request_address: "23yErkGLvhCD5HY1f9B7YhPnvFQpE8pKt1jp8TrhYWkY",
      owner_address: "DuaUxzjWuXb4thmBFcFwxawyCRjkyjwcQs6RsVcE5Mtt",
      token_mint: WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address,
      nonce: "0",
      shares: "0.998522",
      quoted_assets: "0.999999",
    });
  }

  it("projects a finalized Veda solver CPI even when no lifecycle logs exist", async () => {
    const signature =
      "5PSYHmCid31V6RCnkKPs5svG3YbQJmbpCey9acdDE1XkKS9Ub8niDCFd5psZnmKrbNkXK3u99eFUDvvwKeKY6rgT";
    const program = queueProgram;
    const foreign = "11111111111111111111111111111111";
    const current = solverRequest();
    const client = offlineVeda();
    const eventLog =
      "Program data: " +
      Buffer.from(getBase58Encoder().encode(solverEventData)).subarray(8).toString("base64");
    const lookup = (
      emitter: string,
      logMessages: string[] | null = null,
      payload: string | null = solverEventData
    ) => {
      clusterRpc.answer("getSignaturesForAddress", [{ signature, err: null }]);
      clusterRpc.answer("getTransaction", {
        transaction: { signatures: [signature], message: { accountKeys: [foreign] } },
        meta: {
          err: null,
          logMessages,
          loadedAddresses: { writable: [], readonly: [emitter] },
          innerInstructions:
            payload === null ? null : [{ instructions: [{ programIdIndex: 1, data: payload }] }],
        },
      });
      return runInClusterScope({ projectId: null, environment: current.environment }, () =>
        findClosingEvent(env, createClusterRpc(), current, client)
      );
    };
    await expect(
      lookup(foreign, [
        `Program ${program} invoke [1]`,
        `Program ${foreign} invoke [2]`,
        eventLog,
        `Program ${foreign} success`,
        `Program ${program} success`,
      ])
    ).resolves.toBeNull();
    await expect(lookup(program, [], `1${solverEventData}`)).resolves.toBeNull();
    await expect(lookup(foreign)).rejects.toThrow(/no readable finalized receipt/);
    await expect(
      lookup(
        program,
        [`Program ${program} invoke [1]`, eventLog, `Program ${program} success`],
        null
      )
    ).resolves.toMatchObject({ event: { kind: "withdrawalFulfilled", assetsPaid: "0.999999" } });
    const closing = await lookup(program);
    if (!closing) throw new Error("No solver fulfillment");
    assertClosingIdentity(current, closing.event);
    const ledger = fakeLedger(current);
    await projectClosingEvent(ledger, current, closing);
    expect(ledger.advanceRequest).toHaveBeenCalledTimes(1);
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: "fulfilled",
        closingSignature: signature,
        assetsPaid: "0.999999",
        nonce: "0",
      })
    );
  });

  function closedSolverHistory() {
    const current = solverRequest();
    const ledger = fakeLedger(current);
    const client = offlineVeda();
    provider.client = {
      readQueuedWithdrawalRequest: vi.fn().mockResolvedValue({
        requestAddress: current.request_address,
        status: "closedOrUnknown",
        request: null,
      }),
      decodeQueuedWithdrawalLifecycleEvents:
        client.decodeQueuedWithdrawalLifecycleEvents.bind(client),
    };
    const sweep = () =>
      runInClusterScope({ projectId: null, environment: current.environment }, () =>
        reconcileAction(env, ledger, action({ environment: current.environment }), null, {
          rpc: createClusterRpc({ corroborateFinalizedReceipts: true }),
          currentHeight: 2n,
        })
      );
    return { current, ledger, sweep };
  }

  it.each<{ name: string; fields: Record<string, JsonRpcResult> }>([
    {
      name: "an unresolved lookup-table program",
      fields: {
        innerInstructions: [
          { index: 0, instructions: [{ programIdIndex: 1, accounts: [], data: solverEventData }] },
        ],
      },
    },
    { name: "null inner instructions", fields: { innerInstructions: null } },
    { name: "omitted inner instructions", fields: {} },
    { name: "truncated logs", fields: { innerInstructions: [], logMessages: ["Log truncated"] } },
  ])("never records an absent create from solver history with $name", async ({ fields }) => {
    const { current, ledger, sweep } = closedSolverHistory();
    const receipt = historicalTransaction(1_700_000_000, null, "closing");
    const message = {
      ...receipt.transaction.message,
      accountKeys: [PAR_REQUEST_ADDRESS],
      addressTableLookups: [
        { accountKey: current.vault_address, writableIndexes: [], readonlyIndexes: [0] },
      ],
    };
    clusterRpc.answer("getSignaturesForAddress", [{ signature: "closing", err: null, slot: 123 }]);
    clusterRpc.respond("getTransaction", ({ params }) => ({
      result:
        params[0] === "closing"
          ? {
              ...receipt,
              transaction: { ...receipt.transaction, message },
              meta: { ...receipt.meta, ...fields },
            }
          : null,
    }));
    await expect(sweep()).rejects.toThrow(/no readable finalized/);
    await expect(sweep()).rejects.toThrow(/no readable finalized/);
    expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
    expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
  });

  it.each([1, 8, 1_000])(
    "settles a solver fill after %i newer signatures with incomplete evidence",
    async (count) => {
      const { ledger, sweep } = closedSolverHistory();
      // Fill a whole page without issuing 1,000 receipt reads.
      const newer = Array.from({ length: count }, (_, i) => ({
        signature: `newer-${i}`,
        err: count === 1_000 && i > 0 ? "AccountInUse" : null,
        slot: 124,
      }));
      const fill = { signature: "fill", err: null, slot: 123 };
      clusterRpc.respond("getSignaturesForAddress", ({ params }) => {
        if (count < 1_000) return { result: [...newer, fill] };
        const options = params[1];
        return {
          result: options && typeof options === "object" && "before" in options ? [fill] : newer,
        };
      });
      clusterRpc.respond("getTransaction", ({ params }) => {
        const signature = String(params[0]);
        if (signature === action().signature || signature === "newer-1") return { result: null };
        if (signature === "newer-2") {
          return { error: { code: -32603, message: "Receipt unavailable" } };
        }
        const receipt = historicalTransaction(1_700_000_000, null, signature);
        if (signature !== fill.signature) return { result: receipt };
        return {
          result: {
            ...receipt,
            meta: {
              ...receipt.meta,
              loadedAddresses: { writable: [], readonly: [queueProgram] },
              innerInstructions: [
                {
                  index: 0,
                  instructions: [{ programIdIndex: 0, accounts: [], data: solverEventData }],
                },
              ],
            },
          },
        };
      });
      await expect(sweep()).resolves.toBe("advanced");
      expect(ledger.advanceRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          toStatus: "fulfilled",
          closingSignature: "fill",
          closingSlot: "123",
          assetsPaid: "0.999999",
        })
      );
      expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
    }
  );

  it("decodes closing history with bounded parallel transaction reads", async () => {
    let active = 0;
    let maxActive = 0;
    const rpc = {
      getTransaction: vi.fn((signature: string) => ({
        send: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active -= 1;
          return {
            transaction: { signatures: [signature] },
            meta: { err: null, logMessages: [signature], innerInstructions: [] },
          };
        },
      })),
      getSignaturesForAddress: vi.fn(() => ({ send: async () => history })),
    };
    const client = {
      decodeQueuedWithdrawalLifecycleEvents: vi.fn(
        async (
          _ctx: unknown,
          input: { receipt: { meta: { logMessages: readonly string[] } } }
        ) => ({
          conclusive: true,
          events:
            input.receipt.meta.logMessages[0] === "history-9"
              ? [
                  {
                    kind: "withdrawalFulfilled",
                    requestAddress: PAR_REQUEST_ADDRESS,
                    owner: OWNER,
                    nonce: "7",
                    assetMint: TOKEN_MINT,
                    sharesBurned: "10",
                    assetsPaid: "9.8",
                    fulfilledAt: "1700000200",
                  },
                ]
              : [],
        })
      ),
    };
    const history = Array.from({ length: 12 }, (_, index) => ({
      signature: `history-${index}`,
      err: null,
    }));

    await expect(
      findClosingEvent(
        env,
        rpc as never,
        request({ request_address: PAR_REQUEST_ADDRESS }),
        client as never
      )
    ).resolves.toMatchObject({ signature: "history-9" });
    expect(maxActive).toBe(8);
    expect(rpc.getTransaction).toHaveBeenCalledTimes(12);
  });

  it("recovers a live request PDA when signature history is missing after expiry", async () => {
    const current = request();
    const ledger = fakeLedger(current);
    provider.client = {
      readQueuedWithdrawalRequest: vi.fn().mockResolvedValue({
        requestAddress: REQUEST_ADDRESS,
        status: "pending",
        request: {
          requestAddress: REQUEST_ADDRESS,
          providerReference: VAULT,
          owner: OWNER,
          nonce: "7",
          assetMint: TOKEN_MINT,
          shares: "10",
          assets: "9.8",
          creationTimestamp: "1700000001",
          maturityTimestamp: "1700000061",
          deadlineTimestamp: "1700000121",
          status: "pending",
        },
      }),
    };

    await expect(
      reconcileAction(env, ledger, action(), null, {
        rpc: emptyRpc as never,
        currentHeight: 2n,
      })
    ).resolves.toBe("advanced");
    expect(ledger.advanceAction).toHaveBeenCalledWith(
      expect.objectContaining({ toStatus: "submitted" })
    );
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: "pending",
        nonce: "7",
        quotedAssets: "9.8",
        maturityTimestamp: "1700000061",
        deadlineTimestamp: "1700000121",
      })
    );
  });

  it.each([
    { receipt: null, code: "TRANSACTION_EXPIRED" },
    {
      receipt: historicalTransaction(1_700_000_000, "AccountNotFound"),
      code: "TRANSACTION_FAILED",
    },
  ])(
    "classifies an unknown cancellation as $code when the queue is still live",
    async ({ receipt, code }) => {
      const rpc = cancellationHistory(receipt);
      const current = request({ status: "cancelling", nonce: "7" });
      const ledger = fakeLedger(current);
      provider.client = {
        readQueuedWithdrawalRequest: vi.fn().mockResolvedValue({
          requestAddress: REQUEST_ADDRESS,
          status: "expiredCancelable",
          request: {
            requestAddress: REQUEST_ADDRESS,
            providerReference: VAULT,
            owner: OWNER,
            nonce: "7",
            assetMint: TOKEN_MINT,
            shares: "10",
            assets: "9.9",
            creationTimestamp: "1700000000",
            maturityTimestamp: "1700000060",
            deadlineTimestamp: "1700000120",
            status: "expiredCancelable",
          },
        }),
      };

      await expect(
        reconcileAction(env, ledger, action({ action: "cancel" }), null, { rpc, currentHeight: 2n })
      ).resolves.toBe("failed");
      expect(rpc.getTransaction).toHaveBeenCalledExactlyOnceWith(
        action().signature,
        expect.objectContaining({ commitment: "finalized" })
      );
      expect(ledger.failActionAndRecoverRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: "earn_vault_withdrawal_action_test",
          failureCode: code,
          ...(receipt ? { failureReason: "AccountNotFound" } : { nonce: "7", quotedAssets: "9.9" }),
        })
      );
      expect(ledger.advanceAction).not.toHaveBeenCalled();
      expect(ledger.advanceRequest).not.toHaveBeenCalled();
    }
  );

  describe.each(["solver_queue", "operator_redemption"] as const)(
    "expired %s creates",
    (mechanism) => {
      function absentRequest(overrides: Partial<EarnVaultWithdrawalRequestRow> = {}) {
        const current =
          mechanism === "operator_redemption"
            ? parRequest(overrides)
            : request({ request_address: PAR_REQUEST_ADDRESS, ...overrides });
        const lookup = {
          requestAddress: current.request_address,
          status: "closedOrUnknown",
          request: null,
        };
        if (mechanism === "operator_redemption") {
          parProvider.client = {
            readParRedemptionRequest: vi.fn().mockResolvedValue(lookup),
            decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue([]),
          };
        } else {
          provider.client = {
            readQueuedWithdrawalRequest: vi.fn().mockResolvedValue(lookup),
            decodeQueuedWithdrawalLifecycleEvents: vi
              .fn()
              .mockResolvedValue({ events: [], conclusive: true }),
          };
        }
        return current;
      }

      /** A node that never saw the creation, which it therefore refuses as a history bound. */
      function absentHistory() {
        return {
          getTransaction: vi.fn().mockReturnValue({ send: vi.fn().mockResolvedValue(null) }),
          getSignaturesForAddress: vi
            .fn()
            .mockImplementation((_address: string, options?: { until?: string }) => ({
              send: async () => {
                if (options?.until === undefined) return [];
                throw new SolanaError(
                  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_FILTER_TRANSACTION_NOT_FOUND,
                  { __serverMessage: `Transaction ${options.until} not found` }
                );
              },
            })),
        };
      }

      it.each(["requested", "submitted"] as const)(
        "releases a never-broadcast %s create after two corroborated observations",
        async (status) => {
          const current = absentRequest();
          const ledger = fakeLedger(current);
          vi.mocked(ledger.observeExpiredUnknownSignature)
            .mockResolvedValueOnce("first")
            .mockResolvedValueOnce("repeat");
          vi.mocked(ledger.failActionAndRecoverRequest).mockResolvedValue({
            action: action({ status: "failed" }),
            request: { ...current, status: "failed" },
          });
          const rpc = absentHistory();
          const chain = { rpc, currentHeight: 2n };
          await expect(reconcileAction(env, ledger, action({ status }), null, chain)).resolves.toBe(
            "unchanged"
          );
          expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
          await expect(reconcileAction(env, ledger, action({ status }), null, chain)).resolves.toBe(
            "failed"
          );
          expect(rpc.getTransaction).toHaveBeenCalledTimes(2);
          expect(rpc.getSignaturesForAddress).toHaveBeenCalledTimes(2);
          expect(ledger.failActionAndRecoverRequest).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ failureCode: "TRANSACTION_EXPIRED" })
          );
          expect(broadcast).not.toHaveBeenCalled();
        }
      );

      it("defers a history outage without recording negative evidence", async () => {
        const ledger = fakeLedger(absentRequest());
        const rpc = absentHistory();
        rpc.getTransaction.mockReturnValue({
          send: vi.fn().mockRejectedValue(new Error("history unavailable")),
        });
        await expect(
          reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
        ).rejects.toThrow("history unavailable");
        expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
        expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
      });

      it("keeps provider-proven requests when both PDA and history are unavailable", async () => {
        const ledger = fakeLedger(absentRequest({ creation_timestamp: "1700000000" }));
        const rpc = absentHistory();
        await expect(
          reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
        ).resolves.toBe("unchanged");
        expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
        expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
      });

      it.each([true, null] as const)(
        "retains a closed request with provider-observation state %s",
        async (providerStateObserved) => {
          const ledger = fakeLedger(
            absentRequest({
              status: "closed_or_unknown",
              provider_state_observed: providerStateObserved,
            })
          );
          const rpc = absentHistory();
          await expect(
            reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
          ).resolves.toBe("unchanged");
          expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
          expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
        }
      );

      it("does not count incomplete closing history as negative evidence", async () => {
        const ledger = fakeLedger(absentRequest());
        const rpc = absentHistory();
        rpc.getSignaturesForAddress.mockReturnValue({
          send: vi.fn().mockResolvedValue([historyEntry("unreadable-history")]),
        });
        await expect(
          reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
        ).rejects.toThrow(/no readable finalized/);
        expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
        expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
      });

      it.each([{ signatures: [] }, { signatures: ["other", "closing"] }])(
        "rejects closing logs without the expected first signature ($signatures)",
        async ({ signatures }) => {
          const ledger = fakeLedger(absentRequest());
          const rpc = absentHistory();
          rpc.getSignaturesForAddress.mockReturnValue({
            send: vi.fn().mockResolvedValue([historyEntry("closing")]),
          });
          rpc.getTransaction.mockReturnValue({
            send: vi
              .fn()
              .mockResolvedValue({ ...historicalTransaction(), transaction: { signatures } }),
          });
          await expect(
            reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
          ).rejects.toThrow("does not match the requested signature");
          expect(rpc.getTransaction).toHaveBeenCalledTimes(1);
          expect(ledger.advanceRequest).not.toHaveBeenCalled();
          expect(ledger.advanceAction).not.toHaveBeenCalled();
          expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
          expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
        }
      );

      it("does not release the request for another transaction's failed creation", async () => {
        const ledger = fakeLedger(absentRequest());
        const rpc = absentHistory();
        rpc.getTransaction.mockReturnValue({
          send: vi
            .fn()
            .mockResolvedValue(historicalTransaction(1_700_000_000, "AccountNotFound", "other")),
        });
        await expect(
          reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
        ).rejects.toThrow("does not match the requested signature");
        expect(rpc.getTransaction).toHaveBeenCalledTimes(1);
        expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
        expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
      });

      it("does not fail a historical transaction whose execution result is missing", async () => {
        const ledger = fakeLedger(absentRequest());
        const rpc = absentHistory();
        rpc.getTransaction.mockReturnValue({
          send: vi.fn().mockResolvedValue({ ...historicalTransaction(), meta: null }),
        });
        await expect(
          reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
        ).rejects.toThrow("no historical execution result");
        expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
        expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
        expect(insertNetworkFee).not.toHaveBeenCalled();
      });

      it("recovers successful finalized creation history with one transaction read", async () => {
        const current = absentRequest();
        const ledger = fakeLedger(current);
        const closed = {
          requestAddress: current.request_address,
          status: "closedOrUnknown",
          request: null,
        };
        if (mechanism === "operator_redemption") {
          parProvider.client = {
            readParRedemptionRequest: vi.fn().mockResolvedValue(closed),
            decodeParRedemptionLifecycleEvents: vi.fn().mockResolvedValue([
              {
                kind: "redemptionRequested",
                requestAddress: current.request_address,
                owner: OWNER,
                intermediateMint: INTERMEDIATE_MINT,
                intermediateAmount: "10.25",
                occurredAt: "1700000000",
              },
            ]),
          };
        } else {
          provider.client = {
            readQueuedWithdrawalRequest: vi.fn().mockResolvedValue(closed),
            decodeQueuedWithdrawalLifecycleEvents: vi.fn().mockResolvedValue({
              conclusive: true,
              events: [
                {
                  kind: "withdrawalRequested",
                  requestAddress: current.request_address,
                  owner: OWNER,
                  nonce: "7",
                  assetMint: TOKEN_MINT,
                  shares: "10",
                  assets: "9.8",
                  creationTimestamp: "1700000000",
                  maturityTimestamp: "1700000060",
                  deadlineTimestamp: "1700000120",
                },
              ],
            }),
          };
        }
        const rpc = absentHistory();
        rpc.getTransaction.mockReturnValue({
          send: vi.fn().mockResolvedValue({
            transaction: { message: { accountKeys: [OWNER] }, signatures: [action().signature] },
            blockTime: 1_700_000_000,
            meta: { err: null, fee: 5_000n, logMessages: ["authenticated creation"] },
          }),
        });
        await expect(
          reconcileAction(env, ledger, action({ status: "submitted" }), null, {
            rpc,
            currentHeight: 2n,
          })
        ).resolves.toBe("advanced");
        expect(rpc.getTransaction).toHaveBeenCalledTimes(1);
        expect(ledger.advanceAction).toHaveBeenCalledWith(
          expect.objectContaining({ toStatus: "finalized" })
        );
        expect(ledger.advanceRequest).toHaveBeenCalledWith(
          expect.objectContaining({ creationTimestamp: "1700000000" })
        );
        expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
        expect(insertNetworkFee).toHaveBeenCalledExactlyOnceWith(expect.anything(), recordedFee);
      });
    }
  );

  it("recovers a submitted cancel that disappeared from signature history", async () => {
    const current = request({ status: "cancelling", nonce: "7" });
    const ledger = fakeLedger(current);
    provider.client = {
      readQueuedWithdrawalRequest: vi.fn().mockResolvedValue({
        requestAddress: REQUEST_ADDRESS,
        status: "expiredCancelable",
        request: {
          requestAddress: REQUEST_ADDRESS,
          providerReference: VAULT,
          owner: OWNER,
          nonce: "7",
          assetMint: TOKEN_MINT,
          shares: "10",
          assets: "9.9",
          creationTimestamp: "1700000000",
          maturityTimestamp: "1700000060",
          deadlineTimestamp: "1700000120",
          status: "expiredCancelable",
        },
      }),
    };

    await expect(
      reconcileAction(env, ledger, action({ action: "cancel", status: "submitted" }), null, {
        rpc: cancellationHistory(null),
        currentHeight: 2n,
      })
    ).resolves.toBe("failed");
    expect(ledger.observeExpiredUnknownSignature).not.toHaveBeenCalled();
    expect(ledger.failActionAndRecoverRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "earn_vault_withdrawal_action_test",
        failureCode: "TRANSACTION_EXPIRED",
        nonce: "7",
        quotedAssets: "9.9",
      })
    );
    expect(ledger.advanceAction).not.toHaveBeenCalled();
    expect(ledger.advanceRequest).not.toHaveBeenCalled();
  });

  it.each(["processed", "confirmed", undefined] as const)(
    "keeps a %s error retryable until the transaction is finalized",
    async (confirmationStatus) => {
      const ledger = fakeLedger(request());
      await expect(
        reconcileAction(
          env,
          ledger,
          action(),
          { err: "fork-local rejection", confirmationStatus } as never,
          { rpc: emptyRpc as never, currentHeight: 2n }
        )
      ).resolves.toBe("unchanged");
      expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
      expect(ledger.advanceAction).not.toHaveBeenCalled();
      expect(ledger.advanceRequest).not.toHaveBeenCalled();
    }
  );

  it.each(["request", "cancel"] as const)(
    "rebroadcasts the same submitted %s while its blockhash is valid",
    async (kind) => {
      const ledger = fakeLedger(request());
      let broadcastCluster: string | undefined;
      broadcast.mockImplementationOnce(async () => {
        broadcastCluster = currentClusterScope().cluster;
      });
      await expect(
        inSandboxScope(() =>
          reconcileAction(
            env,
            ledger,
            action({ action: kind, status: "submitted", last_valid_block_height: "10" }),
            null,
            { rpc: emptyRpc as never, currentHeight: 10n }
          )
        )
      ).resolves.toBe("rebroadcast");
      expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ bytes: Uint8Array.of(1) }));
      expect(broadcastCluster).toBe("devnet");
      expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
    }
  );

  it("handles a finalized rejection with one atomic action/request transition", async () => {
    const ledger = fakeLedger(request());
    const { transaction, ...receipt } = historicalTransaction(1_700_000_000, "AccountNotFound");
    clusterRpc.answer("getTransaction", {
      ...receipt,
      transaction: { ...transaction, message: { ...transaction.message, accountKeys: [OWNER] } },
    });
    await expect(
      inSandboxScope(() =>
        reconcileAction(
          env,
          ledger,
          action(),
          {
            slot: 123n,
            confirmations: null,
            err: "AccountNotFound",
            confirmationStatus: "finalized",
          },
          { rpc: createClusterRpc({ corroborateFinalizedReceipts: true }), currentHeight: 2n }
        )
      )
    ).resolves.toBe("failed");
    expect(ledger.failActionAndRecoverRequest).toHaveBeenCalledWith({
      actionId: "earn_vault_withdrawal_action_test",
      organizationId: "org_test",
      failureCode: "TRANSACTION_FAILED",
      failureReason: "AccountNotFound",
    });
    expect(ledger.advanceAction).not.toHaveBeenCalled();
    expect(ledger.advanceRequest).not.toHaveBeenCalled();
    // The network charged for the rejection too.
    expect(insertNetworkFee).toHaveBeenCalledExactlyOnceWith(expect.anything(), recordedFee);
  });

  it("dispatches finalized lifecycle decoding through a non-Veda provider capability", async () => {
    const current = request({ provider: "upshift" });
    const ledger = fakeLedger(current);
    const decodeQueuedWithdrawalLifecycleEvents = vi.fn().mockResolvedValue({
      conclusive: true,
      events: [
        {
          kind: "withdrawalRequested",
          requestAddress: REQUEST_ADDRESS,
          owner: OWNER,
          assetMint: TOKEN_MINT,
          nonce: "7",
          shares: "10",
          assets: "9.8",
          creationTimestamp: "1700000001",
          maturityTimestamp: "1700000061",
          deadlineTimestamp: "1700000121",
        },
      ],
    });
    provider.client = { decodeQueuedWithdrawalLifecycleEvents };
    const rpc = {
      getTransaction: vi.fn().mockReturnValue({
        send: vi.fn().mockResolvedValue({
          transaction: { signatures: [action().signature] },
          meta: { err: null, logMessages: ["provider-owned lifecycle log"] },
        }),
      }),
      getSignaturesForAddress: vi.fn(),
    };

    await expect(
      reconcileAction(
        env,
        ledger,
        action(),
        { err: null, confirmationStatus: "finalized" } as never,
        {
          rpc: rpc as never,
          currentHeight: null,
        }
      )
    ).resolves.toBe("advanced");

    expect(decodeQueuedWithdrawalLifecycleEvents).toHaveBeenCalledWith(
      expect.objectContaining({ environment: "sandbox" }),
      {
        providerReference: VAULT,
        requestAddress: REQUEST_ADDRESS,
        logsReadable: true,
        receipt: expect.objectContaining({
          meta: { err: null, logMessages: ["provider-owned lifecycle log"] },
        }),
        shareDecimals: 6,
        assetDecimals: 6,
      }
    );
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: "expired_cancelable",
        nonce: "7",
        quotedAssets: "9.8",
      })
    );
  });

  it("projects a finalized par request without changing its quoted asset amount", async () => {
    const current = parRequest();
    const ledger = fakeLedger(current);
    const decodeParRedemptionLifecycleEvents = vi.fn().mockResolvedValue([
      {
        kind: "redemptionRequested",
        requestAddress: PAR_REQUEST_ADDRESS,
        owner: OWNER,
        intermediateMint: INTERMEDIATE_MINT,
        intermediateAmount: "10.25",
        occurredAt: "1800000100",
      },
    ]);
    parProvider.client = { decodeParRedemptionLifecycleEvents };
    const rpc = {
      getTransaction: vi.fn().mockReturnValue({
        send: vi.fn().mockResolvedValue({
          transaction: { signatures: [action().signature] },
          blockTime: 1_800_000_100,
          slot: 151n,
          meta: {
            err: null,
            logMessages: ["authenticated Hastra lifecycle log"],
            preTokenBalances: [
              {
                owner: OWNER,
                mint: SHARE_MINT,
                uiTokenAmount: { amount: "25000000", decimals: 6 },
              },
            ],
          },
        }),
      }),
      getSignaturesForAddress: vi.fn(),
    };

    await expect(
      reconcileAction(
        env,
        ledger,
        action(),
        { err: null, confirmationStatus: "finalized" } as never,
        { rpc: rpc as never, currentHeight: null }
      )
    ).resolves.toBe("advanced");

    expect(decodeParRedemptionLifecycleEvents).toHaveBeenCalledWith(
      expect.objectContaining({ environment: "sandbox" }),
      expect.objectContaining({
        providerReference: VAULT,
        requestAddress: PAR_REQUEST_ADDRESS,
        blockTime: "1800000100",
        logs: ["authenticated Hastra lifecycle log"],
      })
    );
    const projection = vi.mocked(ledger.advanceRequest).mock.calls.at(-1)?.[0];
    expect(projection).toMatchObject({
      toStatus: "pending",
      receiptSlot: "151",
      unitsBefore: "25",
      creationTimestamp: "1800000100",
    });
    expect(projection).not.toHaveProperty("quotedAssets");
  });

  function liveParCancellation() {
    const identity = {
      requestAddress: PAR_REQUEST_ADDRESS,
      owner: OWNER,
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "10.25",
    };
    parProvider.client = {
      readParRedemptionRequest: vi.fn().mockResolvedValue({
        requestAddress: PAR_REQUEST_ADDRESS,
        status: "pending",
        request: { ...identity, providerReference: VAULT },
      }),
      decodeParRedemptionLifecycleEvents: vi
        .fn()
        .mockResolvedValue([
          { ...identity, kind: "redemptionCancelled", occurredAt: "1700000001" },
        ]),
    };
    return fakeLedger(parRequest({ status: "cancelling" }));
  }

  it("projects a finalized cancellation from the same receipt when the provider still shows it open", async () => {
    const ledger = liveParCancellation();
    const rpc = cancellationHistory(historicalTransaction());
    const cancel = action({ action: "cancel", status: "submitted" });
    await expect(
      reconcileAction(env, ledger, cancel, null, { rpc, currentHeight: 2n })
    ).resolves.toBe("advanced");
    expect(rpc.getTransaction).toHaveBeenCalledTimes(1);
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: "cancelled",
        closingSignature: cancel.signature,
      })
    );
    expect(ledger.advanceAction).toHaveBeenCalledWith(
      expect.objectContaining({ toStatus: "finalized" })
    );
    expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
  });

  it.each([
    {
      receipt: null,
      code: "TRANSACTION_EXPIRED",
      reason: "Cancellation blockhash expired while the par redemption remained open",
    },
    {
      receipt: historicalTransaction(1_700_000_000, "AccountNotFound"),
      code: "TRANSACTION_FAILED",
      reason: "AccountNotFound",
    },
  ])(
    "classifies an unknown par cancellation as $code when its PDA remains live",
    async ({ receipt, code, reason }) => {
      const rpc = cancellationHistory(receipt);
      const ledger = liveParCancellation();

      await expect(
        reconcileAction(env, ledger, action({ action: "cancel", status: "submitted" }), null, {
          rpc,
          currentHeight: 2n,
        })
      ).resolves.toBe("failed");
      expect(rpc.getTransaction).toHaveBeenCalledExactlyOnceWith(
        action().signature,
        expect.objectContaining({ commitment: "finalized" })
      );
      expect(ledger.failActionAndRecoverRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: "earn_vault_withdrawal_action_test",
          organizationId: "org_test",
          failureCode: code,
          failureReason: reason,
        })
      );
    }
  );

  it.each([
    { creation: "in", history: ["operator-fulfillment", "request-signature", "earlier-close"] },
    { creation: "missing from", history: ["operator-fulfillment", "earlier-close"] },
  ])("records an operator fulfillment with the creation $creation the history", async (node) => {
    const current = parRequest({ status: "pending" });
    const ledger = fakeLedger(current);
    const decodeParRedemptionLifecycleEvents = vi.fn().mockResolvedValue([
      {
        kind: "redemptionFulfilled",
        requestAddress: PAR_REQUEST_ADDRESS,
        owner: OWNER,
        intermediateMint: INTERMEDIATE_MINT,
        intermediateAmount: "10.25",
        assetsPaid: "10.25",
        occurredAt: "1800000200",
      },
    ]);
    parProvider.client = {
      readParRedemptionRequest: vi.fn().mockResolvedValue({
        requestAddress: PAR_REQUEST_ADDRESS,
        status: "closedOrUnknown",
        request: null,
      }),
      decodeParRedemptionLifecycleEvents,
    };
    const getSignaturesForAddress = vi.fn().mockReturnValue({
      send: vi
        .fn()
        .mockResolvedValue(
          node.history.map((signature) =>
            historyEntry(signature, signature === "earlier-close" ? 1_700_000_000n : undefined)
          )
        ),
    });
    const rpc = {
      getSignaturesForAddress,
      getTransaction: vi.fn().mockReturnValue({
        send: vi.fn().mockResolvedValue({
          transaction: { signatures: ["operator-fulfillment"] },
          slot: 152n,
          blockTime: 1_800_000_200,
          meta: { err: null, logMessages: ["authenticated Hastra completion log"] },
        }),
      }),
    };

    await expect(
      reconcileAction(env, ledger, action(), null, {
        rpc: rpc as never,
        currentHeight: 2n,
      })
    ).resolves.toBe("advanced");

    expect(getSignaturesForAddress).toHaveBeenCalledOnce();
    expect(rpc.getTransaction).toHaveBeenCalledExactlyOnceWith(
      "operator-fulfillment",
      expect.anything()
    );
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: "fulfilled",
        closingSignature: "operator-fulfillment",
        closingSlot: "152",
        assetsPaid: "10.25",
        fulfilledAt: "2027-01-15T08:03:20.000Z",
      })
    );
  });

  it.each([
    { entry: "dated", blockTime: 1_700_000_000n, reads: ["request-signature"] },
    { entry: "undated", blockTime: null, reads: ["earlier-close", "request-signature"] },
  ])(
    "never settles a create that did not land from an earlier redemption's $entry close",
    async ({ blockTime, reads }) => {
      const ledger = fakeLedger(parRequest());
      parProvider.client = {
        readParRedemptionRequest: vi.fn().mockResolvedValue({
          requestAddress: PAR_REQUEST_ADDRESS,
          status: "closedOrUnknown",
          request: null,
        }),
        // The same owner and amount, so only its receipt's time tells the two redemptions apart.
        decodeParRedemptionLifecycleEvents: vi
          .fn()
          .mockImplementation(async (_context, receipt: { blockTime: string }) => [
            {
              kind: "redemptionFulfilled",
              requestAddress: PAR_REQUEST_ADDRESS,
              owner: OWNER,
              intermediateMint: INTERMEDIATE_MINT,
              intermediateAmount: "10.25",
              assetsPaid: "10.25",
              occurredAt: receipt.blockTime,
            },
          ]),
      };
      const rpc = {
        getSignaturesForAddress: vi.fn().mockReturnValue({
          send: vi.fn().mockResolvedValue([historyEntry("earlier-close", blockTime)]),
        }),
        getTransaction: vi.fn().mockImplementation((signature: string) => ({
          send: async () =>
            signature === "earlier-close"
              ? historicalTransaction(1_700_000_000, null, signature)
              : null,
        })),
      };

      await reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n });

      expect(rpc.getTransaction.mock.calls.map(([signature]) => signature)).toEqual(reads);
      expect(ledger.advanceRequest).not.toHaveBeenCalled();
      expect(ledger.failActionAndRecoverRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ failureCode: "TRANSACTION_EXPIRED" })
      );
    }
  );

  it("leaves a par request whose creation time can't be read unresolved", async () => {
    const ledger = fakeLedger(parRequest({ created_at: "unreadable" }));
    parProvider.client = {
      readParRedemptionRequest: vi.fn().mockResolvedValue({
        requestAddress: PAR_REQUEST_ADDRESS,
        status: "closedOrUnknown",
        request: null,
      }),
    };
    const rpc = {
      getSignaturesForAddress: vi.fn().mockReturnValue({ send: vi.fn().mockResolvedValue([]) }),
      getTransaction: vi.fn().mockReturnValue({ send: vi.fn().mockResolvedValue(null) }),
    };

    await expect(
      reconcileAction(env, ledger, action(), null, { rpc, currentHeight: 2n })
    ).rejects.toThrow("unreadable creation time");
    expect(ledger.advanceRequest).not.toHaveBeenCalled();
    expect(ledger.failActionAndRecoverRequest).not.toHaveBeenCalled();
  });

  it("does not skip truncated logs on a reusable par request", async () => {
    const receipt = historicalTransaction(1_700_000_000, null, "truncated");
    clusterRpc.answer("getTransaction", {
      ...receipt,
      meta: { ...receipt.meta, logMessages: ["Log truncated"] },
    });
    const client = { decodeParRedemptionLifecycleEvents: vi.fn() };
    await expect(
      inSandboxScope(() =>
        findClosingParEventInHistoryPage(env, createClusterRpc(), parRequest(), client, [
          { signature: "truncated", err: null },
        ])
      )
    ).rejects.toThrow(/no readable finalized lifecycle/);
    expect(client.decodeParRedemptionLifecycleEvents).not.toHaveBeenCalled();
  });

  it("decodes par closing history with bounded parallel transaction reads", async () => {
    let active = 0;
    let maxActive = 0;
    const rpc = {
      getTransaction: vi.fn((signature: string) => ({
        send: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active -= 1;
          return {
            transaction: { signatures: [signature] },
            blockTime: 1_800_000_200,
            meta: { err: null, logMessages: [signature] },
          };
        },
      })),
      getSignaturesForAddress: vi.fn(),
    };
    const client = {
      decodeParRedemptionLifecycleEvents: vi.fn(
        async (_ctx: unknown, input: { logs: readonly string[] }) =>
          input.logs[0] === "history-9"
            ? [
                {
                  kind: "redemptionFulfilled",
                  requestAddress: PAR_REQUEST_ADDRESS,
                  owner: OWNER,
                  intermediateMint: INTERMEDIATE_MINT,
                  intermediateAmount: "10.25",
                  assetsPaid: "10.25",
                  occurredAt: "1800000200",
                },
              ]
            : []
      ),
    };
    const history = Array.from({ length: 12 }, (_, index) => ({
      signature: `history-${index}`,
      err: null,
    }));

    await expect(
      findClosingParEventInHistoryPage(env, rpc as never, parRequest(), client as never, history)
    ).resolves.toMatchObject({ signature: "history-9" });
    expect(maxActive).toBe(8);
    expect(rpc.getTransaction).toHaveBeenCalledTimes(12);
  });

  it("schedules the next provider read for a live par request instead of recycling the claim", async () => {
    const ledger = fakeLedger(parRequest({ status: "pending" }));
    parProvider.client = {
      readParRedemptionRequest: vi.fn().mockResolvedValue({
        requestAddress: PAR_REQUEST_ADDRESS,
        status: "pending",
        request: {
          requestAddress: PAR_REQUEST_ADDRESS,
          providerReference: VAULT,
          owner: OWNER,
          intermediateMint: INTERMEDIATE_MINT,
          intermediateAmount: "10.25",
        },
      }),
    };

    const before = Date.now();
    await expect(
      inSandboxScope(() => reconcileParRequest(env, ledger, parRequest({ status: "pending" })))
    ).resolves.toBe("unchanged");
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({ toStatus: "pending", lastIndexError: null })
    );
    const nextCheckAt = vi.mocked(ledger.advanceRequest).mock.calls[0]?.[0]?.nextCheckAt;
    expect(typeof nextCheckAt).toBe("string");
    // A live operator request must keep a retry schedule: without one the
    // claim lease is dropped and the same request is re-claimed immediately.
    expect(Date.parse(nextCheckAt as string)).toBeGreaterThanOrEqual(before + 59_000);
    expect(Date.parse(nextCheckAt as string)).toBeLessThanOrEqual(Date.now() + 61_000);
    expect(clusterRpc.calls).toEqual([]);
  });

  it("backs off a closed par request whose history has no closing event yet", async () => {
    const ledger = fakeLedger(parRequest({ status: "closed_or_unknown" }));
    parProvider.client = {
      readParRedemptionRequest: vi.fn().mockResolvedValue({
        requestAddress: PAR_REQUEST_ADDRESS,
        status: "closedOrUnknown",
        request: null,
      }),
    };
    clusterRpc.answer("getSignaturesForAddress", []);

    await expect(
      inSandboxScope(() =>
        reconcileParRequest(env, ledger, parRequest({ status: "closed_or_unknown" }))
      )
    ).resolves.toBe("closedUnknown");
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: "closed_or_unknown",
        lastIndexError: "Par-redemption PDA closed without a matching finalized event yet",
        nextCheckAt: expect.any(String),
      })
    );
    expect(
      clusterRpc.requests.filter(({ method }) => method === "getSignaturesForAddress")
    ).toEqual([
      {
        cluster: "devnet",
        method: "getSignaturesForAddress",
        // No `until`: a node refuses a creation it never saw, and that request could never close.
        params: [PAR_REQUEST_ADDRESS, { limit: 1_000 }],
      },
    ]);
  });

  it("refuses terminal lifecycle events whose nonce or settled shares disagree", () => {
    const current = request({ nonce: "7" });
    expect(() =>
      assertClosingIdentity(current, {
        kind: "withdrawalFulfilled",
        requestAddress: REQUEST_ADDRESS,
        owner: OWNER,
        nonce: "7",
        assetMint: TOKEN_MINT,
        sharesBurned: "9",
        assetsPaid: "9.8",
        fulfilledAt: "1700000200",
      } as never)
    ).toThrow(/foreign identity/i);
    expect(() =>
      assertClosingIdentity(current, {
        kind: "withdrawalCancelled",
        requestAddress: REQUEST_ADDRESS,
        owner: OWNER,
        nonce: "8",
        assetMint: TOKEN_MINT,
        sharesReturned: "10",
        cancelledAt: "1700000200",
      } as never)
    ).toThrow(/foreign identity/i);
  });

  it("persists authoritative fulfillment and cancellation timestamps from lifecycle events", async () => {
    const current = request({ status: "cancelling", nonce: "7" });
    const ledger = fakeLedger(current);
    await projectClosingEvent(ledger, current, {
      signature: "solver-fulfillment-signature",
      event: {
        kind: "withdrawalFulfilled",
        requestAddress: REQUEST_ADDRESS,
        owner: OWNER,
        nonce: "7",
        assetMint: TOKEN_MINT,
        sharesBurned: "10",
        assetsPaid: "9.8",
        fulfilledAt: "1700000200",
      } as never,
    });
    expect(ledger.advanceRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toStatus: "fulfilled",
        closingSignature: "solver-fulfillment-signature",
        assetsPaid: "9.8",
        fulfilledAt: "2023-11-14T22:16:40.000Z",
      })
    );

    await projectClosingEvent(ledger, current, {
      signature: "cancel-signature",
      event: {
        kind: "withdrawalCancelled",
        requestAddress: REQUEST_ADDRESS,
        owner: OWNER,
        nonce: "7",
        assetMint: TOKEN_MINT,
        sharesReturned: "10",
        cancelledAt: "1700000300",
      } as never,
    });
    expect(ledger.advanceRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toStatus: "cancelled",
        closingSignature: "cancel-signature",
        cancelledAt: "2023-11-14T22:18:20.000Z",
      })
    );
  });

  it.each(["10.25", "20.5"])(
    "never projects replacement B amount %s onto frozen historical A",
    async (amount) => {
      const historical = parRequest({ status: "pending" });
      const ledger = fakeLedger(historical);
      vi.mocked(ledger.isRequestFencedByCurrentRedemptionRelease).mockResolvedValue(true);
      const read = vi.fn().mockResolvedValue({
        requestAddress: historical.request_address,
        status: "pending",
        request: {
          requestAddress: historical.request_address,
          providerReference: historical.vault_address,
          owner: historical.owner_address,
          intermediateMint: historical.intermediate_mint,
          intermediateAmount: amount,
        },
      });
      parProvider.client = { readParRedemptionRequest: read };
      expect(await inSandboxScope(() => reconcileParRequest(env, ledger, historical))).toBe(
        "unchanged"
      );
      expect(read).not.toHaveBeenCalled();
      expect(ledger.advanceRequest).not.toHaveBeenCalled();
      expect(historical).toMatchObject({
        status: "pending",
        closing_signature: null,
        assets_paid: null,
      });
      expect(clusterRpc.calls).toEqual([]);
    }
  );

  it("does not rebroadcast an old signed action across an accepted current release", async () => {
    const ledger = fakeLedger(parRequest());
    vi.mocked(ledger.isRequestFencedByCurrentRedemptionRelease).mockResolvedValue(true);
    expect(
      await reconcileAction(env, ledger, action(), null, { rpc: emptyRpc, currentHeight: 1n })
    ).toBe("unchanged");
    expect(broadcast).not.toHaveBeenCalled();
    expect(ledger.advanceAction).not.toHaveBeenCalled();
    expect(ledger.advanceRequest).not.toHaveBeenCalled();
  });

  it("resumes unchanged history after a definitive release failure clears its fence", async () => {
    const historical = parRequest({ status: "pending" });
    const ledger = fakeLedger(historical);
    const fenced = vi.mocked(ledger.isRequestFencedByCurrentRedemptionRelease);
    fenced.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const read = vi.fn().mockResolvedValue({
      requestAddress: historical.request_address,
      status: "pending",
      request: {
        requestAddress: historical.request_address,
        providerReference: historical.vault_address,
        owner: historical.owner_address,
        intermediateMint: historical.intermediate_mint,
        intermediateAmount: historical.intermediate_amount,
      },
    });
    parProvider.client = { readParRedemptionRequest: read };
    await inSandboxScope(() => reconcileParRequest(env, ledger, historical));
    expect(read).not.toHaveBeenCalled();
    await inSandboxScope(() => reconcileParRequest(env, ledger, historical));
    expect(read).toHaveBeenCalledOnce();
    expect(ledger.advanceRequest).toHaveBeenCalledWith(
      expect.objectContaining({ toStatus: "pending" })
    );
    expect(historical.assets_paid).toBeNull();
  });
});
