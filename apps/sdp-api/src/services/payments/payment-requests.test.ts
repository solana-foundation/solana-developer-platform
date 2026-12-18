import { runInClusterScope } from "@sdp/rpc/scope";
import * as solanaRpc from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  decodeTransactionFromRpcResponse,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  lamports,
  pipe,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
  SolanaError,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signature,
  stringifiedBigInt,
  stringifiedNumber,
  type UnixTimestamp,
  unixTimestamp,
} from "@solana/kit";
import { ValidateTransferError } from "@solana/pay";
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  getTransferCheckedInstruction as getToken2022TransferCheckedInstruction,
  getTransferCheckedWithFeeInstruction,
  getWithdrawWithheldTokensFromMintInstruction,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { z } from "zod";
import { asTransactionalClient, getDb } from "@/db/client";
import type {
  PaymentRequestRow,
  SignatureScanPosition,
} from "@/db/repositories/payment-requests.repository";
import { createPostgresPaymentRequestsRepository } from "@/db/repositories/payment-requests.repository.postgres";
import * as repositoryFactory from "@/db/repositories/repository-factory";
import {
  createPaymentRequestsRepository,
  createPaymentsRepository,
  createSystemPaymentRequestsRepository,
} from "@/db/repositories/repository-factory";
import { createPostgresWalletDepositSyncsRepository } from "@/db/repositories/wallet-deposit-syncs.repository.postgres";
import { badRequest } from "@/lib/errors";
import { createTenantScope } from "@/lib/tenant-scope";
import * as observedTransfers from "@/routes/payments/transfers/observed-transfers";
import * as moneyPathEvents from "@/runtime/money-path-events";
import * as paymentAmounts from "@/services/payments/token-amount";
import { TEST_CUSTODY_PUBLIC_KEY } from "@/test/fixtures/custody";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { installClusterRpcResponder } from "@/test/helpers/cluster-rpc";
import { seedProjectCryptoWalletCounterparty } from "@/test/helpers/counterparties";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import {
  type PaymentRequestTenant,
  readTenantPaymentRequest,
  resetPaymentRequestTenant,
  seedTenantPaymentRequest,
} from "@/test/helpers/payment-request-tenant";
import {
  cancelSeededPaymentRequest,
  setPaymentRequestColumns,
} from "@/test/helpers/payment-requests";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import * as paymentRequestTransfer from "./payment-request-transfer";
import * as paymentRequests from "./payment-requests";
import { reconcilePaymentRequest } from "./payment-requests";
import * as rawTransactionEvidence from "./raw-transaction-evidence";

const SIGNATURE = signature(getBase58Decoder().decode(new Uint8Array(64).fill(5)));
const LATER_SIGNATURE = signature(getBase58Decoder().decode(new Uint8Array(64).fill(6)));
const FAILED_SIGNATURE = signature(getBase58Decoder().decode(new Uint8Array(64).fill(4)));
const PAST = "2020-01-01T00:00:00.000Z";
const PAST_SECONDS = BigInt(Date.parse(PAST) / 1000);

async function checkAwaitingPaymentRequest(
  ...args: Parameters<typeof paymentRequests.checkAwaitingPaymentRequest>
) {
  return (await paymentRequests.checkAwaitingPaymentRequest(...args)).row;
}

async function closeLapsedPaymentRequest(
  ...args: Parameters<typeof paymentRequests.closeLapsedPaymentRequest>
) {
  return (await paymentRequests.closeLapsedPaymentRequest(...args)).row;
}

async function checkClosedPaymentRequestForLatePayment(
  ...args: Parameters<typeof paymentRequests.checkClosedPaymentRequestForLatePayment>
) {
  return (await paymentRequests.checkClosedPaymentRequestForLatePayment(...args)).row;
}

let tenant: PaymentRequestTenant;
let signaturesSpy: MockInstance<typeof solanaRpc.getSignaturesForAddress>;
let validateTransferSpy: MockInstance<typeof paymentRequestTransfer.validatePaymentRequestTransfer>;

const validateExactTransfer = paymentRequestTransfer.validatePaymentRequestTransfer;
let statusesSpy: MockInstance<typeof solanaRpc.getSignatureStatuses>;

function signatureStatus(
  confirmationStatus: "confirmed" | "finalized",
  err: solanaRpc.SignatureStatusInfo["err"]
): solanaRpc.SignatureStatusInfo {
  return { slot: 1n, confirmations: null, confirmationStatus, err };
}

const FINALIZED = signatureStatus("finalized", null);
const CONFIRMED_ONLY = signatureStatus("confirmed", null);
const FAILED_ON_CHAIN = signatureStatus("finalized", { InstructionError: [0, "InvalidArgument"] });

function mockStatus(status: solanaRpc.SignatureStatusInfo | null) {
  statusesSpy.mockResolvedValue([status]);
}

function mockUnindexed(
  unindexed: Signature,
  otherwise: (
    sig: Signature
  ) => ReturnType<typeof paymentRequestTransfer.validatePaymentRequestTransfer>
) {
  mockStatus(FINALIZED);
  validateTransferSpy.mockImplementation(async (sig) => {
    if (sig === unindexed) throw new ValidateTransferError("Transaction not found");
    return otherwise(sig);
  });
}

function checkedSignatures() {
  return statusesSpy.mock.calls.map((call) => call[1][0]);
}

function signatureInfo(
  sig: Signature,
  listed: Pick<solanaRpc.SignatureInfo, "blockTime" | "err">
): solanaRpc.SignatureInfo {
  return { signature: sig, slot: 1n, confirmationStatus: "confirmed", ...listed };
}

function mockSignatures(...newestFirst: solanaRpc.SignatureInfo[]) {
  signaturesSpy.mockResolvedValue(newestFirst);
}

function mockNoSignatures() {
  signaturesSpy.mockResolvedValue([]);
}

/** The `getTransaction` response the validator reads. */
type TransactionResponse = Omit<
  Awaited<ReturnType<typeof paymentRequestTransfer.validatePaymentRequestTransfer>>,
  "instructionIndex" | "paidAmount" | "movement"
>;

/** The payment's movement as the deposit sync reads it: the sender, and the block's time. */
const PAYMENT_MOVEMENT = {
  sourceAddress: syntheticAddress(401),
  slot: 1,
  fee: 0,
  occurredAt: "2026-12-01T00:00:00.000Z",
};

function validatedTransfer(
  blockTime: UnixTimestamp | null,
  paidAmount = 1_500_000_000n
): Awaited<ReturnType<typeof paymentRequestTransfer.validatePaymentRequestTransfer>> {
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(address(TEST_CUSTODY_PUBLIC_KEY), message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(7))),
            lastValidBlockHeight: 1n,
          },
          message
        )
    )
  );
  return {
    // The paying transfer is the last instruction; the one before it can move other funds.
    instructionIndex: 1,
    paidAmount,
    movement: PAYMENT_MOVEMENT,
    slot: 1n,
    blockTime,
    version: 0,
    meta: {
      err: null,
      fee: lamports(5_000n),
      logMessages: [],
      preBalances: [],
      postBalances: [],
      rewards: [],
      status: { Ok: null },
      loadedAddresses: { readonly: [], writable: [] },
    },
    transaction: [getBase64EncodedWireTransaction(transaction), "base64"],
  };
}

function mockSettlementSucceeds(blockTime: bigint | null) {
  mockSignatures(signatureInfo(SIGNATURE, { blockTime, err: null }));
  mockStatus(FINALIZED);
  validateTransferSpy.mockResolvedValue(validatedTransfer(null));
}

function createRequest(params: { token: string; expiresAt: string | null }) {
  return createRequestFor({ ...params, amount: "1.5" });
}

function createRequestFor(params: { token: string; amount: string; expiresAt: string | null }) {
  return seedTenantPaymentRequest(env, tenant, params);
}

function onSandbox<T>(fn: () => Promise<T>) {
  return runInClusterScope({ projectId: tenant.projectId, environment: "sandbox" }, fn);
}

function reconcileOnSandbox(row: PaymentRequestRow, setRetryAfter = (_seconds: number) => {}) {
  return onSandbox(() => reconcilePaymentRequest(env, row, setRetryAfter));
}

function checkOnSandbox(row: PaymentRequestRow) {
  return onSandbox(() => checkAwaitingPaymentRequest(env, row));
}

async function listInboundTransfers() {
  const result = await getDb(env)
    .prepare("SELECT * FROM payment_transfers WHERE wallet_id = ?")
    .bind(tenant.walletId)
    .all<Record<string, unknown>>();
  return result.results;
}

async function recordInboundTransferFixture(id: string, recordedSignature: Signature) {
  return required(
    await createPaymentsRepository(
      env,
      createTenantScope({ organizationId: tenant.organizationId, projectId: tenant.projectId })
    ).createTransfer({
      id,
      organizationId: tenant.organizationId,
      projectId: tenant.projectId,
      custodyWalletId: tenant.custodyWalletId,
      walletId: tenant.walletId,
      counterpartyId: null,
      sourceAddress: null,
      destinationAddress: TEST_CUSTODY_PUBLIC_KEY,
      token: SOL_MINT,
      amount: "1.5",
      memo: null,
      type: "transfer",
      direction: "inbound",
      status: "confirmed",
      provider: null,
      providerReference: null,
      deliveryMode: null,
      fiatCurrency: null,
      fiatAmount: null,
      providerData: {},
      serializedTx: null,
      signature: recordedSignature,
      slot: 1,
      initiatedByKeyId: null,
      custodyProposal: null,
    })
  );
}

/**
 * Both movement reads settlement can take answer the same: the finalized raw body normalized
 * (`readInboundAmountIn`), or the parsed body when the normalizer cannot (`readInboundAmountAt`).
 */
function movementReads() {
  const spies = [
    vi.spyOn(observedTransfers, "readInboundAmountAt"),
    vi.spyOn(observedTransfers, "readInboundAmountIn"),
  ];
  const chain = {
    mockResolvedValueOnce(read: observedTransfers.InboundAmountRead) {
      for (const spy of spies) spy.mockResolvedValueOnce(read);
      return chain;
    },
    mockResolvedValue(read: observedTransfers.InboundAmountRead) {
      for (const spy of spies) spy.mockResolvedValue(read);
      return chain;
    },
  };
  return chain;
}

/** The movement reads, unmocked: the builder attributes the payment from the bodies served. */
function restoreMovementReads() {
  vi.mocked(observedTransfers.readInboundAmountAt).mockRestore();
  vi.mocked(observedTransfers.readInboundAmountIn).mockRestore();
}

function installSettlementHooks() {
  const rpc = installClusterRpcResponder();

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    signaturesSpy = vi.spyOn(solanaRpc, "getSignaturesForAddress");
    validateTransferSpy = vi.spyOn(paymentRequestTransfer, "validatePaymentRequestTransfer");
    // Validation reads the movement the deposit sync would record; a test that prices a fee
    // the instruction does not name answers it itself.
    movementReads().mockResolvedValue({
      kind: "moved",
      amount: null,
      atLeast: null,
      movement: PAYMENT_MOVEMENT,
    });
    statusesSpy = vi.spyOn(solanaRpc, "getSignatureStatuses");

    tenant = await resetPaymentRequestTenant(env, "preq_handler_test");
  });
  return rpc;
}

