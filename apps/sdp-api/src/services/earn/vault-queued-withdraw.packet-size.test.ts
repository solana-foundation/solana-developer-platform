import { createHash } from "node:crypto";
import type { EarnVaultQueuedWithdrawalRequestPlan } from "@sdp/earn/types";
import type { FeePaymentPort } from "@sdp/fee-payment/port";
import { runInClusterScope } from "@sdp/rpc/scope";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  address,
  type Blockhash,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EarnVaultWithdrawalRequestRow } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import sponsoredFirstRequest from "./fixtures/veda-sponsored-first-queue-request.json";
import { createVaultDeadline } from "./vault-deadline";
import {
  appendVaultRequestMemo,
  compileUnsignedVaultTransaction,
  VaultTransactionTooLargeError,
} from "./vault-execution.service";
import type { VaultFeeMode } from "./vault-sponsorship";

const quoteQueuedWithdrawal = vi.hoisted(() => vi.fn());
const buildQueuedWithdrawalRequest = vi.hoisted(() => vi.fn());
const createWalletTransaction = vi.hoisted(() => vi.fn());

vi.mock("./execution-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./execution-registry")>()),
  resolveVaultQueuedWithdrawClient: () => ({ quoteQueuedWithdrawal, buildQueuedWithdrawalRequest }),
}));
vi.mock("@/db/repositories/earn-vault-withdrawal-requests.repository", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/db/repositories/earn-vault-withdrawal-requests.repository")
  >()),
  createPostgresEarnVaultWithdrawalRequestsRepository: () => ({ createWalletTransaction }),
}));

const service = await import("./vault-queued-withdraw.service");
const clusterRpc = installClusterRpcResponder();

/**
 * The sponsored first request the Veda client builds for the recorded devnet
 * Test Vault: `packages/sdp-veda/src/sdk-rpc-budget.test.ts` pins this exact
 * plan by digest (bcd7e783…). It creates the destination token account and
 * the holder's withdraw state, and prefunds the rent minima from the sponsor.
 */
const PLAN = sponsoredFirstRequest as EarnVaultQueuedWithdrawalRequestPlan;
const OWNER = address("FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy");
const SPONSOR = address("8fita6dq8PGtMNtHkDeans1hhg8XUREjv35sVCVnw99Q");
const BLOCKHASH = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2" as Blockhash;
const TERMS = {
  mechanism: "solver_queue",
  shares: "0.000001",
  discountBps: 0,
  deadlineSeconds: 60,
} as const;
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
  getFeePayer: vi.fn(),
  signAsFeePayer: vi.fn(),
  getSponsorshipConfiguration: vi.fn(),
};
const SPONSORED = {
  fee: {
    kind: "sponsored",
    sponsor: SPONSOR,
    feePayment: { providerId: "test", ...paymasterCalls } as FeePaymentPort,
  },
} as const;

/**
 * A queued request prepared as the operation flow prepares it: from a custody
 * wallet SDP sponsors, or from an owner wallet with a partner fee payer.
 */
function prepare(payer: { fee: VaultFeeMode } | { feePayer: string }) {
  const custody = "fee" in payer;
  return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    service.buildWalletQueuedWithdrawalRequest(env, {
      actor: ACTOR,
      position: { ...POSITION, custodyWalletId: custody ? CUSTODY_WALLET : null },
      terms: TERMS,
      ...(custody ? { custodyWalletId: CUSTODY_WALLET } : {}),
      ...payer,
    })
  );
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
  quoteQueuedWithdrawal.mockReset().mockResolvedValue({
    assetMint: POSITION.tokenMint,
    shares: "0.000001",
    shareDecimals: 6,
    assets: "0.000001",
    assetDecimals: 6,
    discountBps: 0,
    maturityTimestamp: PLAN.expectedRequest.maturityTimestamp,
    deadlineTimestamp: PLAN.expectedRequest.deadlineTimestamp,
    blockingIssues: [],
  });
  buildQueuedWithdrawalRequest.mockReset().mockResolvedValue(PLAN);
  createWalletTransaction.mockReset().mockImplementation(async (row: unknown) => row);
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

