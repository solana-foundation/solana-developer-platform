import type { EarnVaultQueuedWithdrawalRequest, EarnVaultTransactionPlan } from "@sdp/earn/types";
import { HastraVaultDirectClient } from "@sdp/hastra/client";
import { RpcTimeoutError, RpcUnavailableError } from "@sdp/rpc/errors";
import { runInClusterScope } from "@sdp/rpc/scope";
import {
  EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS,
  EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  type EarnVaultWithdrawalMechanism,
} from "@sdp/types/earn";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { VedaVaultDirectClient } from "@sdp/veda/client";
import { blockhash } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import type { EarnVaultWithdrawalRequestRow } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import * as withdrawalRepositories from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { env } from "@/test/helpers/env";
import * as executionRegistry from "./execution-registry";
import { prepareQueuedStrategyCancel } from "./strategy-queued-operations.service";
import {
  assertExpiredStrategyEscrow,
  assertWithdrawalCancelSource,
} from "./strategy-withdrawal-recovery.service";
import * as vaultExecution from "./vault-execution.service";
import { buildWalletQueuedWithdrawalCancel } from "./vault-queued-withdraw.service";
import * as reconciliation from "./vault-queued-withdrawal-reconciliation.service";

let mocks: ReturnType<typeof spyOnCollaborators>;

function spyOnCollaborators() {
  const repository = withdrawalRepositories.createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  );
  vi.spyOn(
    withdrawalRepositories,
    "createPostgresEarnVaultWithdrawalRequestsRepository"
  ).mockReturnValue(repository);
  const unexpected = async () => {
    throw new Error("Unexpected provider execution");
  };
  const queue = new VedaVaultDirectClient(unexpected, unexpected);
  const operator = new HastraVaultDirectClient(unexpected, unexpected, () => {
    throw new Error("Unexpected provider swap");
  });
  vi.spyOn(executionRegistry, "resolveVaultQueuedWithdrawClient").mockReturnValue(queue);
  vi.spyOn(executionRegistry, "resolveVaultParRedemptionClient").mockReturnValue(operator);
  return {
    getById: vi.spyOn(repository, "getById"),
    createWalletTransaction: vi.mocked(vi.spyOn(repository, "createWalletTransaction"), {
      partial: true,
    }),
    build: vi.spyOn(queue, "buildQueuedWithdrawalCancel"),
    buildRedemption: vi.spyOn(operator, "buildParRedemptionCancel"),
    cycle: vi.spyOn(reconciliation, "currentRedemptionCycle"),
    simulate: vi.spyOn(vaultExecution, "simulateVaultPlan"),
    compile: vi.spyOn(vaultExecution, "compileUnsignedVaultTransaction"),
  };
}

const actor = { organizationId: "org_recovery", projectId: "prj_recovery" };
const position = {
  id: "position_recovery",
  provider: "veda",
  ownerAddress: "11111111111111111111111111111111",
  custodyWalletId: "cwlt_recovery",
  vaultAddress: "vault_recovery",
  tokenMint: "asset_recovery",
  shareMint: "shares_recovery",
};
const inScope = <T>(work: () => T): T =>
  runInClusterScope({ projectId: actor.projectId, environment: "sandbox" }, work);

function request(
  overrides: Partial<EarnVaultWithdrawalRequestRow> = {}
): EarnVaultWithdrawalRequestRow {
  return {
    id: "request_recovery",
    organization_id: actor.organizationId,
    project_id: actor.projectId,
    environment: "sandbox",
    provider: position.provider,
    position_id: position.id,
    custody_wallet_id: position.custodyWalletId,
    owner_address: position.ownerAddress,
    vault_address: position.vaultAddress,
    token_mint: position.tokenMint,
    share_mint: position.shareMint,
    request_address: "request_address",
    status: "expired_cancelable",
    mechanism: "solver_queue",
    shares: "10",
    quoted_assets: "9.9",
    share_decimals: 6,
    asset_decimals: 6,
    intermediate_mint: null,
    intermediate_amount: null,
    discount_bps: 25,
    nonce: "7",
    creation_timestamp: "1700000000",
    provider_state_observed: true,
    maturity_timestamp: "1700000060",
    deadline_timestamp: "1700000120",
    client_request_id: "original_request",
    idempotency_fingerprint: "original_fingerprint",
    creation_signature: "original_signature",
    cancel_signature: null,
    closing_signature: null,
    assets_paid: null,
    failure_code: null,
    failure_reason: null,
    last_index_error: null,
    fulfilled_at: null,
    cancelled_at: null,
    created_by: null,
    initiated_by_key_id: null,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    last_checked_at: null,
    next_check_at: null,
    ...overrides,
  };
}