describe("reconcilePaymentRequest", () => {
  installSettlementHooks();

  it("settles an awaiting request and links an inbound transfer attributed to no counterparty", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await seedProjectCryptoWalletCounterparty(getDb(env), {
      organizationId: tenant.organizationId,
      projectId: tenant.projectId,
      createdBy: TEST_USER.id,
      counterpartyId: "cp_preq_handler_saved_payer",
      counterpartyAccountId: "cpa_preq_handler_saved_payer",
      walletAddress: TEST_SOLANA_ADDRESSES.wallet1,
    });
    await setPaymentRequestColumns(env, request.id, {
      counterparty_id: "cp_preq_handler_saved_payer",
    });

    const settled = await reconcileOnSandbox(await readStored(request.id));

    expect(settled).toMatchObject({ status: "paid", paid_late: false });
    expect(await listInboundTransfers()).toMatchObject([
      {
        id: required(settled.fulfilled_by_transfer_id),
        custody_wallet_id: tenant.custodyWalletId,
        wallet_id: tenant.walletId,
        counterparty_id: null,
        destination_address: TEST_CUSTODY_PUBLIC_KEY,
        token: SOL_MINT,
        amount: "1.5",
        type: "transfer",
        direction: "inbound",
        status: "finalized",
        signature: SIGNATURE,
        source_address: PAYMENT_MOVEMENT.sourceAddress,
        block_time: PAYMENT_MOVEMENT.occurredAt,
        created_at: PAYMENT_MOVEMENT.occurredAt,
        fee: 0,
      },
    ]);
  });

  it("converges concurrent reconciles of the same request to a single settlement", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const [a, b] = await Promise.all([reconcileOnSandbox(request), reconcileOnSandbox(request)]);

    const transfers = await listInboundTransfers();
    expect(transfers).toHaveLength(1);
    const transferId = required(transfers[0]).id;
    expect(a).toMatchObject({ status: "paid", fulfilled_by_transfer_id: transferId });
    expect(b).toMatchObject({ status: "paid", fulfilled_by_transfer_id: transferId });
    expect(await listPaymentRequestAudits(request.id, "settle")).toHaveLength(1);
  });

  // An SDP operation that owns the signature is not this payment, and the request never takes
  // its transaction.
  it("does not link a request to a conflicting transfer with the same signature", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    const transfer = await recordInboundTransferFixture("xfr_conflicting_signature", SIGNATURE);
    await getDb(env)
      .prepare("UPDATE payment_transfers SET custody_wallet_id = NULL WHERE id = ?")
      .bind(transfer.id)
      .run();
    mockSettlementSucceeds(null);

    await expect(reconcileOnSandbox(request)).rejects.toThrow(
      "An SDP operation owns the payment's transaction"
    );
    expect(await listInboundTransfers()).toMatchObject([
      { id: transfer.id, custody_wallet_id: null, status: "confirmed" },
    ]);
    expect(await readStored(request.id)).toMatchObject({
      status: "awaiting_payment",
      fulfilled_by_transfer_id: null,
    });
  });

  it.for([
    {
      reason: "not confirmed",
      setup: () => {
        mockStatus(null);
        validateTransferSpy.mockResolvedValue(validatedTransfer(null));
      },
      validated: false,
    },
    {
      reason: "not indexed",
      setup: () => mockUnindexed(SIGNATURE, async () => validatedTransfer(null)),
      validated: true,
    },
  ])(
    "asks the payer to retry instead of answering payable while a candidate is $reason",
    async ({ setup, validated }) => {
      mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
      setup();
      const setRetryAfter = vi.fn();
      const request = await createRequest({ token: SOL_MINT, expiresAt: null });

      await expect(reconcileOnSandbox(request, setRetryAfter)).rejects.toMatchObject({
        code: "RATE_LIMITED",
        statusCode: 429,
      });

      expect(setRetryAfter).toHaveBeenCalledWith(5);
      expect(validateTransferSpy).toHaveBeenCalledTimes(validated ? 1 : 0);
      expect(await listInboundTransfers()).toHaveLength(0);
      expect(await readStored(request.id)).toMatchObject({ status: "awaiting_payment" });
    }
  );

  it("asks the payer to retry while the payment is confirmed but not finalized", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockStatus(CONFIRMED_ONLY);
    validateTransferSpy.mockResolvedValue(validatedTransfer(null));
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    await expect(reconcileOnSandbox(request)).rejects.toMatchObject({ code: "RATE_LIMITED" });

    expect(validateTransferSpy).not.toHaveBeenCalled();
    expect(await listInboundTransfers()).toHaveLength(0);
    expect(await readStored(request.id)).toMatchObject({ status: "awaiting_payment" });
  });

  it("asks the payer to retry while the verify budget leaves candidates unchecked", async () => {
    mockSignatures(
      ...Array.from({ length: 30 }, (_, index) =>
        signatureInfo(signature(getBase58Decoder().decode(new Uint8Array(64).fill(index + 10))), {
          blockTime: null,
          err: null,
        })
      )
    );
    mockStatus(FINALIZED);
    validateTransferSpy.mockRejectedValue(new ValidateTransferError("wrong amount"));

    await expect(
      reconcileOnSandbox(await createRequest({ token: SOL_MINT, expiresAt: null }))
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("does not settle in a background check while a candidate is not indexed yet", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockUnindexed(SIGNATURE, async () => validatedTransfer(null));

    const result = await checkOnSandbox(await createRequest({ token: SOL_MINT, expiresAt: null }));

    expect(result.status).toBe("awaiting_payment");
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("leaves the request awaiting when no transfer references it", async () => {
    mockNoSignatures();

    const result = await reconcileOnSandbox(
      await createRequest({ token: SOL_MINT, expiresAt: null })
    );

    expect(result.status).toBe("awaiting_payment");
    expect(result.fulfilled_by_transfer_id).toBeNull();
    expect(validateTransferSpy).not.toHaveBeenCalled();
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("leaves the request awaiting when the referenced transfer is invalid", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockStatus(FINALIZED);
    validateTransferSpy.mockRejectedValue(new ValidateTransferError("wrong amount"));

    const result = await reconcileOnSandbox(
      await createRequest({ token: SOL_MINT, expiresAt: null })
    );

    expect(result.status).toBe("awaiting_payment");
    expect(result.fulfilled_by_transfer_id).toBeNull();
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("rethrows unexpected errors instead of swallowing them", async () => {
    signaturesSpy.mockRejectedValue(new Error("rpc exploded"));

    await expect(
      reconcileOnSandbox(await createRequest({ token: SOL_MINT, expiresAt: null }))
    ).rejects.toThrow("rpc exploded");
  });

  it("rejects an unresolved legacy request when current state is required", async () => {
    const request: PaymentRequestRow = {
      ...(await createRequest({ token: SOL_MINT, expiresAt: null })),
      custody_wallet_id: null,
    };

    await expect(reconcileOnSandbox(request)).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
    });
    expect(signaturesSpy).not.toHaveBeenCalled();
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("short-circuits non-awaiting requests without touching the chain", async () => {
    const canceled: PaymentRequestRow = {
      ...(await createRequest({ token: SOL_MINT, expiresAt: null })),
      status: "canceled",
    };

    const result = await reconcileOnSandbox(canceled);

    expect(result).toBe(canceled);
    expect(signaturesSpy).not.toHaveBeenCalled();
  });

  it("short-circuits expired requests without touching the chain", async () => {
    const expired = await createRequest({ token: SOL_MINT, expiresAt: "2000-01-01T00:00:00.000Z" });

    const result = await reconcileOnSandbox(expired);

    expect(result.status).toBe("awaiting_payment");
    expect(signaturesSpy).not.toHaveBeenCalled();
  });

  it("lists a legacy whole-second expiry as expired within that database second", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await getDb(env).transaction(async (tx) => {
      const expiry = required(
        await tx.queryOne<{ value: string }>(
          `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS value`
        )
      );
      await tx.execute("UPDATE payment_requests SET expires_at = ? WHERE id = ?", [
        expiry.value,
        request.id,
      ]);
      const repository = createPostgresPaymentRequestsRepository(asTransactionalClient(tx));
      const args = {
        organizationId: tenant.organizationId,
        projectId: tenant.projectId,
        limit: 10,
        offset: 0,
      };

      await expect(
        repository.listPaymentRequests({ ...args, status: "awaiting_payment" })
      ).resolves.toMatchObject({ total: 0 });
      await expect(
        repository.listPaymentRequests({ ...args, status: "expired" })
      ).resolves.toMatchObject({ total: 1 });
    });
  });
});

describe("closeLapsedPaymentRequest", () => {
  installSettlementHooks();

  it("stores expired when the final chain check finds nothing", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toMatchObject({ status: "expired", paid_late: false });
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("settles on time when the payment landed before expires_at", async () => {
    mockSettlementSucceeds(PAST_SECONDS - 10n);
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toMatchObject({ status: "paid", paid_late: false });
  });

  it("settles late when the payment landed after expires_at", async () => {
    mockSettlementSucceeds(PAST_SECONDS + 10n);
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toMatchObject({ status: "paid", paid_late: true });
  });

  it("keeps the request awaiting while the payment is confirmed but not finalized", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: PAST_SECONDS - 10n, err: null }));
    mockStatus(CONFIRMED_ONLY);
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toMatchObject({ status: "awaiting_payment" });
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("judges lateness by the finalized transaction's block time", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: PAST_SECONDS + 10n, err: null }));
    mockStatus(FINALIZED);
    validateTransferSpy.mockResolvedValue(validatedTransfer(unixTimestamp(PAST_SECONDS - 10n)));
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toMatchObject({ status: "paid", paid_late: false });
  });

  it("settles late when the chain gives no block time", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toMatchObject({ status: "paid", paid_late: true });
  });

  it("expires an unresolved legacy request without touching the chain", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });
    await getDb(env)
      .prepare("UPDATE payment_requests SET custody_wallet_id = NULL WHERE id = ?")
      .bind(request.id)
      .run();

    const closed = await onSandbox(() =>
      closeLapsedPaymentRequest(env, { ...request, custody_wallet_id: null })
    );

    expect(closed.status).toBe("expired");
    expect(closed.last_verified_at).toBeNull();
    expect(signaturesSpy).not.toHaveBeenCalled();
  });

  it("leaves a request another writer already settled", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await reconcileOnSandbox(request);

    const closed = await onSandbox(() =>
      closeLapsedPaymentRequest(env, { ...request, expires_at: PAST })
    );

    expect(closed).toMatchObject({ status: "paid", paid_late: false });
    expect(await listInboundTransfers()).toHaveLength(1);
  });

  it("leaves an unexpired request to the awaiting lanes", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const closed = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(closed).toBe(request);
    expect(signaturesSpy).not.toHaveBeenCalled();
  });
});

describe("checkClosedPaymentRequestForLatePayment", () => {
  installSettlementHooks();

  it("uses a recovered on-time block timestamp for paidLate", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });
    const expired = await onSandbox(() => closeLapsedPaymentRequest(env, request));
    mockSettlementSucceeds(null);
    const occurredAt = new Date(Number(PAST_SECONDS - 60n) * 1000).toISOString();
    const validated = validatedTransfer(null);
    validated.movement = { ...validated.movement, occurredAt };
    validateTransferSpy.mockResolvedValue(validated);
    const paid = await onSandbox(() => checkClosedPaymentRequestForLatePayment(env, expired));
    expect(await listInboundTransfers()).toMatchObject([{ created_at: occurredAt }]);
    expect(paid).toMatchObject({ status: "paid", paid_late: false });
  });

  it("moves an expired request to paid late when a payment shows up", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });
    const expired = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    mockSettlementSucceeds(PAST_SECONDS + 60n);
    const late = await onSandbox(() => checkClosedPaymentRequestForLatePayment(env, expired));

    const transfers = await listInboundTransfers();
    expect(transfers).toHaveLength(1);
    const transferId = required(transfers[0]).id;
    expect(late).toMatchObject({
      status: "paid",
      paid_late: true,
      fulfilled_by_transfer_id: transferId,
    });
    expect(await listPaymentRequestAudits(request.id, "settle")).toEqual([
      {
        organizationId: TEST_ORG.id,
        metadata: {
          projectId: tenant.projectId,
          fromStatus: "expired",
          paidLate: true,
          transferId,
          signature: SIGNATURE,
          slot: "1",
          blockTime: "1577836860",
          amount: "1.5",
          tokenMint: SOL_MINT,
          destination: TEST_CUSTODY_PUBLIC_KEY,
          walletId: tenant.walletId,
        },
      },
    ]);
  });

  it("keeps an expired request expired while no payment shows up", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });
    const expired = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    const checked = await onSandbox(() => checkClosedPaymentRequestForLatePayment(env, expired));

    expect(checked).toMatchObject({ status: "expired", paid_late: false });
    expect(await listInboundTransfers()).toHaveLength(0);
  });
});

describe("checkAwaitingPaymentRequest", () => {
  installSettlementHooks();

  it("settles an unexpired awaiting request", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const checked = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(checked).toMatchObject({ status: "paid", paid_late: false });
  });

  it("skips an unresolved legacy request without touching the chain", async () => {
    const request: PaymentRequestRow = {
      ...(await createRequest({ token: SOL_MINT, expiresAt: null })),
      custody_wallet_id: null,
    };

    const checked = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(checked).toBe(request);
    expect(signaturesSpy).not.toHaveBeenCalled();
  });
});

const auditRowSchema = z.object({ organization_id: z.string(), metadata: z.string() });
const auditMetadataSchema = z.record(z.string(), z.unknown());