describe("sponsored queued withdrawal packet size", () => {
  it("puts the full binding on a sponsored first request at 1248 bytes, past the limit", () => {
    const id = "earn_wallet_withdrawal_request_transaction_00000000-0000-4000-8000-000000000000";
    const plan = appendVaultRequestMemo(PLAN, "strategy-withdrawal-request", id);
    let refusal: unknown;
    try {
      runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
        compileUnsignedVaultTransaction({
          deadline: createVaultDeadline(),
          expectedAssetIdentity: PLAN.assetIdentity,
          plan,
          owner: OWNER,
          feePayer: SPONSOR,
          prepared: { plan, lookupTables: {}, blockhash: BLOCKHASH, lastValidBlockHeight: 200n },
        })
      );
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(VaultTransactionTooLargeError);
    expect(refusal).toMatchObject({ bytes: 1248 });
  });

  it("prepares it with the compact binding in 1163 bytes and one simulation", async () => {
    await prepare(SPONSORED);

    // The oversized full binding is refused before any read: one blockhash,
    // one simulation and the reservation's block height, as for a plan that
    // fit the first time.
    expect(rpcMethods()).toEqual(["getLatestBlockhash", "simulateTransaction", "getBlockHeight"]);
    expect(buildQueuedWithdrawalRequest).toHaveBeenCalledOnce();
    expect(buildQueuedWithdrawalRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ owner: OWNER, rentPayer: SPONSOR })
    );
    expect(createWalletTransaction).toHaveBeenCalledOnce();
    const stored = createWalletTransaction.mock.calls[0]?.[0];
    expect(stored).toMatchObject({
      feeMode: "sponsored",
      feePayer: SPONSOR,
      custodyWalletId: CUSTODY_WALLET,
    });
    const bytes = Buffer.from(stored.unsignedTransaction, "base64");
    expect(bytes.length).toBe(1163);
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
      fee: SPONSORED,
      message:
        "This vault withdrawal cannot fit in one Solana transaction, even with a compact request binding.",
    },
    {
      name: "a partner fee payer",
      fee: { feePayer: SPONSOR },
      message:
        "This vault withdrawal cannot fit in one Solana transaction with a separate fee payer. Retry without feePayer so the owner can always exit.",
    },
  ])(
    "refuses a request too large even compact, $name, with a typed 400 and no RPC",
    async ({ fee, message }) => {
      buildQueuedWithdrawalRequest.mockResolvedValue(oversizedPlan());

      await expect(prepare(fee)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message,
        details: { reason: "transaction_too_large" },
      });
      expect(rpcMethods()).toEqual([]);
      expect(createWalletTransaction).not.toHaveBeenCalled();
    }
  );

  it("binds a redemption release the same way, compact when the full binding doesn't fit", async () => {
    // The release binds whatever plan its provider built, so the request plan
    // stands in for one past the limit with the full cancel binding.
    const request: Partial<EarnVaultWithdrawalRequestRow> = {
      organization_id: ACTOR.organizationId,
      project_id: ACTOR.projectId,
      environment: "sandbox",
      position_id: POSITION.id,
      provider: POSITION.provider,
      owner_address: OWNER,
      custody_wallet_id: CUSTODY_WALLET,
      vault_address: POSITION.vaultAddress,
      token_mint: POSITION.tokenMint,
      share_mint: POSITION.shareMint,
      mechanism: "operator_redemption",
      request_address: PLAN.requestAddress,
      share_decimals: 6,
      asset_decimals: 6,
      intermediate_mint: null,
    };

    await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      service.buildCurrentRedemptionRelease(env, {
        actor: ACTOR,
        position: { ...POSITION, custodyWalletId: CUSTODY_WALLET },
        request: request as EarnVaultWithdrawalRequestRow,
        plan: PLAN,
        custodyWalletId: CUSTODY_WALLET,
        ...SPONSORED,
      })
    );

    expect(rpcMethods()).toEqual(["getLatestBlockhash", "simulateTransaction"]);
    const stored = createWalletTransaction.mock.calls[0]?.[0];
    expect(stored).toMatchObject({ action: "cancel", feeMode: "sponsored" });
    const bytes = Buffer.from(stored.unsignedTransaction, "base64");
    expect(bytes.length).toBe(1163);
    expect(memoOf(bytes)).toBe(`sdp:e:sc:${compactId(stored.id)}`);
  });
});
