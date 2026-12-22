import { createHash } from "node:crypto";
import type { EarnVaultQueuedWithdrawalRequestPlan } from "@sdp/earn/types";
import type { FeePaymentPort } from "@sdp/fee-payment/port";
import { HastraVaultDirectClient } from "@sdp/hastra/client";
import { runInClusterScope } from "@sdp/rpc/scope";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { VedaVaultDirectClient } from "@sdp/veda/client";
import {
  address,
  blockhash,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import type { EarnVaultWithdrawalRequestRow } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import * as withdrawalRepositories from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { VEDA_SPONSORED_FIRST_QUEUE_REQUEST as PLAN } from "@/test/fixtures/veda-sponsored-first-queue-request";
import { installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import * as executionRegistry from "./execution-registry";
import { createVaultDeadline } from "./vault-deadline";
import {
  appendVaultRequestMemo,
  compileUnsignedVaultTransaction,
  VaultTransactionTooLargeError,
} from "./vault-execution.service";
import {
  buildWalletQueuedWithdrawalCancel,
  buildWalletQueuedWithdrawalRequest,
} from "./vault-queued-withdraw.service";
import * as reconciliation from "./vault-queued-withdrawal-reconciliation.service";
import type { VaultFeeMode } from "./vault-sponsorship";

const clusterRpc = installClusterRpcResponder();

const OWNER = address("FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy");
const SPONSOR = address("8fita6dq8PGtMNtHkDeans1hhg8XUREjv35sVCVnw99Q");
const BLOCKHASH = blockhash("29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2");
const TERMS = {
  mechanism: "solver_queue",
  shares: "0.000001",
  discountBps: 0,
  deadlineSeconds: 60,
} as const;
const SCALE = { shareDecimals: 9, assetDecimals: 6 };
const CUSTODY_WALLET = "cwlt_packet_size";
const ACTOR = { organizationId: "org_packet_size", projectId: "prj_packet_size" };
const POSITION = {
  id: "earn_position_packet_size",
  provider: "veda",
  vaultAddress: "3wbKP5UGLT7gAZBAsLjvPC1NbfnWKtT3Dq7cniMWkzfU",
  tokenMint: PLAN.assetIdentity.depositTokenMint,
  shareMint: PLAN.assetIdentity.shareMint,
  ownerAddress: OWNER,
};
const paymasterCalls = {
  getFeePayer: vi.fn<FeePaymentPort["getFeePayer"]>(),
  signAsFeePayer: vi.fn<FeePaymentPort["signAsFeePayer"]>(),
  getSponsorshipConfiguration: vi.fn<FeePaymentPort["getSponsorshipConfiguration"]>(),
};
const SPONSORED: VaultFeeMode = {
  kind: "sponsored",
  sponsor: SPONSOR,
  feePayment: { providerId: "test", ...paymasterCalls },
};
/** The operator redemption a cancellation takes back, from the same custody wallet. */
const REDEMPTION_REQUEST: EarnVaultWithdrawalRequestRow = {
  id: "earn_vault_withdrawal_request_packet_size",
  organization_id: ACTOR.organizationId,
  project_id: ACTOR.projectId,
  environment: "sandbox",
  provider: "hastra",
  position_id: POSITION.id,
  custody_wallet_id: CUSTODY_WALLET,
  owner_address: OWNER,
  vault_address: POSITION.vaultAddress,
  token_mint: POSITION.tokenMint,
  share_mint: POSITION.shareMint,
  request_address: PLAN.requestAddress,
  status: "pending",
  mechanism: "operator_redemption",
  shares: "0.000001",
  quoted_assets: "0.000001",
  share_decimals: 6,
  asset_decimals: 6,
  intermediate_mint: "wylds",
  intermediate_amount: null,
  discount_bps: null,
  nonce: null,
  creation_timestamp: null,
  provider_state_observed: null,
  maturity_timestamp: null,
  deadline_timestamp: null,
  client_request_id: "packet_size_request",
  idempotency_fingerprint: "packet_size_fingerprint",
  creation_signature: "creation",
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
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  last_checked_at: null,
  next_check_at: null,
};

let mocks: ReturnType<typeof spyOnCollaborators>;

/** The provider client and repository the paths resolve, with only their calls swapped. */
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
  const client = new VedaVaultDirectClient(unexpected, unexpected);
  const operator = new HastraVaultDirectClient(unexpected, unexpected, () => {
    throw new Error("Unexpected provider swap");
  });
  vi.spyOn(executionRegistry, "resolveVaultQueuedWithdrawClient").mockReturnValue(client);
  vi.spyOn(executionRegistry, "resolveVaultParRedemptionClient").mockReturnValue(operator);
  return {
    quote: vi.spyOn(client, "quoteQueuedWithdrawal"),
    build: vi.spyOn(client, "buildQueuedWithdrawalRequest"),
    buildRedemptionCancel: vi.spyOn(operator, "buildParRedemptionCancel"),
    createWalletTransaction: vi.mocked(vi.spyOn(repository, "createWalletTransaction"), {
      partial: true,
    }),
  };
}

const inScope = <T>(work: () => T): T =>
  runInClusterScope({ projectId: null, environment: "sandbox" }, work);

/** A queued request from a custody wallet SDP sponsors, as the operation flow prepares it. */
function prepareSponsored() {
  return inScope(() =>
    buildWalletQueuedWithdrawalRequest(env, {
      actor: ACTOR,
      position: { ...POSITION, custodyWalletId: CUSTODY_WALLET },
      terms: TERMS,
      scale: SCALE,
      custodyWalletId: CUSTODY_WALLET,
      fee: SPONSORED,
    })
  );
}

/** A queued request from an owner wallet whose partner pays the fee. */
function preparePartnerPaid() {
  return inScope(() =>
    buildWalletQueuedWithdrawalRequest(env, {
      actor: ACTOR,
      position: { ...POSITION, custodyWalletId: null },
      terms: TERMS,
      scale: SCALE,
      feePayer: SPONSOR,
    })
  );
}

/** The one wallet transaction a path stored. */
function storedTransaction() {
  expect(mocks.createWalletTransaction).toHaveBeenCalledOnce();
  const stored = mocks.createWalletTransaction.mock.calls[0]?.[0];
  if (stored === undefined) throw new Error("no wallet transaction stored");
  return stored;
}

/** The compact binding's id hash, as `appendVaultRequestMemo` writes it. */
function compactId(id: string): string {
  return createHash("sha256").update(id).digest("base64url").slice(0, 22);
}

/** JSON-RPC methods that reached the cluster, genesis proofs aside. */
function rpcMethods(): string[] {
  return clusterRpc.requests
    .map((request) => request.method)
    .filter((method) => method !== "getGenesisHash");
}

function memoOf(bytes: Uint8Array): string {
  const message = getCompiledTransactionMessageDecoder().decode(
    getTransactionDecoder().decode(bytes).messageBytes
  );
  if (message.version !== 0) throw new Error("vault transactions compile to v0 messages");
  const memo = message.instructions.find(
    (instruction) =>
      message.staticAccounts[instruction.programAddressIndex] === MEMO_PROGRAM_ADDRESS
  );
  if (memo?.data === undefined) throw new Error("transaction carries no memo");
  return Buffer.from(memo.data).toString("utf8");
}

/** The same plan with 73 more packet bytes: past the limit even with the compact binding. */
function oversizedPlan(): EarnVaultQueuedWithdrawalRequestPlan {
  return {
    ...PLAN,
    instructions: [
      ...PLAN.instructions,
      {
        programAddress: "11111111111111111111111111111111",
        accounts: [],
        data: Buffer.alloc(70).toString("base64"),
      },
    ],
  };
}

beforeEach(() => {
  mocks = spyOnCollaborators();
  mocks.build.mockResolvedValue(PLAN);
  mocks.createWalletTransaction.mockImplementation(async (input: { id: string }) => ({
    id: input.id,
  }));
  for (const call of Object.values(paymasterCalls)) call.mockReset();
  clusterRpc.answer("getLatestBlockhash", {
    context: { slot: 1 },
    value: { blockhash: BLOCKHASH, lastValidBlockHeight: 200 },
  });
  clusterRpc.answer("simulateTransaction", {
    context: { slot: 1 },
    value: { err: null, logs: [], unitsConsumed: 60_000, accounts: null, returnData: null },
  });
  clusterRpc.answer("getBlockHeight", 150);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sponsored queued withdrawal packet size", () => {
  it("puts the full binding on a sponsored first request at 1290 bytes, past the limit", () => {
    // The fixture is still the plan the Veda budget test pins by digest.
    expect(createHash("sha256").update(JSON.stringify(PLAN)).digest("hex")).toBe(
      "efd0688b3d085486f17d43e53593eb2fb537950e771c80e67c996f2c72215b60"
    );
    const id = "earn_wallet_withdrawal_request_transaction_00000000-0000-4000-8000-000000000000";
    const plan = appendVaultRequestMemo(PLAN, "strategy-withdrawal-request", id);
    let refusal: unknown;
    try {
      inScope(() =>
        compileUnsignedVaultTransaction({
          deadline: createVaultDeadline(),
          expectedAssetIdentity: PLAN.assetIdentity,
          plan,
          owner: OWNER,
          feePayer: SPONSOR,
          prepared: {
            plan,
            lookupTables: {},
            version: 0,
            blockhash: BLOCKHASH,
            lastValidBlockHeight: 200n,
          },
        })
      );
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(VaultTransactionTooLargeError);
    expect(refusal).toMatchObject({ bytes: 1290 });
  });

  it("prepares it with the compact binding in 1205 bytes and one simulation", async () => {
    await prepareSponsored();

    // The oversized full binding is refused before any read: one blockhash,
    // one simulation and the reservation's block height, as for a plan that
    // fit the first time.
    expect(rpcMethods()).toEqual(["getLatestBlockhash", "simulateTransaction", "getBlockHeight"]);
    expect(mocks.build).toHaveBeenCalledOnce();
    expect(mocks.build).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ owner: OWNER, rentPayer: SPONSOR })
    );
    expect(mocks.quote).not.toHaveBeenCalled();
    const stored = storedTransaction();
    expect(stored).toMatchObject({
      feeMode: "sponsored",
      feePayer: SPONSOR,
      custodyWalletId: CUSTODY_WALLET,
      shareDecimals: 9,
      assetDecimals: 6,
    });
    const bytes = Buffer.from(stored.unsignedTransaction, "base64");
    expect(bytes.length).toBe(1205);
    expect(memoOf(bytes)).toBe(`sdp:e:sr:${compactId(stored.id)}`);
    expect(Object.keys(getTransactionDecoder().decode(bytes).signatures)).toEqual([SPONSOR, OWNER]);
    // The owner signs exactly the message that simulated.
    const simulated = clusterRpc.requests.find(
      (request) => request.method === "simulateTransaction"
    );
    expect(simulated?.params[0]).toBe(stored.unsignedTransaction);
    // Preparing never contacts the paymaster; the operation worker does.
    for (const call of Object.values(paymasterCalls)) expect(call).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "sponsored",
      prepare: prepareSponsored,
      message:
        "This vault withdrawal cannot fit in one Solana transaction, even with a compact request binding.",
    },
    {
      name: "a partner fee payer",
      prepare: preparePartnerPaid,
      message:
        "This vault withdrawal cannot fit in one Solana transaction with a separate fee payer. Retry without feePayer so the owner can always exit.",
    },
  ])(
    "refuses a request too large even compact, $name, with a typed 400 and no RPC",
    async ({ prepare, message }) => {
      mocks.build.mockResolvedValue(oversizedPlan());

      await expect(prepare()).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message,
        details: { reason: "transaction_too_large" },
      });
      expect(rpcMethods()).toEqual([]);
      expect(mocks.createWalletTransaction).not.toHaveBeenCalled();
    }
  );

  it("binds a cancellation the same way, compact when the full binding doesn't fit", async () => {
    vi.spyOn(reconciliation, "currentRedemptionCycle").mockResolvedValue({
      signature: "creation",
      amount: "1",
      mint: "wylds",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    // The cancellation binds whatever plan its provider built, so the request plan
    // stands in for one past the limit with the full cancel binding.
    mocks.buildRedemptionCancel.mockResolvedValue({ ...PLAN, redemptionAmount: "1" });
    await inScope(() =>
      buildWalletQueuedWithdrawalCancel(env, {
        actor: ACTOR,
        position: { ...POSITION, provider: "hastra", custodyWalletId: CUSTODY_WALLET },
        request: REDEMPTION_REQUEST,
        custodyWalletId: CUSTODY_WALLET,
        fee: SPONSORED,
      })
    );

    expect(rpcMethods()).toEqual(["getLatestBlockhash", "simulateTransaction"]);
    const stored = storedTransaction();
    expect(stored).toMatchObject({ action: "cancel", feeMode: "sponsored" });
    const bytes = Buffer.from(stored.unsignedTransaction, "base64");
    expect(bytes.length).toBe(1205);
    expect(memoOf(bytes)).toBe(`sdp:e:sc:${compactId(stored.id)}`);
  });
});