async function listPaymentRequestAudits(requestId: string, action: "settle" | "update") {
  const result = await getDb(env)
    .prepare(
      "SELECT organization_id, metadata FROM audit_logs WHERE resource_type = 'payment_request' AND resource_id = ? AND action = ?"
    )
    .bind(requestId, action)
    .all();
  return result.results.map((raw) => {
    const row = auditRowSchema.parse(raw);
    return {
      organizationId: row.organization_id,
      metadata: auditMetadataSchema.parse(JSON.parse(row.metadata)),
    };
  });
}

describe("settlement audit", () => {
  installSettlementHooks();

  it("records one settle entry for the awaiting to paid transition", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const settled = await reconcileOnSandbox(request);
    await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(await listPaymentRequestAudits(request.id, "settle")).toEqual([
      {
        organizationId: TEST_ORG.id,
        metadata: {
          projectId: tenant.projectId,
          fromStatus: "awaiting_payment",
          paidLate: false,
          transferId: required(settled.fulfilled_by_transfer_id),
          signature: SIGNATURE,
          slot: "1",
          // The movement's block time, read by the parser when the transaction carried none.
          blockTime: String(parseStoredTimestamp(PAYMENT_MOVEMENT.occurredAt) / 1000),
          amount: "1.5",
          tokenMint: SOL_MINT,
          destination: TEST_CUSTODY_PUBLIC_KEY,
          walletId: tenant.walletId,
        },
      },
    ]);
  });
});

describe("verified check stamp", () => {
  installSettlementHooks();

  it("reports a check on a request that lapsed after selection as not reading the chain", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const check = await onSandbox(() => paymentRequests.checkAwaitingPaymentRequest(env, request));

    expect(check).toEqual({ row: request, outcome: { kind: "skipped" } });
    expect(signaturesSpy).not.toHaveBeenCalled();
  });

  it("reports a completed search as reading the chain even when it finds nothing", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const check = await onSandbox(() => paymentRequests.checkAwaitingPaymentRequest(env, request));

    expect(check).toEqual({ row: request, outcome: { kind: "read" } });
  });

  it("expires a lapsed request whose mint is no longer admitted without claiming a chain read", async () => {
    vi.spyOn(paymentAmounts, "loadPaymentMint").mockRejectedValue(
      badRequest("Token mint account does not exist")
    );
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const check = await onSandbox(() => paymentRequests.closeLapsedPaymentRequest(env, request));

    expect(check).toMatchObject({
      row: { status: "expired", last_verified_at: null },
      outcome: { kind: "blocked", reason: "mint_not_admitted" },
    });
    expect(signaturesSpy).not.toHaveBeenCalled();
  });

  it("stamps last_verified_at when a payer-path check settles the request", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    await reconcileOnSandbox(request);

    expect((await readStored(request.id)).last_verified_at).not.toBeNull();
  });

  it("stamps last_verified_at when the expiry lane stores expired", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect((await readStored(request.id)).last_verified_at).not.toBeNull();
  });
});

describe("expiry audit", () => {
  installSettlementHooks();

  it("records one update entry when the expiry lane stores expired", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    await onSandbox(() => closeLapsedPaymentRequest(env, request));
    await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(await listPaymentRequestAudits(request.id, "update")).toEqual([
      {
        organizationId: TEST_ORG.id,
        metadata: {
          projectId: tenant.projectId,
          fromStatus: "awaiting_payment",
          toStatus: "expired",
          expiresAt: PAST,
          amount: "1.5",
          tokenMint: SOL_MINT,
          destination: TEST_CUSTODY_PUBLIC_KEY,
          walletId: tenant.walletId,
        },
      },
    ]);
  });

  it("records nothing when the request was already settled", async () => {
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await reconcileOnSandbox(request);
    mockNoSignatures();

    await onSandbox(() => closeLapsedPaymentRequest(env, { ...request, expires_at: PAST }));

    expect(await listPaymentRequestAudits(request.id, "update")).toHaveLength(0);
  });
});

async function exactTransferResponse(params: {
  token: string;
  rawAmount: bigint;
  reference: Address;
  lookupTable: Address | null;
  version?: 0 | 1;
  /** What the recipient's balance rose by, when another transfer adds to it; `rawAmount` if unset. */
  balanceGain?: bigint;
}): Promise<TransactionResponse> {
  const { token, rawAmount, reference, lookupTable } = params;
  const gain = params.balanceGain ?? rawAmount;
  const owner = address(TEST_CUSTODY_PUBLIC_KEY);
  const source = createNoopSigner(syntheticAddress(332));
  const destination =
    token === SOL_MINT
      ? owner
      : (
          await findAssociatedTokenPda({
            owner,
            mint: address(token),
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          })
        )[0];
  const instruction =
    token === SOL_MINT
      ? getTransferSolInstruction({ source, destination, amount: rawAmount })
      : getTransferCheckedInstruction({
          source: syntheticAddress(333),
          mint: address(token),
          destination,
          authority: source,
          amount: rawAmount,
          decimals: 6,
        });
  const referenced = {
    ...instruction,
    accounts: [...instruction.accounts, { address: reference, role: AccountRole.READONLY }],
  };
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(source.address, message),
    (message) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(7))),
          lastValidBlockHeight: 1n,
        },
        message
      ),
    (message) => appendTransactionMessageInstructions([referenced], message)
  );
  // Kit 7 can encode and decode v1, but createTransactionMessage does not type v1 yet.
  // This fixture uses the same static-account message with v1's mandatory limits.
  let transaction: ReturnType<typeof compileTransaction>;
  switch (params.version) {
    case 1:
      transaction = compileTransaction({
        ...message,
        version: 1 as const,
        config: { computeUnitLimit: 200_000, loadedAccountsDataSizeLimit: 64 * 1024 },
      });
      break;
    case 0:
    case undefined:
      transaction = compileTransaction(
        lookupTable === null
          ? message
          : compressTransactionMessageUsingAddressLookupTables(message, {
              [lookupTable]: [destination],
            })
      );
      break;
    default: {
      const exhaustive: never = params.version;
      throw new Error(`Unsupported transaction version: ${exhaustive}`);
    }
  }
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const loadedWritable = lookupTable === null ? [] : [destination];
  const accountKeys = [...compiled.staticAccounts, ...loadedWritable];
  const accountIndex = accountKeys.indexOf(destination);
  const tokenBalance = (amount: bigint) => ({
    accountIndex,
    mint: address(token),
    owner,
    programId: TOKEN_PROGRAM_ADDRESS,
    uiTokenAmount: {
      amount: stringifiedBigInt(amount.toString()),
      decimals: 6,
      uiAmount: null,
      uiAmountString: stringifiedNumber(formatDecimalAmount(amount, 6)),
    },
  });
  return {
    slot: 1n,
    blockTime: null,
    version: params.version === 1 ? 1 : 0,
    meta: {
      err: null,
      fee: lamports(5_000n),
      logMessages: [],
      preBalances: accountKeys.map(() => lamports(0n)),
      postBalances: accountKeys.map((account) =>
        lamports(token === SOL_MINT && account === destination ? gain : 0n)
      ),
      preTokenBalances: token === SOL_MINT ? [] : [tokenBalance(0n)],
      postTokenBalances: token === SOL_MINT ? [] : [tokenBalance(gain)],
      rewards: [],
      status: { Ok: null },
      loadedAddresses: { readonly: [], writable: loadedWritable },
    },
    transaction: [getBase64EncodedWireTransaction(transaction), "base64"],
  };
}

/**
 * A successful Token-2022 `TransferCheckedWithFee` of `gross` to the custody wallet's ATA, naming
 * `reference`, whose recipient balance rises by `received`.
 */
async function transferWithFeeResponse(params: {
  mint: Address;
  reference: Address;
  gross: bigint;
  fee: bigint;
  received: bigint;
  /** A plain `TransferChecked`, which names no fee the mint withholds. */
  feeUnstated?: boolean;
  second?: boolean;
  feeWithdrawal?: boolean;
}): Promise<TransactionResponse> {
  const owner = address(TEST_CUSTODY_PUBLIC_KEY);
  const payer = createNoopSigner(syntheticAddress(338));
  const [destination] = await findAssociatedTokenPda({
    owner,
    mint: params.mint,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  const accounts = {
    source: syntheticAddress(339),
    mint: params.mint,
    destination,
    authority: payer,
    amount: params.gross,
    decimals: 6,
  };
  const transfer = params.feeUnstated
    ? getToken2022TransferCheckedInstruction(accounts)
    : getTransferCheckedWithFeeInstruction({ ...accounts, fee: params.fee });
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(payer.address, message),
    (message) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(7))),
          lastValidBlockHeight: 1n,
        },
        message
      ),
    (message) =>
      appendTransactionMessageInstructions(
        [
          ...(params.feeWithdrawal
            ? [
                getWithdrawWithheldTokensFromMintInstruction({
                  mint: params.mint,
                  feeReceiver: destination,
                  withdrawWithheldAuthority: payer,
                }),
              ]
            : []),
          ...(params.second
            ? [getToken2022TransferCheckedInstruction({ ...accounts, amount: 1_000_000n })]
            : []),
          {
            ...transfer,
            accounts: [
              ...transfer.accounts,
              { address: params.reference, role: AccountRole.READONLY },
            ],
          },
        ],
        message
      )
  );
  const transaction = compileTransaction(message);
  const accountKeys = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  ).staticAccounts;
  const tokenBalance = (amount: bigint) => ({
    accountIndex: accountKeys.indexOf(destination),
    mint: params.mint,
    owner,
    programId: TOKEN_2022_PROGRAM_ADDRESS,
    uiTokenAmount: {
      amount: stringifiedBigInt(amount.toString()),
      decimals: 6,
      uiAmount: null,
      uiAmountString: stringifiedNumber(formatDecimalAmount(amount, 6)),
    },
  });
  return {
    slot: 1n,
    blockTime: null,
    version: 0,
    meta: {
      err: null,
      fee: lamports(5_000n),
      logMessages: [],
      preBalances: accountKeys.map(() => lamports(0n)),
      postBalances: accountKeys.map(() => lamports(0n)),
      preTokenBalances: [
        tokenBalance(0n),
        ...(params.feeWithdrawal
          ? [
              {
                ...tokenBalance(params.gross),
                accountIndex: accountKeys.indexOf(accounts.source),
                owner: payer.address,
              },
            ]
          : []),
      ],
      postTokenBalances: [
        tokenBalance(params.received),
        ...(params.feeWithdrawal
          ? [
              {
                ...tokenBalance(0n),
                accountIndex: accountKeys.indexOf(accounts.source),
                owner: payer.address,
              },
            ]
          : []),
      ],
      rewards: [],
      status: { Ok: null },
      loadedAddresses: { readonly: [], writable: [] },
    },
    transaction: [getBase64EncodedWireTransaction(transaction), "base64"],
  };
}

/**
 * A successful transaction that names `reference` and ends in Token-2022 `Reallocate` (29), which
 * the legacy token client's `identifyTokenInstruction` does not recognize.
 */
function unrecognizedToken2022Response(reference: Address): TransactionResponse {
  const owner = createNoopSigner(syntheticAddress(336));
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(owner.address, message),
    (message) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(7))),
          lastValidBlockHeight: 1n,
        },
        message
      ),
    (message) =>
      appendTransactionMessageInstructions(
        [
          {
            programAddress: TOKEN_2022_PROGRAM_ADDRESS,
            accounts: [
              { address: syntheticAddress(337), role: AccountRole.WRITABLE },
              { address: owner.address, role: AccountRole.WRITABLE_SIGNER },
              { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
              { address: reference, role: AccountRole.READONLY },
            ],
            // Reallocate with one MemoTransfer (8) extension, little-endian u16.
            data: new Uint8Array([29, 8, 0]),
          },
        ],
        message
      )
  );
  const transaction = compileTransaction(message);
  const accountCount = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes)
    .staticAccounts.length;
  return {
    slot: 1n,
    blockTime: null,
    version: 0,
    meta: {
      err: null,
      fee: lamports(5_000n),
      logMessages: [],
      preBalances: Array.from({ length: accountCount }, () => lamports(0n)),
      postBalances: Array.from({ length: accountCount }, () => lamports(0n)),
      preTokenBalances: [],
      postTokenBalances: [],
      rewards: [],
      status: { Ok: null },
      loadedAddresses: { readonly: [], writable: [] },
    },
    transaction: [getBase64EncodedWireTransaction(transaction), "base64"],
  };
}

// JSON-RPC token amounts are strings; all numeric fixture metadata is small.
function asRpcJson<T>(response: T) {
  return JSON.parse(
    JSON.stringify(response, (_, value) => (typeof value === "bigint" ? Number(value) : value))
  );
}