const escrow: EarnVaultQueuedWithdrawalRequest = {
  requestAddress: "request_address",
  providerReference: position.vaultAddress,
  owner: position.ownerAddress,
  nonce: "7",
  assetMint: position.tokenMint,
  shares: "10",
  assets: "9.9",
  creationTimestamp: "1700000000",
  maturityTimestamp: "1700000060",
  deadlineTimestamp: "1700000120",
  status: "expiredCancelable",
};

const plan = {
  cluster: "devnet",
  instructions: [],
  lookupTables: [],
  assetIdentity: { depositTokenMint: position.tokenMint, shareMint: position.shareMint },
  accepted: { shares: "10" },
} satisfies EarnVaultTransactionPlan;

beforeEach(() => {
  mocks = spyOnCollaborators();
  mocks.createWalletTransaction.mockImplementation(async (input: { id: string }) => ({
    id: input.id,
  }));
  mocks.build.mockResolvedValue({ ...plan, request: escrow });
  mocks.simulate.mockImplementation(async ({ plan }) => ({
    ok: true,
    prepared: {
      plan,
      lookupTables: {},
      version: 0,
      blockhash: blockhash("11111111111111111111111111111111"),
      lastValidBlockHeight: 100n,
    },
  }));
  mocks.compile.mockReturnValue({
    lookupTables: {},
    bytes: Uint8Array.of(1),
    lastValidBlockHeight: "100",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The build `/cancel` prepares for one request, from its authorized custody wallet. */
const cancel = (
  row: EarnVaultWithdrawalRequestRow,
  input: Partial<Parameters<typeof buildWalletQueuedWithdrawalCancel>[1]> = {}
) =>
  inScope(() =>
    buildWalletQueuedWithdrawalCancel(env, {
      actor,
      position,
      request: row,
      custodyWalletId: position.custodyWalletId,
      ...input,
    })
  );

function nonCancellableStatuses(mechanism: EarnVaultWithdrawalMechanism) {
  return EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES.filter(
    (status) => status !== EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS[mechanism]
  );
}

describe("cancelling an expired queued withdrawal", () => {
  it.each([
    { organization_id: "foreign" },
    { project_id: "foreign" },
    { environment: "production" as const },
    { position_id: "foreign" },
    { provider: "foreign" },
    { custody_wallet_id: "foreign" },
    { owner_address: "foreign" },
    { vault_address: "foreign" },
    { token_mint: "foreign" },
    { share_mint: "foreign" },
  ])("rejects source or instrument substitution: %j", (changed) => {
    expect(() =>
      inScope(() => assertWithdrawalCancelSource(request(changed), actor, position))
    ).toThrow("does not match");
  });

  it.each([{ nonce: null }, { creation_timestamp: null }, { deadline_timestamp: null }])(
    "rejects a recorded cycle SDP never observed: %j",
    (changed) => {
      expect(() => assertExpiredStrategyEscrow(request(changed), escrow)).toThrow(
        "can't be cancelled now"
      );
    }
  );

  it.each([
    { nonce: "8" },
    { owner: "foreign" },
    { assetMint: "foreign" },
    { providerReference: "foreign" },
    { requestAddress: "foreign" },
    { shares: "11" },
    { assets: "10.1" },
    { creationTimestamp: "1700000001" },
    { maturityTimestamp: "1700000061" },
    { deadlineTimestamp: "1700000121" },
    // Actual provider expiry, never elapsed local time alone.
    { status: "fulfillable" as const },
  ])("rejects a different live request, quantity or state: %j", (changed) => {
    expect(() => assertExpiredStrategyEscrow(request(), { ...escrow, ...changed })).toThrow(
      "can't be cancelled now"
    );
  });

  it("refuses an expired verdict whose matching deadline is still in the future", () => {
    const future = String(Math.floor(Date.now() / 1000) + 600);
    expect(() =>
      assertExpiredStrategyEscrow(request({ deadline_timestamp: future }), {
        ...escrow,
        deadlineTimestamp: future,
      })
    ).toThrow("can't be cancelled now");
  });

  it("persists a private cancellation build under the same custody source", async () => {
    await cancel(request());
    // The build's own read proves the escrow, so nothing is read twice.
    expect(mocks.build).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      providerReference: position.vaultAddress,
      owner: position.ownerAddress,
      requestAddress: "request_address",
    });
    expect(mocks.createWalletTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cancel",
        operationOnly: true,
        withdrawalRequestId: "request_recovery",
        custodyWalletId: position.custodyWalletId,
        positionId: position.id,
        shareMint: position.shareMint,
      })
    );
    // The simulated plan binds the stored transaction once, in full.
    const stored = mocks.createWalletTransaction.mock.calls[0]?.[0];
    const memos = mocks.simulate.mock.calls[0]?.[0].plan.instructions.filter(
      (instruction) => instruction.programAddress === MEMO_PROGRAM_ADDRESS
    );
    expect(memos?.map((memo) => Buffer.from(memo.data, "base64").toString("utf8"))).toEqual([
      `sdp:earn:strategy-withdrawal-cancel:${stored?.id}`,
    ]);
  });

  it.each(nonCancellableStatuses("solver_queue"))(
    "refuses a queued request in %s before reading its provider",
    async (status) => {
      await expect(cancel(request({ status }))).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "operation_not_cancellable" },
      });
      expect(mocks.build).not.toHaveBeenCalled();
      expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
    }
  );

  const refused = { code: "CONFLICT", details: { reason: "operation_not_cancellable" } };
  it.each([
    // Paid or closed since the last sweep, or its window reopened by a clock a little behind SDP's.
    ["WITHDRAWAL_REQUEST_NOT_FOUND", "already closed", refused],
    [
      "WITHDRAW_REFUSED",
      "cannot be cancelled before its deadline",
      { ...refused, message: "cannot be cancelled before its deadline" },
    ],
    ["REQUEST_UNREADABLE", "unreadable", { code: "PROVIDER_UNAVAILABLE" }],
  ])("rechecks provider truth and stores nothing on %s", async (code, message, answer) => {
    mocks.build.mockRejectedValue(Object.assign(new Error(message), { code }));
    await expect(cancel(request())).rejects.toMatchObject(answer);
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it("refuses a builder that changes the returned share amount", async () => {
    mocks.build.mockResolvedValue({ ...plan, accepted: { shares: "11" }, request: escrow });
    await expect(cancel(request())).rejects.toThrow("changed the shares it returns");
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it("reviews the exact shares that come back", async () => {
    mocks.getById.mockResolvedValue({
      ...request(),
      payout_movement_id: null,
      cancel_requested_at: null,
    });
    const prepared = await inScope(() =>
      prepareQueuedStrategyCancel(env, {
        actor,
        position,
        requestId: "request_recovery",
        custodyWalletId: position.custodyWalletId,
      })
    );
    const shares = { mint: position.shareMint, value: "10" };
    expect(prepared.option).toEqual({
      id: "recover_expired_escrow:request_recovery",
      label: "Cancel withdrawal",
      settlement: "instant",
      estimatedSeconds: null,
      mechanism: "recover_expired_escrow",
      amount: shares,
      minimum: shares,
    });
    expect(prepared.description).toBe(
      "Cancel the expired withdrawal of 10 shares. The shares return to the wallet and nothing is paid out."
    );
    expect(mocks.getById).toHaveBeenCalledExactlyOnceWith({
      organizationId: actor.organizationId,
      environment: "sandbox",
      withdrawalRequestId: "request_recovery",
    });
  });

  it("answers 404 for a request outside the caller's organization", async () => {
    mocks.getById.mockResolvedValue(null);
    await expect(
      inScope(() =>
        prepareQueuedStrategyCancel(env, {
          actor,
          position,
          requestId: "request_recovery",
          custodyWalletId: position.custodyWalletId,
        })
      )
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.build).not.toHaveBeenCalled();
  });
});

describe("cancelling a pending redemption", () => {
  const redemption = (overrides: Partial<EarnVaultWithdrawalRequestRow> = {}) =>
    request({
      provider: "hastra",
      mechanism: "operator_redemption",
      status: "pending",
      intermediate_mint: "wylds",
      intermediate_amount: "11",
      ...overrides,
    });
  const redemptionPosition = { ...position, provider: "hastra" };
  const redemptionPlan = { ...plan, accepted: undefined, redemptionAmount: "11" };
  const live = {
    signature: "original_signature",
    amount: "11",
    mint: "wylds",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const cancelRedemption = (row = redemption()) => cancel(row, { position: redemptionPosition });

  beforeEach(() => {
    mocks.buildRedemption.mockResolvedValue(redemptionPlan);
    mocks.cycle.mockResolvedValue(live);
  });

  it("stores the live creation and amount the owner reviews, and changes no request", async () => {
    const row = redemption();
    await cancelRedemption(row);
    const built = mocks.createWalletTransaction.mock.calls[0]?.[0];
    expect(built).toMatchObject({
      action: "cancel",
      mechanism: "operator_redemption",
      operationOnly: true,
      positionId: position.id,
      custodyWalletId: position.custodyWalletId,
      requestAddress: "request_address",
      releaseAmount: "11",
      releaseCreationSignature: "original_signature",
      releaseCreatedAt: "2026-12-01T00:00:00.000Z",
      intermediateMint: "wylds",
      shareDecimals: 6,
      assetDecimals: 6,
    });
    for (const field of ["withdrawalRequestId", "shares", "quotedAssets", "intermediateAmount"])
      expect(built).not.toHaveProperty(field);
    expect(row).toEqual(redemption());
    expect(mocks.buildRedemption).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      providerReference: position.vaultAddress,
      owner: position.ownerAddress,
      requestAddress: "request_address",
    });
    expect(mocks.cycle).toHaveBeenCalledTimes(1);
    expect(mocks.simulate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no live request", null],
    ["a later redemption at the reused address", { ...live, signature: "later_signature" }],
    ["another intermediate", { ...live, mint: "other" }],
  ])("refuses to cancel %s", async (_, cycle) => {
    mocks.cycle.mockResolvedValue(cycle);
    await expect(cancelRedemption()).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "operation_not_cancellable" },
    });
    expect(mocks.simulate).not.toHaveBeenCalled();
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it.each([
    [
      "isn't final yet",
      new RpcUnavailableError("upstream_unavailable", "No finalized evidence yet", {
        cluster: "devnet",
      }),
    ],
    ["took too long to read", new RpcTimeoutError(2_000)],
  ])("answers 503 while the redemption's own history %s", async (_, failure) => {
    mocks.cycle.mockRejectedValue(failure);
    await expect(cancelRedemption()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it.each(nonCancellableStatuses("operator_redemption"))(
    "refuses a redemption in %s before reading its provider",
    async (status) => {
      await expect(cancelRedemption(redemption({ status }))).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(mocks.buildRedemption).not.toHaveBeenCalled();
    }
  );

  it("can't be cancelled once its operator has paid, before SDP records the payout", async () => {
    mocks.buildRedemption.mockRejectedValue(
      Object.assign(new Error("The Hastra request is already closed."), {
        code: "WITHDRAWAL_REQUEST_NOT_FOUND",
      })
    );
    await expect(cancelRedemption()).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "operation_not_cancellable" },
    });
    expect(mocks.cycle).not.toHaveBeenCalled();
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it.each([
    { organization_id: "foreign" },
    { project_id: "foreign" },
    { environment: "production" as const },
    { position_id: "foreign" },
    { provider: "foreign" },
    { custody_wallet_id: "foreign" },
    { owner_address: "foreign" },
    { vault_address: "foreign" },
    { token_mint: "foreign" },
    { share_mint: "foreign" },
  ])("refuses a substituted request identity: %j", async (changed) => {
    await expect(cancelRedemption(redemption(changed))).rejects.toThrow("does not match");
    expect(mocks.buildRedemption).not.toHaveBeenCalled();
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it.each([
    { cluster: "mainnet-beta" as const },
    { assetIdentity: { depositTokenMint: "foreign", shareMint: position.shareMint } },
    { assetIdentity: { depositTokenMint: position.tokenMint, shareMint: "foreign" } },
  ])("refuses a builder outside the reviewed instrument: %j", async (changed) => {
    mocks.buildRedemption.mockResolvedValue({ ...redemptionPlan, ...changed });
    await expect(cancelRedemption()).rejects.toThrow("changed the reviewed asset identity");
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it("refuses failed simulation before exposing a transaction", async () => {
    mocks.simulate.mockResolvedValue({
      ok: false,
      error: "changed current request",
      fault: "caller",
      logs: [],
    });
    await expect(cancelRedemption()).rejects.toThrow("simulation failed");
    expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
  });

  it("reviews what is cancelled, and promises no amount", async () => {
    mocks.getById.mockResolvedValue({
      ...redemption(),
      payout_movement_id: null,
      cancel_requested_at: null,
    });
    mocks.createWalletTransaction.mockResolvedValue({
      id: "build",
      release_amount: live.amount,
      release_creation_signature: live.signature,
      release_created_at: live.createdAt,
    });
    const prepared = await inScope(() =>
      prepareQueuedStrategyCancel(env, {
        actor,
        position: redemptionPosition,
        requestId: "request_recovery",
        custodyWalletId: position.custodyWalletId,
      })
    );
    expect(prepared.option).toEqual({
      id: "release_current_redemption",
      label: "Cancel withdrawal",
      settlement: "instant",
      estimatedSeconds: null,
      mechanism: "release_current_redemption",
      minimum: null,
    });
    expect(prepared.description).toBe(
      "Cancel the pending redemption of 11 wYLDS created at 2026-12-01T00:00:00.000Z. The wYLDS stays in the wallet and no USDC is paid."
    );
  });
});