describe("exact transfer validation", () => {
  const rpc = installSettlementHooks();

  function mockExactCandidate() {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockStatus(FINALIZED);
    validateTransferSpy.mockImplementation(validateExactTransfer);
  }

  it.each([
    {
      label: "legacy excessive precision",
      token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      amount: "1.0000001",
      received: 1_000_000n,
      status: "awaiting_payment",
    },
    {
      label: "exact SPL above 2^53",
      token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      amount: "9007199254.740993",
      received: 9007199254740993n,
      status: "paid",
    },
    {
      label: "one raw unit short above 2^53",
      token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      amount: "9007199254.740993",
      received: 9007199254740992n,
      status: "awaiting_payment",
    },
    {
      label: "one lamport short",
      token: SOL_MINT,
      amount: "1.5",
      received: 1_499_999_999n,
      status: "awaiting_payment",
    },
  ])("checks $label with real transfer validation", async ({ token, amount, received, status }) => {
    const request = await createRequestFor({ token, amount, expiresAt: null });
    mockExactCandidate();
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await exactTransferResponse({
          token,
          rawAmount: received,
          reference: address(request.reference),
          lookupTable: null,
        })
      )
    );

    const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(settled.status).toBe(status);
    expect(await listInboundTransfers()).toHaveLength(status === "paid" ? 1 : 0);
  });

  // A recorded movement keeps its time forever: until the parsed body and its block time can be
  // read, the candidate stays unresolved, never recorded at the time of the scan.
  it("retries a payment whose movement cannot be read yet, then records it at its block time", async () => {
    const request = await createRequestFor({ token: SOL_MINT, amount: "1.5", expiresAt: null });
    mockExactCandidate();
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await exactTransferResponse({
          token: SOL_MINT,
          rawAmount: 1_500_000_000n,
          reference: address(request.reference),
          lookupTable: null,
        })
      )
    );
    movementReads().mockResolvedValueOnce({ kind: "unread" }).mockResolvedValue({
      kind: "moved",
      amount: null,
      atLeast: null,
      movement: PAYMENT_MOVEMENT,
    });

    const first = await onSandbox(() => checkAwaitingPaymentRequest(env, request));
    expect(first.status).toBe("awaiting_payment");
    expect((await readStored(request.id)).signature_scan_cursor).toBeNull();
    expect(await listInboundTransfers()).toHaveLength(0);

    const second = await onSandbox(async () =>
      checkAwaitingPaymentRequest(env, await readStored(request.id))
    );
    expect(second.status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([
      {
        amount: "1.5",
        source_address: PAYMENT_MOVEMENT.sourceAddress,
        block_time: PAYMENT_MOVEMENT.occurredAt,
      },
    ]);
  });

  // The recipient's account sends 0.5 USDC in the same transaction and receives the referenced
  // 2 USDC: its balance rises 1.5, but the payment, and the ledger row, is the 2 USDC transfer,
  // whichever writer records it first.
  it.each([
    { order: "settlement first", depositFirst: false },
    { order: "deposit first", depositFirst: true },
  ])("records the referenced transfer's own amount ($order)", async ({ depositFirst }) => {
    const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
    const request = await createRequestFor({ token: usdc, amount: "1.5", expiresAt: null });
    if (depositFirst) {
      await getDb(env).execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
           source_address, destination_address, token, amount, type, direction, status, signature,
           observed_at, instruction_index, created_at, updated_at)
         VALUES ('xfr_recorded_usdc', ?, ?, ?, ?, NULL, ?, ?, '2', 'transfer', 'inbound',
           'finalized', ?, now(), 0, sdp_iso_now(), sdp_iso_now())`,
        [
          tenant.organizationId,
          tenant.projectId,
          tenant.custodyWalletId,
          tenant.walletId,
          TEST_CUSTODY_PUBLIC_KEY,
          usdc,
          SIGNATURE,
        ]
      );
    }
    mockExactCandidate();
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await exactTransferResponse({
          token: usdc,
          rawAmount: 2_000_000n,
          balanceGain: 1_500_000n,
          reference: address(request.reference),
          lookupTable: null,
        })
      )
    );

    const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(settled.status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([{ amount: "2", instruction_index: 0 }]);
  });

  // The referenced instruction is the payment: another transfer that tops the balance up to the
  // amount does not pay for it, and the scan moves past the candidate.
  it("refuses a referenced transfer short of the amount, whatever else the recipient got", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    mockExactCandidate();
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await exactTransferResponse({
          token: SOL_MINT,
          rawAmount: 500_000_000n,
          balanceGain: 1_500_000_000n,
          reference: address(request.reference),
          lookupTable: null,
        })
      )
    );

    const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(settled.status).toBe("awaiting_payment");
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  // Settlement validates and attributes the payment from one finalized raw read: the movement
  // comes from the same body through the deposit sync's builder, never a second parsed read.
  it("reads each candidate's transaction once", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    mockExactCandidate();
    restoreMovementReads();
    rpc.answer("getBlockTime", 1_700_000_000);
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await exactTransferResponse({
          token: SOL_MINT,
          rawAmount: 1_500_000_000n,
          reference: address(request.reference),
          lookupTable: null,
        })
      )
    );

    expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe("paid");
    expect(rpc.requests.filter((request) => request.method === "getTransaction")).toHaveLength(1);
    expect(await listInboundTransfers()).toMatchObject([
      {
        amount: "1.5",
        source_address: String(syntheticAddress(332)),
        fee: 5_000,
        block_time: "2023-11-14T22:13:20.000Z",
      },
    ]);
  });

  // A raw body the normalizer cannot read falls back to the parsed body, which must be the same
  // successful transaction at the raw body's slot.
  it("reads the parsed fallback at the raw body's slot", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    mockExactCandidate();
    const response = await exactTransferResponse({
      token: SOL_MINT,
      rawAmount: 1_500_000_000n,
      reference: address(request.reference),
      lookupTable: null,
    });
    rpc.answer("getTransaction", asRpcJson(response));
    vi.spyOn(rawTransactionEvidence, "transactionEvidenceFromRaw").mockReturnValue(null);
    movementReads().mockResolvedValue({ kind: "unread" });

    expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe(
      "awaiting_payment"
    );
    expect(vi.mocked(observedTransfers.readInboundAmountAt)).toHaveBeenCalledWith(
      SIGNATURE,
      expect.any(Number),
      expect.any(String),
      { slot: BigInt(response.slot) }
    );
  });

  it("settles an inbound v1 payment without broadcasting v1", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    mockExactCandidate();
    const response = await exactTransferResponse({
      token: SOL_MINT,
      rawAmount: 1_500_000_000n,
      reference: address(request.reference),
      lookupTable: null,
      version: 1,
    });
    rpc.answer("getTransaction", asRpcJson(response));

    expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([{ signature: SIGNATURE }]);
    // Kit omits the commitment from the request when it is the RPC default, finalized.
    expect(required(rpc.requests.find((call) => call.method === "getTransaction")).params).toEqual([
      SIGNATURE,
      { encoding: "base64", maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION },
    ]);
  });

  it.each([
    { received: 1_500_000n, status: "paid" },
    { received: 1_499_999n, status: "awaiting_payment" },
  ])(
    "settles only sufficient payments into a fresh ATA: $received",
    async ({ received, status }) => {
      const request = await createRequest({
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        expiresAt: null,
      });
      mockExactCandidate();
      const response = await exactTransferResponse({
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        rawAmount: received,
        reference: address(request.reference),
        lookupTable: null,
      });
      if (response.meta === null) throw new Error("Fixture requires metadata");
      rpc.answer(
        "getTransaction",
        asRpcJson({ ...response, meta: { ...response.meta, preTokenBalances: [] } })
      );

      expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe(
        status
      );
      expect(await listInboundTransfers()).toHaveLength(status === "paid" ? 1 : 0);
    }
  );

  it.each(["wrong program", "wrong mint", "wrong decimals", "failed transaction"])(
    "rejects a fresh ATA payment with %s",
    async (fault) => {
      const request = await createRequest({
        token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        expiresAt: null,
      });
      mockExactCandidate();
      const response = await exactTransferResponse({
        token: fault === "wrong program" ? SOL_MINT : WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        rawAmount: 1_500_000n,
        reference: address(request.reference),
        lookupTable: null,
      });
      if (response.meta === null) throw new Error("Fixture requires metadata");
      const postTokenBalances = required(response.meta.postTokenBalances).map((balance) => ({
        ...balance,
        mint: fault === "wrong mint" ? syntheticAddress(502) : balance.mint,
        uiTokenAmount: {
          ...balance.uiTokenAmount,
          decimals: fault === "wrong decimals" ? 5 : balance.uiTokenAmount.decimals,
        },
      }));
      rpc.answer(
        "getTransaction",
        asRpcJson({
          ...response,
          meta: {
            ...response.meta,
            preTokenBalances: [],
            postTokenBalances,
            err:
              fault === "failed transaction" ? { InstructionError: [0, "InvalidArgument"] } : null,
          },
        })
      );

      expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe(
        "awaiting_payment"
      );
      expect(await listInboundTransfers()).toHaveLength(0);
    }
  );

  it("settles an SPL payment whose recipient ATA loads from an address lookup table", async () => {
    const request = await createRequest({
      token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      expiresAt: null,
    });
    mockExactCandidate();
    const response = await exactTransferResponse({
      token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      rawAmount: 1_500_000n,
      reference: address(request.reference),
      lookupTable: syntheticAddress(335),
    });
    const [recipientAta] = await findAssociatedTokenPda({
      owner: address(TEST_CUSTODY_PUBLIC_KEY),
      mint: address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const { compiledMessage, loadedAddresses } = decodeTransactionFromRpcResponse(response);
    expect(compiledMessage.staticAccounts).not.toContain(recipientAta);
    expect(loadedAddresses).toEqual({ readonly: [], writable: [recipientAta] });
    rpc.answer("getTransaction", asRpcJson(response));

    expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe("paid");
    expect(await listInboundTransfers()).toHaveLength(1);
  });

  it("still rejects a transfer whose reference does not match the request", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    mockExactCandidate();
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await exactTransferResponse({
          token: SOL_MINT,
          rawAmount: 1_500_000_000n,
          reference: syntheticAddress(334),
          lookupTable: null,
        })
      )
    );

    expect((await onSandbox(() => checkAwaitingPaymentRequest(env, request))).status).toBe(
      "awaiting_payment"
    );
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  describe("when the last instruction is a Token-2022 instruction the token client cannot name", () => {
    const USDG = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;

    it("rejects the candidate instead of failing the check", async () => {
      const request = await createRequest({ token: USDG, expiresAt: null });
      mockExactCandidate();
      rpc.answer(
        "getTransaction",
        asRpcJson(unrecognizedToken2022Response(address(request.reference)))
      );

      const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

      expect(settled.status).toBe("awaiting_payment");
      expect((await readStored(request.id)).signature_scan_cursor).toBe(SIGNATURE);
    });

    it("leaves the request open to its payment link", async () => {
      const request = await createRequest({ token: USDG, expiresAt: null });
      mockExactCandidate();
      rpc.answer(
        "getTransaction",
        asRpcJson(unrecognizedToken2022Response(address(request.reference)))
      );

      await expect(reconcileOnSandbox(request)).resolves.toMatchObject({
        status: "awaiting_payment",
      });
    });

    it("still settles a payment that lands after it", async () => {
      const request = await createRequest({ token: USDG, expiresAt: null });
      mockSignatures(
        signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
        signatureInfo(SIGNATURE, { blockTime: null, err: null })
      );
      mockStatus(FINALIZED);
      validateTransferSpy.mockImplementation(async (sig, fields) =>
        sig === SIGNATURE ? validateExactTransfer(sig, fields) : validatedTransfer(null)
      );
      rpc.answer(
        "getTransaction",
        asRpcJson(unrecognizedToken2022Response(address(request.reference)))
      );

      const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

      expect(settled.status).toBe("paid");
      expect(await listInboundTransfers()).toMatchObject([{ signature: LATER_SIGNATURE }]);
    });
  });

  it.each([
    { received: 1_500_000n, status: "paid" },
    { received: 1_499_999n, status: "awaiting_payment" },
  ])(
    "settles a transfer-fee mint's TransferCheckedWithFee payment only when $received arrives",
    async ({ received, status }) => {
      const usdg = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;
      const request = await createRequest({ token: usdg, expiresAt: null });
      mockExactCandidate();
      rpc.answer(
        "getTransaction",
        asRpcJson(
          await transferWithFeeResponse({
            mint: address(usdg),
            reference: address(request.reference),
            gross: 1_515_152n,
            fee: 15_152n,
            received,
          })
        )
      );

      const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

      expect(settled.status).toBe(status);
      expect(await listInboundTransfers()).toHaveLength(status === "paid" ? 1 : 0);
    }
  );

  it("does not count a withheld fee withdrawal as part of the referenced transfer", async () => {
    const mint = address(WELL_KNOWN_TOKENS.USDG.mints.devnet.address);
    const request = await createRequestFor({ token: mint, amount: "10", expiresAt: null });
    const sig = signature(getBase58Decoder().decode(new Uint8Array(64).fill(112)));
    mockSignatures(signatureInfo(sig, { blockTime: null, err: null }));
    mockStatus(FINALIZED);
    validateTransferSpy.mockImplementation(validateExactTransfer);
    restoreMovementReads();
    // Model both RPC encodings for one transaction. The reference is on the second credit only.
    const response = await transferWithFeeResponse({
      mint,
      reference: address(request.reference),
      gross: 10_000_000n,
      fee: 50_000n,
      received: 10_000_000n,
      feeUnstated: true,
      feeWithdrawal: true,
    });
    // One transaction: both encodings carry the block's time.
    const raw = { ...asRpcJson(response), blockTime: 1700000000 };
    const owner = address(TEST_CUSTODY_PUBLIC_KEY);
    const [dest] = await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    });
    const keys = decodeTransactionFromRpcResponse(response).compiledMessage.staticAccounts;
    const authority = syntheticAddress(338);
    const parsed = {
      ...raw,
      blockTime: 1700000000,
      transaction: {
        signatures: [sig],
        message: {
          accountKeys: keys.map((pubkey) => ({ pubkey })),
          instructions: [
            {
              program: "spl-token",
              programId: TOKEN_2022_PROGRAM_ADDRESS,
              parsed: {
                type: "withdrawWithheldTokensFromMint",
                info: { mint, feeRecipient: dest, withdrawWithheldAuthority: authority },
              },
            },
            {
              program: "spl-token",
              programId: TOKEN_2022_PROGRAM_ADDRESS,
              parsed: {
                type: "transferChecked",
                info: {
                  source: syntheticAddress(339),
                  destination: dest,
                  mint,
                  authority,
                  tokenAmount: {
                    amount: "10000000",
                    decimals: 6,
                    uiAmount: 10,
                    uiAmountString: "10",
                  },
                },
              },
            },
          ],
        },
      },
    };
    rpc.respond("getTransaction", ({ params }) => ({
      result:
        z.object({ encoding: z.string() }).parse(params[1]).encoding === "base64" ? raw : parsed,
    }));
    const { extension } = await import("@solana-program/token-2022");
    const { mintAccountInfoResult } = await import("@/test/helpers/token-mints");
    const terms = { epoch: 0n, maximumFee: 50_000n, transferFeeBasisPoints: 100 };
    rpc.answer(
      "getAccountInfo",
      mintAccountInfoResult({
        decimals: 6,
        extensions: [
          extension("TransferFeeConfig", {
            transferFeeConfigAuthority: authority,
            withdrawWithheldAuthority: authority,
            withheldAmount: 0n,
            olderTransferFee: terms,
            newerTransferFee: terms,
          }),
        ],
      })
    );
    rpc.answer("getEpochSchedule", {
      slotsPerEpoch: 432000,
      leaderScheduleSlotOffset: 432000,
      warmup: false,
      firstNormalEpoch: 0,
      firstNormalSlot: 0,
    });
    // 0.05 withdrawn plus 9.95 received from the referenced TransferChecked.
    const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(settled.status).toBe("awaiting_payment");
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  it("rejects the referenced 10 when it delivers 9.95 beside another credit", async () => {
    const mint = address(WELL_KNOWN_TOKENS.USDG.mints.devnet.address);
    const request = await createRequestFor({ token: mint, amount: "10", expiresAt: null });
    mockExactCandidate();
    restoreMovementReads();
    // Model both RPC encodings for one transaction. The reference is on the second credit only.
    const response = await transferWithFeeResponse({
      mint,
      reference: address(request.reference),
      gross: 10_000_000n,
      fee: 50_000n,
      received: 10_940_000n,
      feeUnstated: true,
      second: true,
    });
    // One transaction: both encodings carry the block's time.
    const raw = { ...asRpcJson(response), blockTime: 1700000000 };
    const owner = address(TEST_CUSTODY_PUBLIC_KEY);
    const [dest] = await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    });
    const keys = decodeTransactionFromRpcResponse(response).compiledMessage.staticAccounts;
    const authority = syntheticAddress(338);
    const parsed = {
      ...raw,
      blockTime: 1700000000,
      transaction: {
        signatures: [SIGNATURE],
        message: {
          accountKeys: keys.map((pubkey) => ({ pubkey })),
          instructions: [1, 10].map((n) => ({
            program: "spl-token",
            programId: TOKEN_2022_PROGRAM_ADDRESS,
            parsed: {
              type: "transferChecked",
              info: {
                source: syntheticAddress(339),
                destination: dest,
                mint,
                authority,
                tokenAmount: {
                  amount: String(n * 1e6),
                  decimals: 6,
                  uiAmount: n,
                  uiAmountString: String(n),
                },
              },
            },
          })),
        },
      },
    };
    rpc.respond("getTransaction", ({ params }) => ({
      result:
        z.object({ encoding: z.string() }).parse(params[1]).encoding === "base64" ? raw : parsed,
    }));
    const { extension } = await import("@solana-program/token-2022");
    const { mintAccountInfoResult } = await import("@/test/helpers/token-mints");
    const terms = { epoch: 0n, maximumFee: 50_000n, transferFeeBasisPoints: 100 };
    rpc.answer(
      "getAccountInfo",
      mintAccountInfoResult({
        decimals: 6,
        extensions: [
          extension("TransferFeeConfig", {
            transferFeeConfigAuthority: authority,
            withdrawWithheldAuthority: authority,
            withheldAmount: 0n,
            olderTransferFee: terms,
            newerTransferFee: terms,
          }),
        ],
      })
    );
    rpc.answer("getEpochSchedule", {
      slotsPerEpoch: 432000,
      leaderScheduleSlotOffset: 432000,
      warmup: false,
      firstNormalEpoch: 0,
      firstNormalSlot: 0,
    });
    const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    expect(settled.status).toBe("awaiting_payment");
    expect(await listInboundTransfers()).toHaveLength(0);
  });

  // A Token-2022 TransferChecked names no fee: its amount is what the deposit sync's parser
  // attributes. Known, it decides. Unknown (a schedule the mint no longer keeps), the payment
  // settles without an amount only when the transaction proves the transfer left at least the
  // request; another credit to the same account never makes up the difference.
  it.each([
    {
      label: "a fee known for its epoch",
      attributed: "1.5",
      atLeast: "1.5",
      status: "paid",
      amount: "1.5",
    },
    {
      label: "an unknown fee the transaction bounds above the amount",
      attributed: null,
      atLeast: "1.5",
      status: "paid",
      amount: null,
    },
    {
      label: "an unknown fee another credit could have covered",
      attributed: null,
      atLeast: "1.4",
      status: "awaiting_payment",
    },
    {
      label: "a known fee short of the amount",
      attributed: "1.4",
      atLeast: "1.4",
      status: "awaiting_payment",
    },
  ])(
    "settles a TransferChecked with $label on the same transaction",
    async ({ attributed, atLeast, status, amount }) => {
      const usdg = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;
      const request = await createRequest({ token: usdg, expiresAt: null });
      mockExactCandidate();
      rpc.answer(
        "getTransaction",
        asRpcJson(
          await transferWithFeeResponse({
            mint: address(usdg),
            reference: address(request.reference),
            gross: 1_515_152n,
            fee: 15_152n,
            received: 1_500_000n,
            feeUnstated: true,
          })
        )
      );
      movementReads().mockResolvedValue({
        kind: "moved",
        amount: attributed,
        atLeast,
        movement: PAYMENT_MOVEMENT,
      });

      const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

      expect(settled.status).toBe(status);
      if (status === "paid") {
        expect(await listInboundTransfers()).toMatchObject([{ amount }]);
      } else {
        expect(await listInboundTransfers()).toHaveLength(0);
      }
    }
  );

  // An unknown fee that leaves the amount unproven is not a short payment: the scan keeps the
  // candidate unresolved, and a later scan that can read the amount settles it.
  it("retries a payment an unknown fee left unproven, then settles it", async () => {
    const usdg = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;
    const request = await createRequest({ token: usdg, expiresAt: null });
    mockExactCandidate();
    rpc.answer(
      "getTransaction",
      asRpcJson(
        await transferWithFeeResponse({
          mint: address(usdg),
          reference: address(request.reference),
          gross: 1_515_152n,
          fee: 15_152n,
          received: 1_500_000n,
          feeUnstated: true,
        })
      )
    );
    movementReads()
      .mockResolvedValueOnce({
        kind: "moved",
        amount: null,
        atLeast: "1.4",
        movement: PAYMENT_MOVEMENT,
      })
      .mockResolvedValue({
        kind: "moved",
        amount: "1.5",
        atLeast: "1.5",
        movement: PAYMENT_MOVEMENT,
      });

    const first = await onSandbox(() => checkAwaitingPaymentRequest(env, request));
    expect(first.status).toBe("awaiting_payment");
    const stored = await readStored(request.id);
    // The scan's safe cursor stays behind the candidate: skipping it would move it here.
    expect(stored.signature_scan_cursor).toBeNull();

    const second = await onSandbox(async () =>
      checkAwaitingPaymentRequest(env, await readStored(request.id))
    );
    expect(second.status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([{ amount: "1.5" }]);
  });

  it("skips a request whose mint is no longer admitted, reporting the block", async () => {
    vi.spyOn(paymentAmounts, "loadPaymentMint").mockRejectedValue(
      badRequest("Token mint account does not exist")
    );
    const request = await createRequest({ token: syntheticAddress(501), expiresAt: null });
    mockSettlementSucceeds(null);

    const check = await onSandbox(() => paymentRequests.checkAwaitingPaymentRequest(env, request));

    expect(check).toEqual({
      row: request,
      outcome: { kind: "blocked", reason: "mint_not_admitted" },
    });
    expect(signaturesSpy).not.toHaveBeenCalled();
    expect(await listInboundTransfers()).toHaveLength(0);
  });
});

async function storeExpired(requestId: string) {
  await getDb(env)
    .prepare("UPDATE payment_requests SET status = 'expired' WHERE id = ?")
    .bind(requestId)
    .run();
}

function readStored(requestId: string) {
  return readTenantPaymentRequest(env, tenant, requestId);
}

describe("payment lateness", () => {
  installSettlementHooks();

  it.each([
    [-60n, false],
    [60n, true],
  ])(
    "settles a canceled request a payment landed %ss after the cancel, paid late: %s",
    async (secondsAfterCancel, paidLate) => {
      const canceled = await cancelSeededPaymentRequest(
        env,
        await createRequest({ token: SOL_MINT, expiresAt: null }),
        { apiKeyId: null, userId: TEST_USER.id }
      );
      await setPaymentRequestColumns(env, canceled.id, { canceled_at: PAST });

      mockSettlementSucceeds(PAST_SECONDS + secondsAfterCancel);
      const settled = await onSandbox(() => checkClosedPaymentRequestForLatePayment(env, canceled));

      expect(settled).toMatchObject({
        status: "paid",
        paid_late: paidLate,
        canceled_by_api_key_id: null,
        canceled_by_user_id: TEST_USER.id,
        canceled_at: PAST,
      });
    }
  );
});

describe("lost race to expiry", () => {
  installSettlementHooks();

  it("settles a request another lane stored expired, on time per block time", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });
    await storeExpired(request.id);
    mockSettlementSucceeds(PAST_SECONDS - 10n);

    const settled = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    const transfers = await listInboundTransfers();
    expect(transfers).toHaveLength(1);
    expect(settled).toMatchObject({
      status: "paid",
      paid_late: false,
      fulfilled_by_transfer_id: transfers[0].id,
    });
    expect(await readStored(request.id)).toMatchObject({ status: "paid", paid_late: false });
  });

  it("settles a request another lane stored expired, late per block time", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });
    await storeExpired(request.id);
    mockSettlementSucceeds(PAST_SECONDS + 10n);

    const settled = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(settled).toMatchObject({ status: "paid", paid_late: true });
    expect(await readStored(request.id)).toMatchObject({ status: "paid", paid_late: true });
  });

  it("settles a stale awaiting row from the awaiting lanes after it was stored expired", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await storeExpired(request.id);
    mockSettlementSucceeds(null);

    const settled = await onSandbox(() => checkAwaitingPaymentRequest(env, request));

    const transfers = await listInboundTransfers();
    expect(transfers).toHaveLength(1);
    expect(settled).toMatchObject({
      status: "paid",
      paid_late: false,
      fulfilled_by_transfer_id: transfers[0].id,
    });
  });
});

describe("lost race to cancel", () => {
  installSettlementHooks();

  it("settles a request canceled after the check read it, keeping who canceled it", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await cancelSeededPaymentRequest(env, request, { apiKeyId: null, userId: TEST_USER.id });
    await setPaymentRequestColumns(env, request.id, { canceled_at: PAST });
    mockSettlementSucceeds(PAST_SECONDS + 60n);

    const settled = await reconcileOnSandbox(request);

    const transfers = await listInboundTransfers();
    expect(transfers).toHaveLength(1);
    expect(settled).toMatchObject({
      status: "paid",
      paid_late: true,
      fulfilled_by_transfer_id: required(transfers[0]).id,
      canceled_by_api_key_id: null,
      canceled_by_user_id: TEST_USER.id,
      canceled_at: PAST,
    });
    expect(
      (await listPaymentRequestAudits(request.id, "settle")).map(
        (entry) => entry.metadata.fromStatus
      )
    ).toEqual(["canceled"]);
  });
});

describe("settlement atomicity", () => {
  installSettlementHooks();

  it("records no transfer when the status transition fails", async () => {
    const real = repositoryFactory.createTransactionalPaymentRequestsRepository;
    vi.spyOn(repositoryFactory, "createTransactionalPaymentRequestsRepository").mockImplementation(
      (db, scope) => {
        const repository = real(db, scope);
        vi.spyOn(repository, "markPaymentRequest").mockRejectedValue(
          new Error("transition failed")
        );
        return repository;
      }
    );
    mockSettlementSucceeds(null);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    await expect(reconcileOnSandbox(request)).rejects.toThrow("transition failed");

    expect(await listInboundTransfers()).toHaveLength(0);
    expect(await readStored(request.id)).toMatchObject({ status: "awaiting_payment" });
  });

  it("keeps an old closed request in the late watch until settlement commits", async () => {
    const request = await storeScanPosition(
      await createRequest({ token: SOL_MINT, expiresAt: PAST }),
      { stuckSignature: SIGNATURE, stuckSince: PAST }
    );
    await storeExpired(request.id);
    mockSettlementSucceeds(PAST_SECONDS);
    const real = repositoryFactory.createTransactionalPaymentRequestsRepository;
    let failOnce = true;
    vi.spyOn(repositoryFactory, "createTransactionalPaymentRequestsRepository").mockImplementation(
      (db, scope) => {
        const repository = real(db, scope);
        if (failOnce) {
          failOnce = false;
          vi.spyOn(repository, "markExpiredPaymentRequestPaid").mockRejectedValueOnce(
            new Error("settlement temporarily unavailable")
          );
        }
        return repository;
      }
    );
    const lateWatch = () =>
      createSystemPaymentRequestsRepository(env).listClosedPaymentRequestsForLateCheck({
        environment: "sandbox",
        closedSince: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
        checkedBefore: new Date(Date.now() + 60_000).toISOString(),
        limit: 10,
      });

    await expect(
      onSandbox(async () =>
        checkClosedPaymentRequestForLatePayment(env, await readStored(request.id))
      )
    ).rejects.toThrow("settlement temporarily unavailable");

    expect(await readStored(request.id)).toMatchObject({
      status: "expired",
      signature_scan_stuck_signature: SIGNATURE,
      signature_scan_stuck_since: PAST,
    });
    expect(await listInboundTransfers()).toHaveLength(0);
    expect((await lateWatch()).map((row) => row.id)).toContain(request.id);

    const paid = await onSandbox(async () =>
      checkClosedPaymentRequestForLatePayment(env, await readStored(request.id))
    );

    expect(paid).toMatchObject({
      status: "paid",
      signature_scan_stuck_signature: null,
      signature_scan_stuck_since: null,
    });
    expect(await listInboundTransfers()).toMatchObject([{ signature: SIGNATURE }]);
    expect((await lateWatch()).map((row) => row.id)).not.toContain(request.id);
  });
});

describe("settlement with recorded deposits", () => {
  installSettlementHooks();

  async function recordDeposit(id: string, amount: string, instructionIndex: number) {
    await getDb(env).execute(
      `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
         source_address, destination_address, token, amount, type, direction, status, signature,
         observed_at, instruction_index, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'transfer', 'inbound', 'finalized', ?,
         now(), ?, sdp_iso_now(), sdp_iso_now())`,
      [
        id,
        tenant.organizationId,
        tenant.projectId,
        tenant.custodyWalletId,
        tenant.walletId,
        TEST_CUSTODY_PUBLIC_KEY,
        SOL_MINT,
        amount,
        SIGNATURE,
        instructionIndex,
      ]
    );
  }

  it("settles on its own movement when the transaction recorded another deposit first", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await recordDeposit("xfr_other_movement", "0.25", 0);
    mockSettlementSucceeds(null);

    const settled = await reconcileOnSandbox(request);

    expect(settled.status).toBe("paid");
    expect(settled.fulfilled_by_transfer_id).not.toBe("xfr_other_movement");
    expect((await listInboundTransfers()).map((row) => row.amount).sort()).toEqual(["0.25", "1.5"]);
  });

  // Two senders can pay the same amount in one transaction; only the instruction that carries
  // the reference is the payment.
  it("settles on the verified instruction, not another sender's equal transfer", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await recordDeposit("xfr_other_sender", "1.5", 0);
    mockSettlementSucceeds(null);

    const settled = await reconcileOnSandbox(request);

    expect(settled.status).toBe("paid");
    expect(settled.fulfilled_by_transfer_id).not.toBe("xfr_other_sender");
    const settledRow = (await listInboundTransfers()).find(
      (row) => row.id === settled.fulfilled_by_transfer_id
    );
    expect(settledRow).toMatchObject({ instruction_index: 1, inner_instruction_index: null });
  });

  // The settlement row is the payment's instruction alone, so the deposit sync's cleanup keeps
  // the transaction's other deposit.
  it("leaves the transaction's other deposit to the deposit sync", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await recordDeposit("xfr_other_movement", "0.25", 0);
    mockSettlementSucceeds(null);
    await reconcileOnSandbox(request);

    await createPostgresWalletDepositSyncsRepository(getDb(env)).deleteClaimedDeposits({
      custodyWalletId: tenant.custodyWalletId,
      walletId: tenant.walletId,
      organizationId: tenant.organizationId,
      projectId: tenant.projectId,
      environment: "sandbox",
      address: TEST_CUSTODY_PUBLIC_KEY,
      scan: {},
      status: "unread",
      leaseToken: "lease_cleanup",
      failures: 0,
      syncedAt: null,
    });

    expect((await listInboundTransfers()).map((row) => row.amount).sort()).toEqual(["0.25", "1.5"]);
  });

  // Validation accepts more than the request asks for: an overpayment the sync recorded first
  // is still the payment.
  it("adopts a recorded overpayment at the verified instruction", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await recordDeposit("xfr_recorded_overpayment", "2", 1);
    mockSettlementSucceeds(null);

    const settled = await reconcileOnSandbox(request);

    expect(settled).toMatchObject({
      status: "paid",
      fulfilled_by_transfer_id: "xfr_recorded_overpayment",
    });
  });

  it("records what the verified instruction paid, not the amount requested", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    validateTransferSpy.mockResolvedValue(validatedTransfer(null, 2_000_000_000n));
    mockStatus(FINALIZED);
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));

    const settled = await reconcileOnSandbox(request);

    expect(settled.status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([{ amount: "2" }]);
  });

  // An operation that took the signature after the sync recorded the deposit owns the
  // transaction: the request adopts the deposit no more than it would record one.
  it("does not adopt a recorded deposit once an SDP operation holds its signature", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await recordDeposit("xfr_recorded_before_operation", "1.5", 1);
    await recordInboundTransferFixture("xfr_operation_after_sync", SIGNATURE);
    mockSettlementSucceeds(null);

    await expect(reconcileOnSandbox(request)).rejects.toThrow(
      "An SDP operation owns the payment's transaction"
    );
    expect(await readStored(request.id)).toMatchObject({
      status: "awaiting_payment",
      fulfilled_by_transfer_id: null,
    });
  });

  it("adopts the recorded deposit that is exactly the payment", async () => {
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await recordDeposit("xfr_recorded_payment", "1.50", 1);
    mockSettlementSucceeds(null);

    const settled = await reconcileOnSandbox(request);

    expect(settled).toMatchObject({
      status: "paid",
      fulfilled_by_transfer_id: "xfr_recorded_payment",
    });
    expect(await listInboundTransfers()).toHaveLength(1);
  });
});

describe("payment search", () => {
  installSettlementHooks();

  it("asks the reference for confirmed signatures", async () => {
    mockNoSignatures();
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    await reconcileOnSandbox(request);

    expect(signaturesSpy).toHaveBeenCalledWith(
      expect.anything(),
      request.reference,
      expect.objectContaining({ commitment: "confirmed" })
    );
  });

  it("verifies candidates against the full signature history", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockStatus(FINALIZED);
    validateTransferSpy.mockResolvedValue(validatedTransfer(null));

    await reconcileOnSandbox(await createRequest({ token: SOL_MINT, expiresAt: null }));

    expect(statusesSpy).toHaveBeenCalledWith(expect.anything(), [SIGNATURE], {
      searchTransactionHistory: true,
    });
  });

  it("settles a valid payment that follows a failed transaction on the same reference", async () => {
    mockSignatures(
      signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
      signatureInfo(FAILED_SIGNATURE, { blockTime: null, err: {} })
    );
    mockStatus(FINALIZED);
    validateTransferSpy.mockResolvedValue(validatedTransfer(null));

    const settled = await reconcileOnSandbox(
      await createRequest({ token: SOL_MINT, expiresAt: null })
    );

    expect(settled.status).toBe("paid");
    expect(checkedSignatures()).not.toContain(FAILED_SIGNATURE);
    expect(await listInboundTransfers()).toMatchObject([{ signature: LATER_SIGNATURE }]);
  });

  it("settles on a later signature when the oldest one does not validate", async () => {
    mockSignatures(
      signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
      signatureInfo(SIGNATURE, { blockTime: null, err: null })
    );
    mockStatus(FINALIZED);
    validateTransferSpy.mockImplementation(async (sig) => {
      if (sig === SIGNATURE) throw new ValidateTransferError("wrong amount");
      return validatedTransfer(null);
    });

    const settled = await reconcileOnSandbox(
      await createRequest({ token: SOL_MINT, expiresAt: null })
    );

    expect(settled.status).toBe("paid");
    expect(validateTransferSpy.mock.calls.map((call) => call[0])).toEqual([
      SIGNATURE,
      LATER_SIGNATURE,
    ]);
    expect(await listInboundTransfers()).toMatchObject([{ signature: LATER_SIGNATURE }]);
  });

  it("checks a bounded number of candidate signatures", async () => {
    mockSignatures(
      ...Array.from({ length: 30 }, (_, index) =>
        signatureInfo(signature(getBase58Decoder().decode(new Uint8Array(64).fill(index + 10))), {
          blockTime: null,
          err: null,
        })
      )
    );
    mockStatus(FINALIZED);
    validateTransferSpy.mockRejectedValue(new ValidateTransferError("wrong amount"));

    const result = await checkOnSandbox(await createRequest({ token: SOL_MINT, expiresAt: null }));

    expect(result.status).toBe("awaiting_payment");
    expect(validateTransferSpy).toHaveBeenCalledTimes(25);
  });
});

describe("closeLapsedPaymentRequest while a payment is indexing", () => {
  installSettlementHooks();

  it("leaves the request awaiting when one candidate is indexing and another is invalid", async () => {
    mockSignatures(
      signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
      signatureInfo(SIGNATURE, { blockTime: null, err: null })
    );
    mockUnindexed(SIGNATURE, async () => {
      throw new ValidateTransferError("wrong amount");
    });
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(result.status).toBe("awaiting_payment");
    expect(await readStored(request.id)).toMatchObject({ status: "awaiting_payment" });
  });

  it("settles a later valid candidate even while an earlier one is indexing", async () => {
    mockSignatures(
      signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
      signatureInfo(SIGNATURE, { blockTime: null, err: null })
    );
    mockUnindexed(SIGNATURE, async () => validatedTransfer(null));
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(result.status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([{ signature: LATER_SIGNATURE }]);
  });

  it("stores expired and advances the cursor when the only candidate failed on-chain", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockStatus(FAILED_ON_CHAIN);
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(result.status).toBe("expired");
    expect(await readStored(request.id)).toMatchObject({ signature_scan_cursor: SIGNATURE });
  });

  describe("when a listed signature stays unreadable", () => {
    const HOUR_MS = 60 * 60 * 1000;
    const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
    const unreadableVerdicts = [
      {
        reason: "not_finalized",
        setup: () => mockStatus(CONFIRMED_ONLY),
      },
      {
        reason: "not_confirmed",
        setup: () => mockStatus(null),
      },
      {
        reason: "Transaction not found",
        setup: () => {
          mockStatus(FINALIZED);
          validateTransferSpy.mockRejectedValue(new ValidateTransferError("Transaction not found"));
        },
      },
      {
        reason: "Transaction meta missing",
        setup: () => {
          mockStatus(FINALIZED);
          validateTransferSpy.mockRejectedValue(
            new ValidateTransferError("Transaction meta missing")
          );
        },
      },
      {
        reason: "unsupported_transaction_version",
        setup: () => {
          mockStatus(FINALIZED);
          validateTransferSpy.mockRejectedValue(
            new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION, {
              __serverMessage: "Transaction version unsupported",
            })
          );
        },
      },
    ];

    function expectNoGiveUp(logSpy: MockInstance<typeof moneyPathEvents.logEvent>) {
      expect(logSpy).not.toHaveBeenCalledWith(
        "warn",
        expect.objectContaining({ event: "payment_requests.signature_unreadable" })
      );
    }

    function expectRecentlyStuck(stored: PaymentRequestRow, sig: Signature) {
      expect(stored.signature_scan_stuck_signature).toBe(sig);
      expect(Date.now() - Date.parse(required(stored.signature_scan_stuck_since))).toBeLessThan(
        60_000
      );
    }

    it.for(unreadableVerdicts)(
      "keeps waiting on an hours-old $reason payment after one unreadable check, then settles it",
      async ({ setup }) => {
        const logSpy = vi.spyOn(moneyPathEvents, "logEvent");
        const listedHoursAgo = BigInt(Math.floor((Date.now() - 2 * HOUR_MS) / 1000));
        mockSignatures(signatureInfo(SIGNATURE, { blockTime: listedHoursAgo, err: null }));
        setup();
        const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

        const first = await onSandbox(() => closeLapsedPaymentRequest(env, request));

        expect(first.status).toBe("awaiting_payment");
        const stored = await readStored(request.id);
        expect(stored).toMatchObject({ status: "awaiting_payment", signature_scan_cursor: null });
        expectRecentlyStuck(stored, SIGNATURE);
        expectNoGiveUp(logSpy);

        mockStatus(FINALIZED);
        validateTransferSpy.mockResolvedValue(validatedTransfer(null));
        const second = await onSandbox(() => closeLapsedPaymentRequest(env, stored));

        expect(second.status).toBe("paid");
        expect(await listInboundTransfers()).toMatchObject([{ signature: SIGNATURE }]);
      }
    );

    it.for(unreadableVerdicts)(
      "expires after an hour of $reason while keeping the candidate recoverable",
      async ({ reason, setup }) => {
        const logSpy = vi.spyOn(moneyPathEvents, "logEvent");
        mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
        setup();
        const stuckSince = isoAgo(HOUR_MS + 60_000)
          .slice(0, -1)
          .replace("T", " ");
        const request = await storeScanPosition(
          await createRequest({ token: SOL_MINT, expiresAt: PAST }),
          { stuckSignature: SIGNATURE, stuckSince }
        );

        const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

        expect(result).toMatchObject({ status: "expired", paid_late: false });
        expect(await readStored(request.id)).toMatchObject({
          status: "expired",
          signature_scan_cursor: null,
          signature_scan_stuck_signature: SIGNATURE,
        });
        expect(logSpy).toHaveBeenCalledWith("warn", {
          event: "payment_requests.signature_unreadable",
          payment_request_id: request.id,
          signature: SIGNATURE,
          reason,
        });
        expect(await listInboundTransfers()).toHaveLength(0);
      }
    );

    it("keeps waiting on a signature unreadable for less than an hour without restarting its clock", async () => {
      const logSpy = vi.spyOn(moneyPathEvents, "logEvent");
      mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
      mockStatus(FINALIZED);
      validateTransferSpy.mockRejectedValue(new ValidateTransferError("Transaction not found"));
      const stuckSince = isoAgo(50 * 60_000)
        .slice(0, -1)
        .replace("T", " ");
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: PAST }),
        { stuckSignature: SIGNATURE, stuckSince }
      );

      const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expect(result.status).toBe("awaiting_payment");
      expect(await readStored(request.id)).toMatchObject({
        signature_scan_cursor: null,
        signature_scan_stuck_signature: SIGNATURE,
        signature_scan_stuck_since: stuckSince,
      });
      expectNoGiveUp(logSpy);
    });

    it("restarts the clock when a different signature becomes the first unreadable one", async () => {
      const logSpy = vi.spyOn(moneyPathEvents, "logEvent");
      mockSignatures(
        signatureInfo(SIGNATURE, { blockTime: null, err: null }),
        signatureInfo(FAILED_SIGNATURE, { blockTime: null, err: {} })
      );
      mockStatus(FINALIZED);
      validateTransferSpy.mockRejectedValue(new ValidateTransferError("Transaction not found"));
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: PAST }),
        { stuckSignature: FAILED_SIGNATURE, stuckSince: isoAgo(2 * HOUR_MS) }
      );

      const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expect(result.status).toBe("awaiting_payment");
      const stored = await readStored(request.id);
      expect(stored.signature_scan_cursor).toBe(FAILED_SIGNATURE);
      expectRecentlyStuck(stored, SIGNATURE);
      expectNoGiveUp(logSpy);
    });

    it("tracks only the oldest unreadable signature", async () => {
      mockSignatures(
        signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
        signatureInfo(SIGNATURE, { blockTime: null, err: null })
      );
      mockStatus(FINALIZED);
      validateTransferSpy.mockRejectedValue(new ValidateTransferError("Transaction not found"));
      const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

      await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expectRecentlyStuck(await readStored(request.id), SIGNATURE);
    });

    it("clears the stuck signature once it reads as definitive", async () => {
      mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
      mockStatus(FINALIZED);
      validateTransferSpy.mockRejectedValue(new ValidateTransferError("wrong amount"));
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: PAST }),
        { stuckSignature: SIGNATURE, stuckSince: isoAgo(5 * 60_000) }
      );

      const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expect(result.status).toBe("expired");
      expect(await readStored(request.id)).toMatchObject({
        signature_scan_cursor: SIGNATURE,
        signature_scan_stuck_signature: null,
        signature_scan_stuck_since: null,
      });
    });

    it("expires with multiple unreadable candidates while retaining the scan cursor", async () => {
      mockSignatures(
        signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
        signatureInfo(SIGNATURE, { blockTime: null, err: null })
      );
      mockStatus(FINALIZED);
      validateTransferSpy.mockRejectedValue(new ValidateTransferError("Transaction not found"));
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: PAST }),
        { stuckSignature: SIGNATURE, stuckSince: isoAgo(2 * HOUR_MS) }
      );

      const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expect(result.status).toBe("expired");
      const stored = await readStored(request.id);
      expect(stored.signature_scan_cursor).toBeNull();
      expect(stored.signature_scan_stuck_signature).toBe(SIGNATURE);
    });

    it("settles a valid payment listed after an older unreadable signature", async () => {
      mockSignatures(
        signatureInfo(LATER_SIGNATURE, { blockTime: null, err: null }),
        signatureInfo(SIGNATURE, { blockTime: null, err: null })
      );
      mockUnindexed(SIGNATURE, async () => validatedTransfer(null));
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: null }),
        { stuckSignature: SIGNATURE, stuckSince: isoAgo(2 * HOUR_MS) }
      );

      const result = await reconcileOnSandbox(request);

      expect(result.status).toBe("paid");
      expect(await listInboundTransfers()).toMatchObject([{ signature: LATER_SIGNATURE }]);
      expect(await readStored(request.id)).toMatchObject({
        signature_scan_cursor: null,
        signature_scan_stuck_signature: null,
      });
    });

    it("settles a previously unreadable payment after expiry", async () => {
      mockSignatures(signatureInfo(SIGNATURE, { blockTime: PAST_SECONDS, err: null }));
      mockStatus(FINALIZED);
      validateTransferSpy.mockRejectedValue(new ValidateTransferError("Transaction not found"));
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: PAST }),
        { stuckSignature: SIGNATURE, stuckSince: isoAgo(2 * HOUR_MS) }
      );

      const expired = await onSandbox(() => closeLapsedPaymentRequest(env, request));
      expect(expired.status).toBe("expired");
      expect((await readStored(request.id)).signature_scan_stuck_signature).toBe(SIGNATURE);

      validateTransferSpy.mockResolvedValue(validatedTransfer(unixTimestamp(PAST_SECONDS)));
      const paid = await onSandbox(async () =>
        checkClosedPaymentRequestForLatePayment(env, await readStored(request.id))
      );

      expect(paid).toMatchObject({ status: "paid", paid_late: false });
      expect((await readStored(request.id)).signature_scan_stuck_signature).toBeNull();
      expect(await listInboundTransfers()).toMatchObject([{ signature: SIGNATURE }]);
    });
  });

  it("stores expired and advances the cursor past a transfer that does not match the request", async () => {
    mockSignatures(signatureInfo(SIGNATURE, { blockTime: null, err: null }));
    mockStatus(FINALIZED);
    validateTransferSpy.mockRejectedValue(new ValidateTransferError("amount not transferred"));
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(result.status).toBe("expired");
    expect(await readStored(request.id)).toMatchObject({ signature_scan_cursor: SIGNATURE });
  });
});

function chainSignature(index: number): Signature {
  const bytes = new Uint8Array(64).fill(9);
  bytes[0] = (index >> 8) & 0xff;
  bytes[1] = index & 0xff;
  return signature(getBase58Decoder().decode(bytes));
}

function chainOf(count: number, offset = 0): Signature[] {
  return Array.from({ length: count }, (_, index) => chainSignature(index + offset));
}

function mockChain(
  oldestFirst: readonly Signature[],
  failed: ReadonlySet<Signature> = new Set<Signature>()
) {
  signaturesSpy.mockImplementation(async (_rpc, _reference, requested) => {
    const options = required(requested);
    const limit = required(options.limit);
    const newestFirst = [...oldestFirst].reverse();
    const start = options.before === undefined ? 0 : newestFirst.indexOf(options.before) + 1;
    const page: solanaRpc.SignatureInfo[] = [];
    for (const sig of newestFirst.slice(start)) {
      if (sig === options.until || page.length >= limit) break;
      page.push(signatureInfo(sig, { blockTime: null, err: failed.has(sig) ? {} : null }));
    }
    return page;
  });
}

function mockOnlyValid(paid: Signature) {
  mockStatus(FINALIZED);
  validateTransferSpy.mockImplementation(async (sig) => {
    if (sig !== paid) throw new ValidateTransferError("wrong amount");
    return validatedTransfer(null);
  });
}

function validatedSignatures() {
  return validateTransferSpy.mock.calls.map((call) => call[0]);
}

async function checkUntilSettled(request: PaymentRequestRow, maxChecks: number) {
  let row = request;
  for (let checks = 0; checks < maxChecks && row.status !== "paid"; checks++) {
    await checkOnSandbox(row);
    row = await readStored(request.id);
  }
  return row;
}

async function storeScanPosition(request: PaymentRequestRow, to: Partial<SignatureScanPosition>) {
  await createPaymentRequestsRepository(
    env,
    createTenantScope({ organizationId: tenant.organizationId, projectId: tenant.projectId })
  ).advanceSignatureScan({
    requestId: request.id,
    organizationId: tenant.organizationId,
    projectId: tenant.projectId,
    from: {
      cursor: null,
      before: null,
      progress: null,
      cycleHadRetry: false,
      stuckSignature: null,
      stuckSince: null,
    },
    to: {
      cursor: null,
      before: null,
      progress: null,
      cycleHadRetry: false,
      stuckSignature: null,
      stuckSince: null,
      ...to,
    },
  });
  return readStored(request.id);
}

describe("signature scan cursor", () => {
  installSettlementHooks();

  const REAL = chainSignature(9999);

  it("works through junk older than the payment across checks instead of hiding it", async () => {
    const junk = chainOf(30);
    mockChain([...junk, REAL]);
    mockOnlyValid(REAL);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const first = await checkOnSandbox(request);

    expect(first.status).toBe("awaiting_payment");
    expect(validatedSignatures()).toEqual(junk.slice(0, 25));
    const stored = await readStored(request.id);
    expect(stored.signature_scan_cursor).toBe(junk[24]);

    validateTransferSpy.mockClear();
    const second = await checkOnSandbox(stored);

    expect(second.status).toBe("paid");
    expect(validatedSignatures()).toEqual([...junk.slice(25), REAL]);
    expect(await listInboundTransfers()).toMatchObject([{ signature: REAL }]);
  });

  it("reaches a valid payment after one unreadable candidate and a full verification budget", async () => {
    const unreadable = chainSignature(0);
    const unrelated = chainOf(24, 1);
    mockChain([unreadable, ...unrelated, REAL]);
    mockStatus(FINALIZED);
    validateTransferSpy.mockImplementation(async (sig) => {
      if (sig === unreadable) throw new ValidateTransferError("Transaction not found");
      if (sig === REAL) return validatedTransfer(null);
      throw new ValidateTransferError("wrong amount");
    });
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    await checkOnSandbox(request);
    const stored = await readStored(request.id);
    expect(stored).toMatchObject({
      status: "awaiting_payment",
      signature_scan_cursor: null,
      signature_scan_progress: unrelated.at(-1),
      signature_scan_stuck_signature: unreadable,
    });

    const settled = await checkOnSandbox(stored);
    expect(settled.status).toBe("paid");
    expect(validatedSignatures()).toContain(REAL);
    expect(await listInboundTransfers()).toMatchObject([{ signature: REAL }]);
  });

  it("expires after scanning beyond an old unreadable candidate and can settle it later", async () => {
    const unreadable = chainSignature(0);
    const unrelated = chainOf(25, 1);
    mockChain([unreadable, ...unrelated]);
    mockStatus(FINALIZED);
    validateTransferSpy.mockImplementation(async (sig) => {
      if (sig === unreadable) throw new ValidateTransferError("Transaction not found");
      throw new ValidateTransferError("wrong amount");
    });
    const request = await storeScanPosition(
      await createRequest({ token: SOL_MINT, expiresAt: PAST }),
      {
        stuckSignature: unreadable,
        stuckSince: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      }
    );

    const first = await onSandbox(() => closeLapsedPaymentRequest(env, request));
    expect(first.status).toBe("awaiting_payment");
    expect((await readStored(request.id)).signature_scan_progress).toBe(unrelated[23]);

    const second = await onSandbox(async () =>
      closeLapsedPaymentRequest(env, await readStored(request.id))
    );
    expect(second.status).toBe("expired");
    expect((await readStored(request.id)).signature_scan_stuck_signature).toBe(unreadable);

    validateTransferSpy.mockImplementation(async (sig) => {
      if (sig === unreadable) return validatedTransfer(unixTimestamp(PAST_SECONDS));
      throw new ValidateTransferError("wrong amount");
    });
    const late = await onSandbox(async () =>
      checkClosedPaymentRequestForLatePayment(env, await readStored(request.id))
    );
    expect(late.status).toBe("paid");
    expect(await listInboundTransfers()).toMatchObject([{ signature: unreadable }]);
  });

  it("does not store expired while junk older than the payment is still unevaluated", async () => {
    const junk = chainOf(30);
    mockChain([...junk, REAL]);
    mockOnlyValid(REAL);
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const first = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(first.status).toBe("awaiting_payment");
    expect(await readStored(request.id)).toMatchObject({
      status: "awaiting_payment",
      signature_scan_cursor: junk[24],
    });

    const second = await onSandbox(async () =>
      closeLapsedPaymentRequest(env, await readStored(request.id))
    );

    expect(second.status).toBe("paid");
  });

  it("pages back past junk newer than the payment", async () => {
    const junk = chainOf(1500);
    mockChain([REAL, ...junk]);
    mockOnlyValid(REAL);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });

    const settled = await reconcileOnSandbox(request);

    expect(settled.status).toBe("paid");
    expect(validatedSignatures()).toEqual([REAL]);
    expect(signaturesSpy).toHaveBeenCalledTimes(2);
    expect(required(signaturesSpy.mock.calls[0])[2]).toMatchObject({
      commitment: "confirmed",
      before: undefined,
    });
    expect(required(signaturesSpy.mock.calls[1])[2]).toMatchObject({
      commitment: "confirmed",
      before: junk[500],
    });
  });

  it("scans only signatures newer than the stored cursor", async () => {
    const [older, cursor] = chainOf(2);
    if (older === undefined || cursor === undefined) throw new Error("chain too short");
    mockChain([older, cursor, REAL]);
    mockOnlyValid(REAL);
    const request = await storeScanPosition(
      await createRequest({ token: SOL_MINT, expiresAt: null }),
      { cursor, before: null }
    );

    const settled = await reconcileOnSandbox(request);

    expect(settled.status).toBe("paid");
    expect(signaturesSpy).toHaveBeenCalledWith(
      expect.anything(),
      request.reference,
      expect.objectContaining({ until: cursor })
    );
    expect(checkedSignatures()).toEqual([REAL]);
  });

  it("does not advance the cursor past a signature that is not indexed yet", async () => {
    const [rejected, indexing, later] = chainOf(3);
    if (rejected === undefined || indexing === undefined || later === undefined) {
      throw new Error("chain too short");
    }
    mockChain([rejected, indexing, later]);
    mockUnindexed(indexing, async () => {
      throw new ValidateTransferError("wrong amount");
    });
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(result.status).toBe("awaiting_payment");
    expect(await readStored(request.id)).toMatchObject({
      status: "awaiting_payment",
      signature_scan_cursor: rejected,
    });
  });

  it("advances the cursor over failed transactions without verifying them", async () => {
    const [failed, rejected] = chainOf(2);
    if (failed === undefined || rejected === undefined) throw new Error("chain too short");
    signaturesSpy.mockResolvedValue([
      signatureInfo(rejected, { blockTime: null, err: null }),
      signatureInfo(failed, { blockTime: null, err: {} }),
    ]);
    mockStatus(FINALIZED);
    validateTransferSpy.mockRejectedValue(new ValidateTransferError("wrong amount"));
    const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

    const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

    expect(result.status).toBe("expired");
    expect(checkedSignatures()).toEqual([rejected]);
    expect(await readStored(request.id)).toMatchObject({ signature_scan_cursor: rejected });
  });

  it("does not let a stale check move the cursor back", async () => {
    const junk = chainOf(30);
    mockChain(junk);
    mockOnlyValid(REAL);
    const request = await createRequest({ token: SOL_MINT, expiresAt: null });
    await storeScanPosition(request, { cursor: required(junk[27]), before: null });

    await checkOnSandbox(request);

    expect(await readStored(request.id)).toMatchObject({ signature_scan_cursor: junk[27] });
  });

  describe("when the signature history newer than the cursor exceeds the page cap", () => {
    it("keeps an older unreadable signature recoverable across pagination", async () => {
      const unreadable = chainSignature(0);
      const junk = chainOf(5000, 1);
      mockChain([unreadable, ...junk, REAL], new Set(junk));
      mockStatus(FINALIZED);
      validateTransferSpy.mockImplementation(async (sig) => {
        if (sig === unreadable) throw new ValidateTransferError("Transaction not found");
        if (sig === REAL) return validatedTransfer(null);
        throw new Error(`Unexpected verification of ${sig}`);
      });
      const request = await createRequest({ token: SOL_MINT, expiresAt: null });

      const settled = await checkUntilSettled(request, 6);

      expect(settled.status).toBe("paid");
      expect(validatedSignatures()).toContain(REAL);
      expect(await listInboundTransfers()).toMatchObject([{ signature: REAL }]);
    });

    it("evaluates nothing, reports truncation and resumes further back on the next check", async () => {
      const logSpy = vi.spyOn(moneyPathEvents, "logEvent");
      const junk = chainOf(5001);
      mockChain([REAL, ...junk]);
      mockOnlyValid(REAL);
      const request = await createRequest({ token: SOL_MINT, expiresAt: PAST });

      const first = await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expect(first.status).toBe("awaiting_payment");
      expect(statusesSpy).not.toHaveBeenCalled();
      expect(signaturesSpy).toHaveBeenCalledTimes(5);
      expect(logSpy).toHaveBeenCalledWith(
        "warn",
        expect.objectContaining({
          event: "payment_requests.signature_scan_truncated",
          requestId: request.id,
        })
      );
      const stored = await readStored(request.id);
      expect(stored).toMatchObject({
        status: "awaiting_payment",
        signature_scan_cursor: null,
        signature_scan_before: junk[2],
      });

      const second = await onSandbox(() => closeLapsedPaymentRequest(env, stored));

      expect(second.status).toBe("paid");
      expect(required(signaturesSpy.mock.calls.at(-1))[2]).toMatchObject({ before: junk[2] });
      expect(validatedSignatures()).toEqual([REAL]);
    });

    it("settles a payment that is the oldest of exactly a full capped scan above the cursor", async () => {
      const [cursor, ...junk] = chainOf(5000);
      if (cursor === undefined) throw new Error("chain too short");
      mockChain([cursor, REAL, ...junk]);
      mockOnlyValid(REAL);
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: null }),
        { cursor, before: null }
      );

      const settled = await checkUntilSettled(request, 3);

      expect(settled.status).toBe("paid");
      expect(await listInboundTransfers()).toMatchObject([{ signature: REAL }]);
    });

    it("settles a payment just above the cursor under a full capped scan of junk", async () => {
      const [cursor, ...junk] = chainOf(5001);
      if (cursor === undefined) throw new Error("chain too short");
      mockChain([cursor, REAL, ...junk]);
      mockOnlyValid(REAL);
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: null }),
        { cursor, before: null }
      );

      const settled = await checkUntilSettled(request, 3);

      expect(settled.status).toBe("paid");
      expect(await listInboundTransfers()).toMatchObject([{ signature: REAL }]);
    });

    const progressCases = [4999, 5000, 5001, 9999].flatMap((size) =>
      [0, 1, size - 5000, size - 4999, size - 1]
        .filter((paidAt, index, all) => paidAt >= 0 && all.indexOf(paidAt) === index)
        .map((paidAt) => ({ size, paidAt, label: `index ${paidAt} of ${size}` }))
    );

    it.for(progressCases)(
      "moves the scan forward on every check until the payment at $label settles",
      async ({ size, paidAt }) => {
        const chain = chainOf(size, 10_000);
        const paid = chain[paidAt];
        if (paid === undefined) throw new Error("payment outside chain");
        mockChain(chain, new Set(chain.filter((sig) => sig !== paid)));
        mockOnlyValid(paid);
        const position = (sig: string | null, unset: number) =>
          sig === null ? unset : chain.indexOf(signature(sig));
        let row = await createRequest({ token: SOL_MINT, expiresAt: null });

        for (let checks = 1; row.status !== "paid"; checks++) {
          expect(checks).toBeLessThanOrEqual(8);
          const previous = row;
          await checkOnSandbox(previous);
          row = await readStored(previous.id);
          if (row.status === "paid") break;
          const cursorAdvanced =
            position(row.signature_scan_cursor, -1) > position(previous.signature_scan_cursor, -1);
          const resumedFurtherBack =
            position(row.signature_scan_before, size) <
            position(previous.signature_scan_before, size);
          expect(cursorAdvanced || resumedFurtherBack).toBe(true);
          expect(position(row.signature_scan_cursor, -1)).toBeGreaterThanOrEqual(
            position(previous.signature_scan_cursor, -1)
          );
        }

        expect(await listInboundTransfers()).toMatchObject([{ signature: paid }]);
      }
    );

    it("keeps the request open after a resumed range holds no payment", async () => {
      const junk = chainOf(5002);
      mockChain(junk);
      mockOnlyValid(REAL);
      const request = await storeScanPosition(
        await createRequest({ token: SOL_MINT, expiresAt: PAST }),
        { cursor: null, before: required(junk[2]) }
      );

      const result = await onSandbox(() => closeLapsedPaymentRequest(env, request));

      expect(result.status).toBe("awaiting_payment");
      expect(validatedSignatures()).toEqual(junk.slice(0, 2));
      expect(await readStored(request.id)).toMatchObject({
        status: "awaiting_payment",
        signature_scan_cursor: junk[1],
        signature_scan_before: null,
      });
    });
  });
});
