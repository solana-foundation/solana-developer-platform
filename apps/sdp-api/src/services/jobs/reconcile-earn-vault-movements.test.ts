import * as kaminoReceipts from "@sdp/kamino/deposit-receipt";
import * as rpcFactory from "@sdp/rpc/factory";
import { createClusterRpc } from "@sdp/rpc/factory";
import { observeRpcRead, readFloor, readStamp } from "@sdp/rpc/read-context";
import { currentClusterScope, runInClusterScope } from "@sdp/rpc/scope";
import * as solanaRpc from "@sdp/rpc/solana";
import { type FetchedTransaction, VERDICT_HISTORY_HORIZON_BLOCKS } from "@sdp/rpc/solana";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { blockhash, SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR } from "@solana/kit";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import * as networkFees from "@/db/repositories/earn-network-fees.repository";
import { readEarnRecoveryHealth } from "@/db/repositories/earn-recovery-health.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { getLogger } from "@/runtime/logger";
import * as custodyReceipts from "@/services/custody/signing/async-transaction-receipt";
import {
  type ClusterRpcRequest,
  clusterOfRpcClient,
  ENVIRONMENT_CLUSTER_CASES,
  epochInfoResult,
  installClusterRpcResponder,
  type StubSignatureStatus,
} from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { deferred } from "@/test/helpers/deferred";
import { seedEarnAttempt } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";

const getSignatureStatuses = vi.fn();
const getTransaction = vi.fn();
vi.spyOn(solanaRpc, "getSignatureStatuses").mockImplementation(getSignatureStatuses);
vi.spyOn(solanaRpc, "getTransaction").mockImplementation(getTransaction);
const getTransactionWithReceipt = vi.spyOn(solanaRpc, "getTransactionWithReceipt");
const readKaminoDepositReceipt = vi.spyOn(kaminoReceipts, "readKaminoDepositReceipt");
const parseKaminoDepositReceipt = vi.spyOn(kaminoReceipts, "parseKaminoDepositReceipt");
const readVaultPositions = vi.hoisted(() => vi.fn());
const broadcastVaultTransaction = vi.hoisted(() => vi.fn());
const reconcileEarnVaultQueuedWithdrawals = vi.hoisted(() => vi.fn());
const logEvent = vi.hoisted(() => vi.fn());
const actualGetSignatureStatusesFromEveryEndpoint =
  rpcFactory.getSignatureStatusesFromEveryEndpoint;
const getSignatureStatusesFromEveryEndpoint = vi.spyOn(
  rpcFactory,
  "getSignatureStatusesFromEveryEndpoint"
);

vi.mock("@/services/earn/execution-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/earn/execution-registry")>()),
  resolveVaultDirectClient: () => ({ readVaultPositions }),
}));
vi.mock("@/services/earn/vault-execution.service", () => ({ broadcastVaultTransaction }));
vi.mock("@/services/earn/vault-queued-withdrawal-reconciliation.service", () => ({
  reconcileEarnVaultQueuedWithdrawals,
}));
vi.mock("@/runtime/money-path-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/money-path-events")>()),
  logEvent,
}));

const { reconcileEarnVaultMovements } = await import("./reconcile-earn-vault-movements");
const {
  reconcileEarnVaultMovementBatch,
  reconcileEarnVaultMovementReadThrough,
  observeEarnVaultMovementStatus,
  repairUnvaluedWithdrawalPayouts,
  repairUnvaluedDeposits,
  recordVerifiedVaultMovement,
} = await import("@/services/earn/vault-movement-reconciliation.service");

/** One sweep, as the Worker runs it: inside the environment's cluster scope. */
function sweep(environment: SdpEnvironment): Promise<void> {
  return runInEnvironmentClusterScope(environment, () => reconcileEarnVaultMovements(env));
}

/** Sweep work outside the job itself, in the scope the Worker opens for Sandbox. */
function inSandbox<T>(work: () => Promise<T>): Promise<T> {
  return runInClusterScope({ projectId: null, environment: "sandbox" }, work);
}

/** A detail read's read-through, in the scope the project middleware opens for the row's project. */
function readThrough(movement: Parameters<typeof reconcileEarnVaultMovementReadThrough>[1]) {
  return runInClusterScope(
    { projectId: movement.project_id, environment: movement.environment },
    () => reconcileEarnVaultMovementReadThrough(env, movement)
  );
}

/** Each cluster's managed pool, which the sweep and the read-through reach through the factory. */
const clusterRpc = installClusterRpcResponder();

/** The slot each cluster reads its finalized height at: the floor an expiry re-read must reach. */
const FINALIZED_SLOT = 5_000;

/**
 * Answer every finalized height read with `blockHeight`, read at {@link FINALIZED_SLOT}.
 *
 * @param blockHeight - The finalized block height each cluster reports.
 */
function finalizedHeightIs(blockHeight: number): void {
  clusterRpc.answer("getEpochInfo", epochInfoResult({ absoluteSlot: FINALIZED_SLOT, blockHeight }));
}

/**
 * Answer every expiry re-read from a node at {@link FINALIZED_SLOT}, with `status` for each
 * requested signature.
 *
 * @param status - The status the node holds for each signature, or null when it has none.
 */
function historyAtFinalizedSlotIs(status: StubSignatureStatus | null): void {
  clusterRpc.respondSignatureStatusesAt(FINALIZED_SLOT, () => status);
}

/** Fail every finalized height read, as an RPC outage does. */
function finalizedHeightUnavailable(): void {
  clusterRpc.respond("getEpochInfo", () => ({
    error: { code: SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR, message: "Internal error" },
  }));
}

/** The height reads that reached a cluster's pool in this test. */
function heightReads(): ClusterRpcRequest[] {
  return clusterRpc.requests.filter(({ method }) => method === "getEpochInfo");
}

const ORG = "org_vault_reconcile";
const PROJECT = "prj_vault_reconcile";
const USER = "usr_vault_reconcile";
const WALLET = "cwlt_vault_reconcile";

beforeEach(async () => {
  await seedTestDatabase(env);
  vi.clearAllMocks();
  readKaminoDepositReceipt.mockResolvedValue({ amount: "1", sharesOut: "1" });
  parseKaminoDepositReceipt.mockReturnValue({ amount: "1", sharesOut: "1" });
  getTransactionWithReceipt.mockImplementation(async (rpc, signature, commitment) => {
    const parsed: FetchedTransaction | null = await getTransaction(rpc, signature, commitment);
    if (!parsed) return null;
    return {
      parsed,
      response: {
        slot: parsed.slot,
        blockTime: null,
        meta: null,
        version: "legacy",
        transaction: {
          signatures: [signature],
          message: {
            accountKeys: [],
            addressTableLookups: [],
            instructions: [],
            recentBlockhash: blockhash("11111111111111111111111111111111"),
          },
        },
      },
    };
  });
  const db = getDb(env);
  await db.batch([
    db
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(ORG, "Vault Reconcile", "vault-reconcile", "enterprise", "active"),
    db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(USER, "vault-reconcile@example.com"),
  ]);
  await seedDefaultProjects(db, {
    organizationId: ORG,
    createdBy: USER,
    members: [],
    ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
  });
  await seedManagedCustodyWallet(db, {
    organizationId: ORG,
    projectId: PROJECT,
    provider: "privy",
    id: WALLET,
    publicKey: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  });
  broadcastVaultTransaction.mockResolvedValue(undefined);
  // The chain fixture normally agrees with its reported status. Individual
  // tests override the receipt independently for incomplete or conflicting data.
  getTransaction.mockImplementation(async (_rpc, signature: string) => {
    const statuses = getSignatureStatuses.mock.settledResults.at(-1);
    const status = statuses?.type === "fulfilled" ? statuses.value?.[0] : null;
    return status?.confirmationStatus === "finalized"
      ? {
          ...landedPayout({ signature }, OWNER_ADDRESS, "0"),
          err: status.err,
          tokenBalancesKnown: false,
        }
      : null;
  });
  readVaultPositions.mockResolvedValue([]);
  reconcileEarnVaultQueuedWithdrawals.mockResolvedValue(undefined);
  // The every-endpoint absence proof reads the one test endpoint unless a test corroborates it.
  getSignatureStatusesFromEveryEndpoint.mockImplementation(
    actualGetSignatureStatusesFromEveryEndpoint
  );
});

function holdReceiptReads(seeded: Awaited<ReturnType<typeof seedMovement>>[]) {
  const signatures = new Set(seeded.map(({ movement }) => movement.signature));
  const gate = deferred<void>();
  const read = required(getTransactionWithReceipt.getMockImplementation());
  let pending = 0;
  getTransactionWithReceipt.mockImplementation(async (...args) => {
    if (signatures.has(args[1])) {
      pending += 1;
      await gate.promise;
      pending -= 1;
    }
    return read(...args);
  });
  return { pending: () => pending, resume: () => gate.resolve() };
}

/** Every endpoint of the pool answers at the floor, and none holds the signature. */
function everyEndpointMisses(answeringEndpointCount = 2): void {
  getSignatureStatusesFromEveryEndpoint.mockImplementation(async (signatures) =>
    signatures.map(() => ({ kind: "absent", answeringEndpointCount }))
  );
}

async function seedMovement(
  lastValidBlockHeight = "100",
  provider = "kamino",
  ledger = createPostgresEarnMovementsRepository(getDb(env))
) {
  return ledger.createSignedVaultDepositIntent({
    organizationId: ORG,
    projectId: PROJECT,
    environment: "sandbox",
    provider,
    vaultAddress: `vault_${crypto.randomUUID()}`,
    custodyWalletId: WALLET,
    shareMint: "So11111111111111111111111111111111111111112",
    tokenMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    label: "USDC Vault",
    requestedAmount: "1",
    sourceAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
    signature: `sig_${crypto.randomUUID()}`,
    signedTransaction: Buffer.from([1, 2, 3]).toString("base64"),
    lastValidBlockHeight,
    requestId: crypto.randomUUID(),
    idempotencyFingerprint: crypto.randomUUID(),
  });
}

async function seedWithdrawal(lastValidBlockHeight = "100", provider = "kamino") {
  const repository = createPostgresEarnMovementsRepository(getDb(env));
  const deposit = await seedMovement("100", provider);
  await repository.advanceVaultMovement({
    movementId: deposit.movement.id,
    organizationId: ORG,
    toStatus: "failed",
    failureReason: "test setup",
  });

  return repository.createSignedVaultWithdrawalIntent({
    organizationId: ORG,
    projectId: PROJECT,
    environment: "sandbox",
    provider,
    positionId: deposit.position.id,
    vaultAddress: deposit.position.vault_address as string,
    custodyWalletId: WALLET,
    shareMint: deposit.position.share_mint as string,
    requestedShares: "1",
    walletAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
    signature: `sig_${crypto.randomUUID()}`,
    signedTransaction: Buffer.from([4, 5, 6]).toString("base64"),
    lastValidBlockHeight,
    requestId: crypto.randomUUID(),
    idempotencyFingerprint: crypto.randomUUID(),
  });
}

/** The ledger row, which is where settlement now lives. */
async function ledgerRow(movementId: string) {
  return createPostgresEarnMovementsRepository(getDb(env)).getMovementById({
    movementId,
    organizationId: ORG,
  });
}

/**
 * A wallet (caller-signed) deposit movement: the other signer shape
 * that rides this service, via the detail read's read-through. Same ledger
 * table, `owner_address` instead of a custody wallet, and a consumed build row.
 */
async function seedWalletMovement(
  environment: SdpEnvironment,
  amountRequested = "1",
  provider: EarnProviderId = "kamino"
) {
  const projectId = environment === "sandbox" ? PROJECT : `${PROJECT}_production`;
  const repository = createPostgresEarnMovementsRepository(getDb(env));
  const transactionId = `earn_ewt_${crypto.randomUUID()}`;
  await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
    id: transactionId,
    organizationId: ORG,
    projectId,
    environment,
    provider,
    direction: "deposit",
    ownerAddress: "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF",
    vaultAddress: `vault_${crypto.randomUUID()}`,
    tokenMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    shareMint: "So11111111111111111111111111111111111111112",
    label: "USDC Vault",
    denomination: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    amountRequested,
    createsShareAccount: false,
    unsignedTransaction: Buffer.from([7, 8, 9]).toString("base64"),
    lastValidBlockHeight: "100",
  });
  const built = await createPostgresEarnWalletTransactionsRepository(getDb(env)).getById({
    organizationId: ORG,
    transactionId,
  });
  if (!built) throw new Error("wallet build row did not persist");
  return repository.createSignedWalletDepositIntent({
    organizationId: ORG,
    projectId,
    environment,
    provider,
    vaultAddress: built.vault_address,
    ownerAddress: built.owner_address,
    shareMint: built.share_mint,
    tokenMint: built.token_mint,
    label: built.label,
    requestedAmount: built.amount_requested,
    signature: `sig_${crypto.randomUUID()}`,
    signedTransaction: Buffer.from([7, 8, 9]).toString("base64"),
    lastValidBlockHeight: "100",
    requestId: crypto.randomUUID(),
    idempotencyFingerprint: crypto.randomUUID(),
    walletTransactionId: built.id,
  });
}

const OWNER_ADDRESS = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SHARE = "So11111111111111111111111111111111111111112";

/**
 * A finalized wallet deposit followed by a SUBMITTED exit of some of
 * its shares: the row whose settlement carries the two 0103 observations.
 */
async function seedWalletWithdrawal(shares = "1", depositAmount = "1") {
  const repository = createPostgresEarnMovementsRepository(getDb(env));
  const deposit = await seedWalletMovement("sandbox", depositAmount);
  // The vault cap only offsets deposits settled strictly before the exit.
  const settledAt = new Date(Date.now() - 1_000).toISOString();
  await repository.advanceVaultMovement({
    movementId: deposit.movement.id,
    organizationId: ORG,
    toStatus: "finalized",
    confirmedAt: settledAt,
    settledAt,
  });
  const transactionId = `earn_ewt_${crypto.randomUUID()}`;
  await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
    id: transactionId,
    organizationId: ORG,
    projectId: PROJECT,
    environment: "sandbox",
    provider: "kamino",
    direction: "withdrawal",
    ownerAddress: OWNER_ADDRESS,
    vaultAddress: deposit.position.vault_address as string,
    tokenMint: USDC,
    shareMint: SHARE,
    label: "USDC Vault",
    denomination: SHARE,
    amountRequested: shares,
    createsShareAccount: false,
    unsignedTransaction: Buffer.from([10, 11, 12]).toString("base64"),
    lastValidBlockHeight: "100",
  });
  const withdrawal = await repository.createSignedWalletWithdrawalIntent({
    organizationId: ORG,
    projectId: PROJECT,
    environment: "sandbox",
    provider: "kamino",
    positionId: deposit.position.id,
    vaultAddress: deposit.position.vault_address as string,
    ownerAddress: OWNER_ADDRESS,
    shareMint: SHARE,
    requestedShares: shares,
    signature: `sig_${crypto.randomUUID()}`,
    signedTransaction: Buffer.from([10, 11, 12]).toString("base64"),
    lastValidBlockHeight: "100",
    requestId: crypto.randomUUID(),
    idempotencyFingerprint: crypto.randomUUID(),
    walletTransactionId: transactionId,
  });
  await repository.advanceVaultMovement({
    movementId: withdrawal.movement.id,
    organizationId: ORG,
    toStatus: "submitted",
  });
  const submitted = await ledgerRow(withdrawal.movement.id);
  if (!submitted) throw new Error("withdrawal did not persist");
  return { movement: submitted, position: withdrawal.position };
}

/** The receiver's USDC balance moving up by `payoutBaseUnits` in a landed transaction. */
function landedPayout(
  movement: { signature: string | null },
  receiver: string,
  payoutBaseUnits: string
): FetchedTransaction {
  const mint = USDC;
  return {
    signature: required(movement.signature),
    slot: 1n,
    accountKeys: [receiver, "USDC account", "share account"],
    executionResultKnown: true,
    tokenBalancesKnown: true,
    preBalances: [1n, 1n, 1n],
    postBalances: [1n, 1n, 1n],
    err: null,
    instructions: [],
    preTokenBalances: [
      { accountIndex: 1, mint, owner: receiver, amount: "500000", decimals: 6 },
      { accountIndex: 2, mint: SHARE, owner: receiver, amount: "1000000", decimals: 6 },
    ],
    postTokenBalances: [
      {
        accountIndex: 1,
        mint,
        owner: receiver,
        amount: String(500000n + BigInt(payoutBaseUnits)),
        decimals: 6,
      },
      { accountIndex: 2, mint: SHARE, owner: receiver, amount: "0", decimals: 6 },
    ],
  };
}

function landedDeposit(movement: { signature: string | null; source_address: string | null }) {
  const receipt = landedPayout(movement, required(movement.source_address), "0");
  // The fixture uses wrapped SOL for shares, which has nine decimals.
  required(receipt.preTokenBalances[1]).decimals = 9;
  required(receipt.postTokenBalances[1]).decimals = 9;
  required(receipt.postTokenBalances[1]).amount = "901000000";
  return receipt;
}

function liveSnapshot(position: { vault_address: string | null }, owner: string, shares: string) {
  return [
    {
      providerReference: position.vault_address,
      owner,
      cluster: "devnet",
      shares,
      withdrawableShares: shares,
      tokenValue: shares,
      tokenMint: USDC,
      shareMint: SHARE,
    },
  ];
}

function mockPositionRead(snapshot: ReturnType<typeof liveSnapshot>, slot = 1) {
  readVaultPositions.mockImplementation(async () => {
    observeRpcRead({ method: "getAccountInfo" }, { result: { context: { slot } } });
    return snapshot;
  });
}

async function positionRow(positionId: string) {
  return getDb(env)
    .prepare("SELECT closed_at, updated_at FROM earn_positions WHERE id = ?")
    .bind(positionId)
    .first<{ closed_at: string | null; updated_at: string }>();
}

describe("fixed-input deposit receipts", () => {
  it.each(["async custody", "historical", "missed receipt"])(
    "repairs %s shares exactly once",
    async (source) => {
      const ledger = createPostgresEarnMovementsRepository(getDb(env));
      const { movement } = await seedMovement("100", "veda", ledger);
      if (source === "async custody") {
        // Custody has verified execution, but its context carries no token balances.
        await inSandbox(() => recordVerifiedVaultMovement(env, ledger, movement));
        expect(getTransaction).not.toHaveBeenCalled();
      } else if (source === "historical") {
        const settledAt = "2026-01-01T00:00:00.000Z";
        await ledger.advanceVaultMovement({
          movementId: movement.id,
          organizationId: ORG,
          toStatus: "finalized",
          confirmedAt: settledAt,
          settledAt,
        });
      } else {
        getSignatureStatuses.mockResolvedValue([
          { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
        ]);
        // Settlement needs a receipt; this one omits token balances, so it proves no shares.
        getTransaction.mockResolvedValue({ ...landedDeposit(movement), tokenBalancesKnown: false });
        await readThrough(movement);
      }
      expect(await ledgerRow(movement.id)).toMatchObject({ status: "finalized", shares_out: null });
      getTransaction.mockResolvedValue(landedDeposit(movement));
      const repair = () =>
        inSandbox(() => repairUnvaluedDeposits(env, { now: Date.now() + 16 * 60_000 }));
      expect(await repair()).toMatchObject({ claimed: 1, repaired: 1 });
      expect(await ledgerRow(movement.id)).toMatchObject({
        shares_out: "0.9",
        amount_settled: "1",
        token_amount_settled: "1",
      });
      expect(await repair()).toMatchObject({ claimed: 0 });
      expect(
        await ledger.recordDepositShares({
          movementId: movement.id,
          organizationId: ORG,
          sharesOut: "2",
        })
      ).toBe(false);
    }
  );

  it.each(["wisdomtree", "plume"])(
    "never reads the source transaction for %s delivery",
    async (provider) => {
      const { movement } = await seedMovement("100", provider);
      const settledAt = new Date().toISOString();
      await createPostgresEarnMovementsRepository(getDb(env)).advanceVaultMovement({
        movementId: movement.id,
        organizationId: ORG,
        toStatus: "finalized",
        confirmedAt: settledAt,
        settledAt,
      });
      expect(await inSandbox(() => repairUnvaluedDeposits(env))).toMatchObject({ claimed: 0 });
      expect(getTransaction).not.toHaveBeenCalled();
    }
  );
});

describe("Kamino deposit receipts", () => {
  it("settles the actual debit and minted shares, preserving the requested maximum", async () => {
    const seeded = await seedWalletMovement("sandbox");
    parseKaminoDepositReceipt.mockReturnValue({ amount: "0.4", sharesOut: "0.39" });
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    const movement = await readThrough(seeded.movement);
    expect(movement).toMatchObject({
      status: "finalized",
      amount_requested: "1",
      amount_settled: "0.4",
      token_amount_settled: "0.4",
      shares_out: "0.39",
    });
    expect(parseKaminoDepositReceipt).toHaveBeenCalledWith(
      expect.anything(),
      "devnet",
      expect.objectContaining({
        owner: OWNER_ADDRESS,
        vault: seeded.position.vault_address,
        tokenMint: USDC,
        shareMint: SHARE,
        signature: seeded.movement.signature,
        requestedAmount: "1",
      })
    );
  });

  it("finalizes on missing history, then repairs without duplicating the movement", async () => {
    const seeded = await seedMovement();
    parseKaminoDepositReceipt.mockReturnValue(null);
    readKaminoDepositReceipt.mockResolvedValue(null);
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    expect(await readThrough(seeded.movement)).toMatchObject({
      status: "finalized",
      amount_settled: null,
      token_amount_settled: null,
    });
    expect(await inSandbox(() => repairUnvaluedDeposits(env))).toEqual({
      claimed: 1,
      repaired: 0,
      unobserved: 1,
      errors: 0,
    });
    expect(await inSandbox(() => repairUnvaluedDeposits(env))).toMatchObject({ claimed: 0 });
    readKaminoDepositReceipt.mockResolvedValue({ amount: "0.999999", sharesOut: "0.9" });
    expect(
      await inSandbox(() => repairUnvaluedDeposits(env, { now: Date.now() + 16 * 60_000 }))
    ).toMatchObject({ claimed: 1, repaired: 1 });
    expect(await ledgerRow(seeded.movement.id)).toMatchObject({
      amount_requested: "1",
      amount_settled: "0.999999",
      token_amount_settled: "0.999999",
      shares_out: "0.9",
    });
    expect(
      await inSandbox(() => repairUnvaluedDeposits(env, { now: Date.now() + 32 * 60_000 }))
    ).toMatchObject({ claimed: 0 });
  });
});

describe("network fees", () => {
  const finalized = { slot: 1n, confirmations: null, confirmationStatus: "finalized" };
  const rejected = { InstructionError: [0, "Custom"] };

  /** A wallet deposit submitted from an operation attempt, over the build it consumed. */
  async function seedSubmittedDeposit(provider: EarnProviderId = "kamino") {
    const { movement } = await seedWalletMovement("sandbox", "1", provider);
    const build = await getDb(env).queryOne<{ id: string }>(
      "SELECT id FROM earn_wallet_transactions WHERE movement_id = ?",
      [movement.id]
    );
    await seedEarnAttempt(getDb(env), {
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      id: required(movement.request_id),
      buildRef: { kind: "earn.strategy_transaction", id: required(build).id },
    });
    return movement;
  }

  const receipt = (movement: { signature: string | null }, err: typeof rejected | null = null) => ({
    ...landedPayout(movement, OWNER_ADDRESS, "0"),
    err,
    fee: 5_001n,
    blockTime: 1_700_000_000n,
  });

  const fees = () =>
    getDb(env).queryMany(
      "SELECT attempt_id, fee_payer, lamports, landed_at FROM operation_attempt_network_fees"
    );

  it.each([
    { landing: "settles", provider: "kamino", err: null, status: "finalized" },
    {
      landing: "only opens a provider order",
      provider: "wisdomtree",
      err: null,
      status: "confirmed",
    },
    { landing: "fails on chain", provider: "kamino", err: rejected, status: "failed" },
  ] as const)(
    "records what a transaction paid when it $landing, from the one receipt settlement reads",
    async ({ provider, err, status }) => {
      const movement = await seedSubmittedDeposit(provider);
      getSignatureStatuses.mockResolvedValue([{ ...finalized, err }]);
      getTransaction.mockResolvedValue(receipt(movement, err));

      await sweep("sandbox");
      await sweep("sandbox");

      expect(await ledgerRow(movement.id)).toMatchObject({ status });
      expect(await fees()).toEqual([
        {
          attempt_id: movement.request_id,
          fee_payer: OWNER_ADDRESS,
          lamports: 5_001,
          landed_at: new Date(1_700_000_000_000),
        },
      ]);
      expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
      expect(getTransaction).toHaveBeenCalledTimes(1);
    }
  );

  it("settles without a fee when another account paid, as a custody review can accept", async () => {
    const movement = await seedSubmittedDeposit();
    getSignatureStatuses.mockResolvedValue([{ ...finalized, err: null }]);
    const landed = receipt(movement);
    const accountKeys = [SHARE, ...landed.accountKeys.slice(1)];
    getTransaction.mockResolvedValue({ ...landed, accountKeys });

    await sweep("sandbox");

    expect(await ledgerRow(movement.id)).toMatchObject({ status: "finalized" });
    expect(await fees()).toEqual([]);
  });

  it("records a failure that only history still shows after the blockhash expired", async () => {
    const movement = await seedSubmittedDeposit();
    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightIs(101);
    historyAtFinalizedSlotIs(null);
    getTransaction.mockResolvedValue(receipt(movement, rejected));

    await sweep("sandbox");

    expect(await ledgerRow(movement.id)).toMatchObject({ status: "failed" });
    expect(await fees()).toMatchObject([{ attempt_id: movement.request_id, lamports: 5_001 }]);
    expect(getTransaction).toHaveBeenCalledTimes(1);
  });

  it("waits for a known execution result, since a receipt without metadata reads as zero", async () => {
    const movement = await seedSubmittedDeposit();
    getSignatureStatuses.mockResolvedValue([{ ...finalized, err: null }]);
    getTransaction.mockResolvedValue({
      ...receipt(movement),
      executionResultKnown: false,
      fee: 0n,
    });

    await sweep("sandbox");
    expect(await fees()).toEqual([]);

    getTransaction.mockResolvedValue(receipt(movement));
    await sweep("sandbox");
    expect(await fees()).toMatchObject([{ lamports: 5_001 }]);
  });

  it("dates the fee when the amount repair reads the receipt again", async () => {
    const movement = await seedSubmittedDeposit("veda");
    getSignatureStatuses.mockResolvedValue([{ ...finalized, err: null }]);
    // An incomplete first read: no block time and no token balances.
    getTransaction.mockResolvedValue({
      ...receipt(movement),
      blockTime: null,
      tokenBalancesKnown: false,
    });
    await sweep("sandbox");
    expect(await ledgerRow(movement.id)).toMatchObject({ status: "finalized", shares_out: null });
    expect(await fees()).toMatchObject([{ lamports: 5_001, landed_at: null }]);

    getTransaction.mockResolvedValue(receipt(movement));
    await inSandbox(() => repairUnvaluedDeposits(env, { now: Date.now() + 16 * 60_000 }));
    expect(await fees()).toMatchObject([
      { lamports: 5_001, landed_at: new Date(1_700_000_000_000) },
    ]);
  });

  it("settles and logs when the fee cannot be written", async () => {
    const movement = await seedSubmittedDeposit();
    getSignatureStatuses.mockResolvedValue([{ ...finalized, err: null }]);
    getTransaction.mockResolvedValue(receipt(movement));
    const insert = vi
      .spyOn(networkFees, "insertNetworkFee")
      .mockRejectedValue(new Error("connection terminated"));
    onTestFinished(() => insert.mockRestore());

    await sweep("sandbox");

    expect(await ledgerRow(movement.id)).toMatchObject({ status: "finalized" });
    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_network_fee_write_failed",
        attempt_id: movement.request_id,
        organization_id: ORG,
        lamports: "5001",
      })
    );
  });
});

function settlementBalances(positionId: string) {
  return getDb(env).queryMany(
    "SELECT shares, intermediate_amount, newest_slot::text AS slot FROM earn_position_observations WHERE position_id = ? AND status = 'active'",
    [positionId]
  );
}

describe("settlement observations (0103): withdrawal payout and empty-holding close", () => {
  it("records the observed token payout and closes a holding left empty", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "1004500"));
    readVaultPositions.mockImplementation(async () => {
      for (const slot of [1, 3]) {
        observeRpcRead({ method: "getAccountInfo" }, { result: { context: { slot } } });
      }
      return liveSnapshot(seeded.position, OWNER_ADDRESS, "0");
    });

    const movement = await readThrough(seeded.movement);

    // Shares stay shares; the token column carries what the wallet received,
    // formatted at the mint's decimals.
    expect(movement).toMatchObject({
      status: "finalized",
      amount_settled: "1",
      token_amount_settled: "1.0045",
    });
    expect(getTransaction).toHaveBeenCalledWith(
      expect.anything(),
      seeded.movement.signature,
      "finalized"
    );
    expect(readVaultPositions).toHaveBeenCalledWith(
      { env, environment: "sandbox" },
      { owner: OWNER_ADDRESS, providerReferences: [seeded.position.vault_address] }
    );
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({
      closed_at: expect.any(String),
    });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
    expect(await settlementBalances(seeded.position.id)).toEqual([
      { shares: "0", intermediate_amount: "0", slot: "3" },
    ]);
  });

  it("does not close from a bank behind the finalized payout", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "1004500"));
    mockPositionRead(liveSnapshot(seeded.position, OWNER_ADDRESS, "0"), 0);
    await expect(readThrough(seeded.movement)).resolves.toMatchObject({ status: "finalized" });
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({ closed_at: null });
    expect(await settlementBalances(seeded.position.id)).toEqual([]);
  });

  it("reads the post-exit balance under a floor stamped for this close", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "1004500"));
    const floors: Array<number | undefined> = [];
    readVaultPositions.mockImplementation(async () => {
      floors.push(readFloor());
      return liveSnapshot(seeded.position, OWNER_ADDRESS, "0");
    });
    const before = readStamp();

    await readThrough(seeded.movement);

    expect(floors).toEqual([expect.any(Number)]);
    expect(floors[0]).toBeGreaterThan(before);
    // No versioned evidence: let hydration retry the close.
    expect(await settlementBalances(seeded.position.id)).toEqual([]);
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({ closed_at: null });
  });

  it("leaves the holding open when live shares remain after a partial exit", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "1000000"));
    mockPositionRead(liveSnapshot(seeded.position, OWNER_ADDRESS, "0.5"));

    await readThrough(seeded.movement);

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "finalized",
      token_amount_settled: "1",
    });
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({ closed_at: null });
  });

  it("fails soft: an unobservable payout stays NULL and an unreadable balance leaves the row open", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue({
      ...landedPayout(seeded.movement, OWNER_ADDRESS, "0"),
      tokenBalancesKnown: false,
    });
    readVaultPositions.mockRejectedValue(new Error("provider unavailable"));

    const movement = await readThrough(seeded.movement);

    // Finalization itself is never blocked by either observation.
    expect(movement).toMatchObject({
      status: "finalized",
      amount_settled: "1",
      token_amount_settled: null,
    });
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({ closed_at: null });
  });

  it("never books the wallet's starting balance while finalizing or repairing a payout", async () => {
    const seeded = await seedWalletWithdrawal("6.538246", "7");
    const warn = vi.spyOn(getLogger(), "warn");
    onTestFinished(() => warn.mockRestore());
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    const exposure = () =>
      ledger.sumVaultDepositExposure({
        environment: "sandbox",
        provider: "kamino",
        vaultAddress: required(seeded.position.vault_address),
      });
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    const receipt = landedPayout(seeded.movement, OWNER_ADDRESS, "6999000");
    required(receipt.preTokenBalances[1]).amount = "6538246";
    const before = required(receipt.preTokenBalances[0]);
    before.amount = "192883585";
    required(receipt.postTokenBalances[0]).amount = "199882585";
    getTransaction
      .mockResolvedValueOnce({ ...receipt, tokenBalancesKnown: false, preTokenBalances: [] })
      .mockResolvedValueOnce({ ...receipt, preTokenBalances: [{ ...before, owner: null }] })
      .mockResolvedValueOnce(receipt);

    expect(await readThrough(seeded.movement)).toMatchObject({
      status: "finalized",
      token_amount_settled: null,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ movementId: seeded.movement.id, reason: "token_metadata_missing" }),
      expect.any(String)
    );
    expect(await inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).toMatchObject({
      claimed: 1,
      repaired: 0,
      unobserved: 1,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ movementId: seeded.movement.id, reason: "token_owner_missing" }),
      expect.any(String)
    );
    expect(await ledgerRow(seeded.movement.id)).toMatchObject({ token_amount_settled: null });
    expect(await exposure()).toBe("7");
    expect(
      await inSandbox(() => repairUnvaluedWithdrawalPayouts(env, { now: Date.now() + 16 * 60_000 }))
    ).toMatchObject({ claimed: 1, repaired: 1 });
    expect(await ledgerRow(seeded.movement.id)).toMatchObject({ token_amount_settled: "6.999" });
    expect(await exposure()).toBe("0.001");
  });

  it.each([
    [{ executionResultKnown: false }, "submitted"],
    [{ err: { InstructionError: [0, "InvalidArgument"] } }, "failed"],
    [{ preTokenBalances: [] }, "finalized"],
  ] as const)("leaves an unproven withdrawal unvalued with %j", async (changes, status) => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue({
      ...landedPayout(seeded.movement, OWNER_ADDRESS, "6999000"),
      ...changes,
    });
    expect(await readThrough(seeded.movement)).toMatchObject({
      status,
      token_amount_settled: null,
    });
  });

  describe("payout swap", () => {
    const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;

    /** A withdrawal whose same-transaction swap spent `input` of the deposit token. */
    async function seedPayoutWithdrawal(input: string) {
      const seeded = await seedWalletWithdrawal();
      await createPostgresEarnMovementsRepository(getDb(env)).attachPayoutSwap({
        movementId: seeded.movement.id,
        organizationId: ORG,
        mint: USDT,
        input,
      });
      return {
        ...seeded,
        movement: { ...seeded.movement, payout_swap_mint: USDT, payout_swap_input: input },
      };
    }

    /** The exit paid `exitBaseUnits` of USDC, the swap spent `inputBaseUnits` of it for USDT. */
    function landedSwap(
      movement: { signature: string | null },
      exitBaseUnits: bigint,
      inputBaseUnits: bigint,
      deliveredBaseUnits: string
    ): FetchedTransaction {
      const receipt = landedPayout(movement, OWNER_ADDRESS, String(exitBaseUnits - inputBaseUnits));
      receipt.accountKeys = [...receipt.accountKeys, "USDT account"];
      receipt.preBalances = [...(receipt.preBalances ?? []), 0n];
      receipt.postBalances = [...(receipt.postBalances ?? []), 1n];
      receipt.postTokenBalances = [
        ...receipt.postTokenBalances,
        {
          accountIndex: 3,
          mint: USDT,
          owner: OWNER_ADDRESS,
          amount: deliveredBaseUnits,
          decimals: 6,
        },
      ];
      return receipt;
    }

    it("adds the swap's input back to the exit and records what the swap delivered", async () => {
      const seeded = await seedPayoutWithdrawal("1");
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      // The exit paid 1.0045 USDC; the swap spent 1 of it and delivered 0.9998 USDT.
      getTransaction.mockResolvedValue(
        landedSwap(seeded.movement, 1_004_500n, 1_000_000n, "999800")
      );
      mockPositionRead(liveSnapshot(seeded.position, OWNER_ADDRESS, "0"));

      await readThrough(seeded.movement);

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        token_amount_settled: "1.0045",
        payout_swap_mint: USDT,
        payout_swap_input: "1",
        payout_swap_settled: "0.9998",
      });
    });

    it("values an exit the swap spent whole, leaving no deposit-token change", async () => {
      const seeded = await seedPayoutWithdrawal("1");
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      getTransaction.mockResolvedValue(
        landedSwap(seeded.movement, 1_000_000n, 1_000_000n, "999900")
      );
      mockPositionRead(liveSnapshot(seeded.position, OWNER_ADDRESS, "0"));

      await readThrough(seeded.movement);

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        token_amount_settled: "1",
        payout_swap_settled: "0.9999",
      });
    });

    it("repairs a swap payout on a later sweep with the same add-back", async () => {
      const seeded = await seedPayoutWithdrawal("1");
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      getTransaction.mockResolvedValue({
        ...landedSwap(seeded.movement, 1_004_500n, 1_000_000n, "999800"),
        tokenBalancesKnown: false,
      });
      readVaultPositions.mockRejectedValue(new Error("provider unavailable"));
      await readThrough(seeded.movement);
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        token_amount_settled: null,
        payout_swap_settled: null,
      });

      getTransaction.mockResolvedValue(
        landedSwap(seeded.movement, 1_004_500n, 1_000_000n, "999800")
      );
      await expect(inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).resolves.toMatchObject({
        repaired: 1,
      });
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        token_amount_settled: "1.0045",
        payout_swap_settled: "0.9998",
      });
    });

    it("records neither amount until the swap's delivery is readable, so repair retries both", async () => {
      const seeded = await seedPayoutWithdrawal("1");
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      // The deposit-token change is readable, the USDT delivery is not.
      const partial = landedSwap(seeded.movement, 1_004_500n, 1_000_000n, "999800");
      partial.postTokenBalances = partial.postTokenBalances.filter(({ mint }) => mint !== USDT);
      getTransaction.mockResolvedValue(partial);
      readVaultPositions.mockRejectedValue(new Error("provider unavailable"));
      await readThrough(seeded.movement);
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        token_amount_settled: null,
        payout_swap_settled: null,
      });

      getTransaction.mockResolvedValue(
        landedSwap(seeded.movement, 1_004_500n, 1_000_000n, "999800")
      );
      await expect(inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).resolves.toMatchObject({
        repaired: 1,
      });
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        token_amount_settled: "1.0045",
        payout_swap_settled: "0.9998",
      });
    });
  });

  it("counts a new destination account from zero at the mint's full precision", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    const receipt = landedPayout(seeded.movement, OWNER_ADDRESS, "1000000");
    receipt.preBalances = [1n, 0n, 1n];
    receipt.preTokenBalances.shift();
    required(receipt.postTokenBalances[0]).amount = "6999001";
    getTransaction.mockResolvedValue(receipt);
    expect(await readThrough(seeded.movement)).toMatchObject({
      status: "finalized",
      token_amount_settled: "6.999001",
    });
  });

  it("repairs an unvalued payout on a later sweep once the transaction can be read", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue({
      ...landedPayout(seeded.movement, OWNER_ADDRESS, "0"),
      tokenBalancesKnown: false,
    });
    readVaultPositions.mockRejectedValue(new Error("provider unavailable"));
    await readThrough(seeded.movement);
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "finalized",
      token_amount_settled: null,
    });

    // The history read recovers; the sweep's repair pass values the row (the
    // read-through never stamped an attempt, so the row is due immediately).
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "1000000"));
    await expect(inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).resolves.toEqual({
      claimed: 1,
      repaired: 1,
      unobserved: 0,
      errors: 0,
    });
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      token_amount_settled: "1",
    });
    // Valued rows leave the claim set, so a second pass has nothing to do.
    await expect(inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).resolves.toMatchObject({
      claimed: 0,
    });
  });

  it("spaces repair retries and keeps a still-unreadable payout NULL", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue({
      ...landedPayout(seeded.movement, OWNER_ADDRESS, "0"),
      tokenBalancesKnown: false,
    });
    readVaultPositions.mockRejectedValue(new Error("provider unavailable"));
    await readThrough(seeded.movement);

    await expect(inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).resolves.toEqual({
      claimed: 1,
      repaired: 0,
      unobserved: 1,
      errors: 0,
    });
    // Attempted just now: not claimable again until the spacing elapses.
    await expect(inSandbox(() => repairUnvaluedWithdrawalPayouts(env))).resolves.toMatchObject({
      claimed: 0,
    });
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      token_amount_settled: null,
    });
  });

  it("never guesses: a payout to another owner, another mint, or a non-positive delta is not recorded", async () => {
    const seeded = await seedWalletWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue({
      ...landedPayout(seeded.movement, OWNER_ADDRESS, "7"),
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: USDC,
          owner: "SomeoneElse111111111111111111111111111111111",
          amount: "0",
          decimals: 6,
        },
        { accountIndex: 2, mint: SHARE, owner: OWNER_ADDRESS, amount: "9", decimals: 6 },
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: USDC,
          owner: "SomeoneElse111111111111111111111111111111111",
          amount: "7",
          decimals: 6,
        },
        { accountIndex: 2, mint: SHARE, owner: OWNER_ADDRESS, amount: "0", decimals: 6 },
      ],
    });
    // A snapshot for the wrong vault must not close this holding either.
    readVaultPositions.mockResolvedValue(
      liveSnapshot({ vault_address: "some_other_vault" }, OWNER_ADDRESS, "0")
    );

    await readThrough(seeded.movement);

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "finalized",
      token_amount_settled: null,
    });
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({ closed_at: null });
  });

  it("runs the same observations from the scheduled sweep, including custody exits", async () => {
    // Custody withdrawal rows record the custody wallet's public key as the
    // destination, which is both the payout receiver and the live-read owner.
    const custodyWallet = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, custodyWallet, "2500000"));
    mockPositionRead(liveSnapshot(seeded.position, custodyWallet, "0"));

    await sweep("sandbox");

    expect(await settlementBalances(seeded.position.id)).toEqual([
      { shares: "0", intermediate_amount: "0", slot: "1" },
    ]);

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      direction: "withdrawal",
      status: "finalized",
      amount_settled: "1",
      token_amount_settled: "2.5",
    });
    expect(readVaultPositions).toHaveBeenCalledWith(
      { env, environment: "sandbox" },
      { owner: custodyWallet, providerReferences: [seeded.position.vault_address] }
    );
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({
      closed_at: expect.any(String),
    });
  });

  it.each(["veda", "jupiter_lend", "ondo", "hastra"])(
    "settles the signed input and %s share delivery from one corroborated receipt",
    async (provider) => {
      const seeded = await seedMovement("100", provider);
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);

      getTransaction.mockResolvedValue(landedDeposit(seeded.movement));
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        direction: "deposit",
        status: "finalized",
        amount_settled: "1",
        token_amount_settled: "1",
        shares_out: "0.9",
      });
      expect(getTransaction).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        seeded.movement.signature,
        "finalized"
      );
      expect(parseKaminoDepositReceipt).not.toHaveBeenCalled();
      expect(readKaminoDepositReceipt).not.toHaveBeenCalled();
      expect(readVaultPositions).not.toHaveBeenCalled();
    }
  );
});

describe("verified custody movement handoff", () => {
  it.each([
    { provider: "kamino", status: "finalized" },
    { provider: "wisdomtree", status: "confirmed" },
  ])(
    "keeps $provider out of blockhash recovery without signature history",
    async ({ provider, status }) => {
      const db = getDb(env);
      const movement = await db.transaction(async (tx) => {
        const ledger = createPostgresEarnMovementsRepository(asTransactionalClient(tx));
        const { movement } = await seedMovement("1", provider, ledger);
        return recordVerifiedVaultMovement(env, ledger, movement);
      });
      expect(movement.status).toBe(status);
      expect(movement.confirmed_at).not.toBeNull();
      if (status === "confirmed") {
        expect(movement.chain_finalized_at).not.toBeNull();
        expect(movement.settled_at).toBeNull();
      } else {
        expect(movement.settled_at).not.toBeNull();
        expect(movement.token_amount_settled).toBeNull();
      }
      // Even after the original blockhash cutoff, neither a recovery tick nor
      // an interactive read needs signature history to rediscover finality.
      getSignatureStatuses.mockResolvedValue([null]);
      const ledger = createPostgresEarnMovementsRepository(db);
      for (let tick = 0; tick < 3; tick++) {
        const rows = await ledger.claimUnsettledVaultMovements({
          environment: "sandbox",
          limit: 10,
        });
        expect(rows).toHaveLength(0);
        await expect(
          inSandbox(() => reconcileEarnVaultMovementBatch(env, rows))
        ).resolves.toMatchObject({
          claimed: 0,
          movementErrors: 0,
        });
        await expect(readThrough(movement)).resolves.toMatchObject({
          status,
          settled_at: movement.settled_at,
        });
      }
      expect(getSignatureStatuses).not.toHaveBeenCalled();
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
      expect(await ledgerRow(movement.id)).toMatchObject({ status });
    }
  );
});

describe("provider-order settlement boundary", () => {
  it("polls a provider-order deposit through confirmation, then parks its finalized chain leg", async () => {
    const seeded = await seedMovement("100", "wisdomtree");
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);

    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      chain_finalized_at: null,
      settled_at: null,
    });
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    const confirmedClaim = await ledger.claimUnsettledVaultMovements({
      environment: "sandbox",
      limit: 256,
    });
    expect(confirmedClaim.map((movement) => movement.id)).toContain(seeded.movement.id);
    await expect(
      ledger.getUnsettledVaultMovementStats({ environment: "sandbox" })
    ).resolves.toMatchObject({
      backlog: 1,
      backlogConfirmed: 1,
    });

    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    logEvent.mockClear();
    await sweep("sandbox");

    expect(logEvent).toHaveBeenCalledWith(
      "info",
      expect.objectContaining({
        event: "sdp_api_earn_vault_reconciliation_tick",
        finalized: 1,
      })
    );

    // The payment leg is irreversible, but WisdomTree has not delivered shares.
    // Keep that narrower chain fact separate from the economic lifecycle.
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      amount_settled: "1",
      chain_finalized_at: expect.any(String),
      settled_at: null,
      token_amount_settled: null,
    });

    // Only durable finality takes the row out of the chain queue. It remains
    // economically unsettled and visible to pending-movement consumers.
    const claimable = await ledger.claimUnsettledVaultMovements({
      environment: "sandbox",
      limit: 256,
    });
    expect(claimable.map((movement) => movement.id)).not.toContain(seeded.movement.id);
    await expect(
      ledger.getUnsettledVaultMovementStats({ environment: "sandbox" })
    ).resolves.toMatchObject({
      backlog: 0,
      backlogConfirmed: 0,
    });
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(readVaultPositions).not.toHaveBeenCalled();

    const parked = await ledgerRow(seeded.movement.id);
    const statusReads = getSignatureStatuses.mock.calls.length;
    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      confirmed_at: parked?.confirmed_at,
      chain_finalized_at: parked?.chain_finalized_at,
      settled_at: null,
    });
    expect(getSignatureStatuses).toHaveBeenCalledTimes(statusReads);
  });

  it("does not value or close a provider-order redemption when only its share leg finalized", async () => {
    const seeded = await seedWithdrawal("100", "wisdomtree");
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    // These would make the generic atomic path value and close the position if
    // the provider-order guard were ever bypassed.
    getTransaction.mockResolvedValue(
      landedPayout(seeded.movement, seeded.position.owner_address ?? "", "1000000")
    );
    readVaultPositions.mockResolvedValue(
      liveSnapshot(seeded.position, seeded.position.owner_address ?? "", "0")
    );

    const movement = await readThrough(seeded.movement);

    expect(movement).toMatchObject({
      status: "confirmed",
      // Exact shares left the wallet; cash settlement is still provider truth.
      amount_settled: "1",
      chain_finalized_at: expect.any(String),
      settled_at: null,
      token_amount_settled: null,
    });
    // A pending provider order blocks every downstream interpretation of
    // `finalized`: it cannot be claimed for payout repair or allow a zero-share
    // observation to close the position.
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    await expect(
      ledger.claimUnvaluedWithdrawalPayouts({
        environment: "sandbox",
        limit: 25,
        settledAfter: new Date(0).toISOString(),
        retryBefore: new Date().toISOString(),
      })
    ).resolves.toEqual([]);
    const position = await positionRow(seeded.position.id);
    await expect(
      ledger.closeVaultPositionIfEmpty({
        positionId: seeded.position.id,
        organizationId: ORG,
        observedUpdatedAt: position?.updated_at ?? "",
        oldestSlot: 100,
        zero: {
          readStartedAt: "2026-08-19T12:31:00.000Z",
          observedAt: "2026-08-19T12:31:01.000Z",
          newestSlot: 100,
          intermediateMint: null,
        },
      })
    ).resolves.toBe(false);
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({ closed_at: null });
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(readVaultPositions).not.toHaveBeenCalled();

    // Read-through sees the durable marker and does not spend another RPC call.
    await readThrough(movement);
    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
  });

  it("fails closed when a historical provider is absent from the execution registry", async () => {
    const deposit = await seedMovement("100", "retired_provider");
    const withdrawal = await seedWithdrawal("100", "retired_provider");
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);

    await readThrough(deposit.movement);
    await readThrough(withdrawal.movement);

    await expect(ledgerRow(deposit.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      settled_at: null,
      token_amount_settled: null,
    });
    await expect(ledgerRow(withdrawal.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      settled_at: null,
      token_amount_settled: null,
    });
    await expect(positionRow(withdrawal.position.id)).resolves.toMatchObject({ closed_at: null });
    expect(getTransaction).toHaveBeenCalledTimes(2);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("leaves atomic provider finalization and position closing unchanged", async () => {
    const seeded = await seedWithdrawal();
    const receiver = seeded.movement.destination_address ?? seeded.movement.owner_address ?? "";
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, receiver, "1000000"));
    mockPositionRead(liveSnapshot(seeded.position, receiver, "0"));

    const movement = await readThrough(seeded.movement);

    expect(movement).toMatchObject({
      status: "finalized",
      settled_at: expect.any(String),
      token_amount_settled: "1",
    });
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({
      closed_at: expect.any(String),
    });
  });

  it("keeps an admitted Hastra DEX withdrawal atomic after the rollout flag is off", async () => {
    const seeded = await seedWithdrawal("100", "hastra");
    const receiver = seeded.movement.destination_address ?? seeded.movement.owner_address ?? "";
    env.EARN_HASTRA_DEX_EXIT_ENABLED = undefined;
    env.JUPITER_SWAP_API_KEY = undefined;
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    getTransaction.mockResolvedValue(landedPayout(seeded.movement, receiver, "1000000"));
    mockPositionRead(liveSnapshot(seeded.position, receiver, "0"));

    const movement = await readThrough(seeded.movement);

    expect(movement).toMatchObject({
      status: "finalized",
      settled_at: expect.any(String),
      token_amount_settled: "1",
    });
    await expect(positionRow(seeded.position.id)).resolves.toMatchObject({
      closed_at: expect.any(String),
    });
  });
});

describe("reconcileEarnVaultMovementReadThrough", () => {
  it("records confirmed chain status during an interactive detail read", async () => {
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);

    const movement = await readThrough(seeded.movement);

    expect(movement).toMatchObject({ status: "confirmed", settled_at: null });
    expect(movement.confirmed_at).not.toBeNull();
    expect(getSignatureStatuses).toHaveBeenCalledWith(
      expect.anything(),
      [seeded.movement.signature],
      { retryDelaysMs: [], searchTransactionHistory: true }
    );
    expect(heightReads()).toEqual([]);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("records irreversible finality without waiting for the scheduled sweep", async () => {
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);

    const movement = await readThrough(seeded.movement);

    expect(movement).toMatchObject({ status: "finalized", amount_settled: "1" });
    expect(movement.confirmed_at).not.toBeNull();
    expect(movement.settled_at).not.toBeNull();
  });

  it("leaves an unknown signature for the durable reconciler without rebroadcasting from GET", async () => {
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockResolvedValue([null]);

    const movement = await readThrough(seeded.movement);

    expect(movement.status).toBe("requested");
    expect(heightReads()).toEqual([]);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("fails soft to the durable row when the interactive RPC read is unavailable", async () => {
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockRejectedValue(new Error("rpc unavailable"));

    await expect(readThrough(seeded.movement)).resolves.toMatchObject({
      id: seeded.movement.id,
      status: "requested",
    });
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "requested" });
  });

  it("coalesces concurrent interactive reads for one movement", async () => {
    const seeded = await seedWithdrawal();
    let resolveStatuses: ((statuses: Array<Record<string, unknown>>) => void) | undefined;
    getSignatureStatuses.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStatuses = resolve;
        })
    );

    const first = readThrough(seeded.movement);
    const second = readThrough(seeded.movement);
    await vi.waitFor(() => expect(getSignatureStatuses).toHaveBeenCalledTimes(1));
    resolveStatuses?.([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);

    const movements = await Promise.all([first, second]);
    expect(movements.map((movement) => movement.status)).toEqual(["confirmed", "confirmed"]);
    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
  });

  it("bounds an interactive response while a shared RPC observation remains in flight", async () => {
    const seeded = await seedWithdrawal();
    vi.useFakeTimers();
    try {
      getSignatureStatuses.mockImplementation(() => new Promise(() => {}));
      const response = readThrough(seeded.movement);

      await vi.advanceTimersByTimeAsync(2_000);

      await expect(response).resolves.toMatchObject({
        id: seeded.movement.id,
        status: "requested",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("advances a wallet (caller-signed) movement the same way", async () => {
    // The embedded-yield detail read adopted this read-through; an
    // owner-signed row is the same vault_direct ledger shape with a signature
    // recorded at submit, so nothing here may depend on a custody wallet.
    const seeded = await seedWalletMovement("sandbox");
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);

    const movement = await readThrough(seeded.movement);

    expect(movement).toMatchObject({
      status: "finalized",
      owner_address: seeded.movement.owner_address,
    });
    expect(movement.settled_at).not.toBeNull();
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "finalized" });
  });

  it("short-circuits a terminal movement without touching the RPC", async () => {
    const seeded = await seedWalletMovement("sandbox");
    const repository = createPostgresEarnMovementsRepository(getDb(env));
    await repository.advanceVaultMovement({
      movementId: seeded.movement.id,
      organizationId: ORG,
      toStatus: "failed",
      failureReason: "test setup",
    });
    const terminal = await ledgerRow(seeded.movement.id);
    if (!terminal) throw new Error("terminal movement did not persist");

    const movement = await readThrough(terminal);

    expect(movement.status).toBe("failed");
    expect(getSignatureStatuses).not.toHaveBeenCalled();
  });

  it("answers a movement from another environment's scope with its durable row, unread", async () => {
    const seeded = await seedWalletMovement("sandbox");

    const movement = await runInClusterScope(
      { projectId: `${PROJECT}_production`, environment: "production" },
      () => reconcileEarnVaultMovementReadThrough(env, seeded.movement)
    );

    expect(movement).toEqual(seeded.movement);
    expect(getSignatureStatuses).not.toHaveBeenCalled();
    expect(clusterRpc.calls).toEqual([]);
  });
});

describe("reconcileEarnVaultMovements", () => {
  it("does not lease recovery candidates while the shared RPC is pending", async () => {
    const seeded = await Promise.all(Array.from({ length: 5 }, () => seedMovement()));
    const statuses =
      deferred<
        Array<{ slot: bigint; confirmations: bigint; err: null; confirmationStatus: "confirmed" }>
      >();
    getSignatureStatuses.mockReturnValue(statuses.promise);
    const recovery = inSandbox(() =>
      reconcileEarnVaultMovementBatch(
        env,
        seeded.map(({ movement }) => movement)
      )
    );
    await vi.waitFor(() => expect(getSignatureStatuses).toHaveBeenCalledTimes(1));
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*)::integer AS claimed FROM earn_movements WHERE organization_id = ? AND observation_claim_token IS NOT NULL",
        [ORG]
      )
    ).toEqual({ claimed: 0 });
    const fast = await createPostgresEarnMovementsRepository(getDb(env)).scheduleDueObservations(
      "sandbox",
      64
    );
    expect(new Set(fast.rows.map(({ id }) => id))).toEqual(
      new Set(seeded.map(({ movement }) => movement.id))
    );
    statuses.resolve(
      seeded.map(() => ({
        slot: 1n,
        confirmations: 1n,
        err: null,
        confirmationStatus: "confirmed",
      }))
    );
    expect(await recovery).toMatchObject({ claimed: seeded.length, confirmed: seeded.length });
    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
  });

  it("shares one status request across a full 256-row recovery backlog", async () => {
    const seeded = await Promise.all(Array.from({ length: 256 }, () => seedMovement()));
    getSignatureStatuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map(() => ({
        slot: 1n,
        confirmations: 1n,
        err: null,
        confirmationStatus: "confirmed",
      }))
    );
    const stats = await inSandbox(() =>
      reconcileEarnVaultMovementBatch(
        env,
        seeded.map(({ movement }) => movement)
      )
    );
    expect(stats).toMatchObject({ claimed: 256, confirmed: 256, movementErrors: 0 });
    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
    expect(new Set(getSignatureStatuses.mock.calls[0]?.[1])).toEqual(
      new Set(seeded.map(({ movement }) => movement.signature))
    );
    expect(heightReads()).toHaveLength(0);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("shares height and corroborating absence evidence across recovery chunks only for one sweep", async () => {
    const seeded = await Promise.all(Array.from({ length: 12 }, () => seedMovement()));
    getSignatureStatuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map(() => null)
    );
    finalizedHeightIs(101);
    historyAtFinalizedSlotIs(null);
    everyEndpointMisses();
    for (let pass = 1; pass <= 2; pass += 1) {
      const stats = await inSandbox(() =>
        reconcileEarnVaultMovementBatch(
          env,
          seeded.map(({ movement }) => movement)
        )
      );
      expect(stats).toMatchObject({
        claimed: 12,
        statusReadFailures: 0,
        blockHeightReadFailures: 0,
      });
      expect(getSignatureStatuses).toHaveBeenCalledTimes(pass);
      expect(heightReads()).toHaveLength(pass);
      const proofs = clusterRpc.requests.filter(({ method }) => method === "getSignatureStatuses");
      expect(proofs).toHaveLength(pass);
      expect(proofs.at(-1)?.params).toEqual([
        expect.arrayContaining(seeded.map(({ movement }) => movement.signature)),
        { searchTransactionHistory: true, minContextSlot: FINALIZED_SLOT },
      ]);
      expect(proofs.at(-1)?.params[0]).toHaveLength(12);
      // Only the second miss consults every endpoint: once for the whole batch, at the sweep's own
      // finalized slot.
      expect(getSignatureStatusesFromEveryEndpoint).toHaveBeenCalledTimes(pass === 1 ? 0 : 1);
      if (pass === 2) {
        expect(getSignatureStatusesFromEveryEndpoint).toHaveBeenCalledWith(
          expect.arrayContaining(seeded.map(({ movement }) => movement.signature)),
          { minContextSlot: BigInt(FINALIZED_SLOT), commitment: "finalized" }
        );
        expect(getSignatureStatusesFromEveryEndpoint.mock.calls[0]?.[0]).toHaveLength(12);
      }
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
      const rows = await Promise.all(seeded.map(({ movement }) => ledgerRow(movement.id)));
      expect(rows.map((row) => row?.status)).toEqual(
        Array(12).fill(pass === 1 ? "submitted" : "failed")
      );
    }
  });

  it.each(["confirmed", "unknown_observation", "updated_at"] as const)(
    "does not apply cached absence after the claimed row's %s changes",
    async (changed) => {
      const seeded = await seedMovement();
      const ledger = createPostgresEarnMovementsRepository(getDb(env));
      await ledger.advanceVaultMovement({
        movementId: seeded.movement.id,
        organizationId: ORG,
        toStatus: "submitted",
      });
      const statuses = deferred<null[]>();
      getSignatureStatuses.mockReturnValue(statuses.promise);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      const recovery = inSandbox(() => reconcileEarnVaultMovementBatch(env, [seeded.movement]));
      await vi.waitFor(() => expect(getSignatureStatuses).toHaveBeenCalledTimes(1));
      if (changed === "confirmed") {
        await ledger.advanceVaultMovement({
          movementId: seeded.movement.id,
          organizationId: ORG,
          toStatus: "confirmed",
          confirmedAt: new Date().toISOString(),
        });
      } else if (changed === "unknown_observation") {
        await ledger.recordUnknownSignatureObservation({
          movementId: seeded.movement.id,
          organizationId: ORG,
        });
      } else {
        await getDb(env).execute(
          "UPDATE earn_movements SET updated_at = '2040-01-01T00:00:00.000Z' WHERE id = ?",
          [seeded.movement.id]
        );
      }
      statuses.resolve([null]);
      expect(await recovery).toMatchObject({ claimed: 1, unchanged: 1, failed: 0, resubmitted: 0 });
      expect(getTransaction).not.toHaveBeenCalled();
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
      expect((await ledgerRow(seeded.movement.id))?.status).toBe(
        changed === "confirmed" ? "confirmed" : "submitted"
      );
    }
  );

  it("leaves a large backlog and a new movement available while four provider reads wait", async () => {
    const seeded = await Promise.all(Array.from({ length: 32 }, () => seedMovement()));
    const receipts = holdReceiptReads(seeded);
    getSignatureStatuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map(() => ({
        slot: 1n,
        confirmations: null,
        err: null,
        confirmationStatus: "finalized",
      }))
    );
    const recovery = inSandbox(() =>
      reconcileEarnVaultMovementBatch(
        env,
        seeded.map(({ movement }) => movement)
      )
    );
    try {
      await vi.waitFor(() => expect(receipts.pending()).toBe(4));
      const newcomer = await seedMovement("100", "veda");
      const fast = await createPostgresEarnMovementsRepository(getDb(env)).scheduleDueObservations(
        "sandbox",
        64
      );
      expect(fast.rows).toHaveLength(29);
      const fresh = fast.rows.find(({ id }) => id === newcomer.movement.id);
      if (fresh === undefined) throw new Error("New movement was blocked behind recovery");
      await inSandbox(() =>
        observeEarnVaultMovementStatus(
          env,
          fresh,
          {
            slot: 1n,
            confirmations: null,
            err: null,
            confirmationStatus: "finalized",
          },
          createClusterRpc()
        )
      );
      expect((await ledgerRow(newcomer.movement.id))?.status).toBe("finalized");
      expect(receipts.pending()).toBe(4);
    } finally {
      receipts.resume();
      await recovery;
    }
    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
  });

  it("partitions late recovery claims between workers sharing a candidate snapshot", async () => {
    const seeded = await Promise.all(Array.from({ length: 8 }, () => seedMovement()));
    const statuses =
      deferred<
        Array<{ slot: bigint; confirmations: null; err: null; confirmationStatus: "finalized" }>
      >();
    const receipts = holdReceiptReads(seeded);
    getSignatureStatuses.mockReturnValue(statuses.promise);
    const runs = Array.from({ length: 2 }, () =>
      inSandbox(() =>
        reconcileEarnVaultMovementBatch(
          env,
          seeded.map(({ movement }) => movement)
        )
      )
    );
    try {
      await vi.waitFor(() => expect(getSignatureStatuses).toHaveBeenCalledTimes(2));
      statuses.resolve(
        seeded.map(() => ({
          slot: 1n,
          confirmations: null,
          err: null,
          confirmationStatus: "finalized",
        }))
      );
      // A claim commits before its reducer reaches the deferred receipt read.
      await vi.waitFor(async () => {
        expect(receipts.pending()).toBeGreaterThanOrEqual(4);
        const ownership = await getDb(env).queryMany<{ count: number }>(
          "SELECT COUNT(*)::integer AS count FROM earn_movements WHERE organization_id = ? AND observation_claim_token IS NOT NULL GROUP BY observation_claim_token",
          [ORG]
        );
        // SKIP LOCKED can split the first four rows between the two claimers.
        expect(ownership.every(({ count }) => count > 0 && count <= 4)).toBe(true);
        expect(ownership.reduce((sum, { count }) => sum + count, 0)).toBe(receipts.pending());
      });
    } finally {
      receipts.resume();
    }
    const completed = await Promise.all(runs);
    expect(completed.reduce((sum, stats) => sum + stats.claimed, 0)).toBe(8);
    expect(completed.reduce((sum, stats) => sum + stats.settled, 0)).toBe(8);
    expect(
      (await Promise.all(seeded.map(({ movement }) => ledgerRow(movement.id)))).every(
        (row) => row?.status === "finalized"
      )
    ).toBe(true);
  });

  it.each(["deposit", "withdrawal"] as const)(
    "keeps a %s reconcilable through nonfinal errors in scheduled reconciliation",
    async (direction) => {
      const seeded = direction === "deposit" ? await seedMovement() : await seedWithdrawal();
      for (const confirmationStatus of ["processed", "confirmed"] as const) {
        getSignatureStatuses.mockResolvedValue([
          { slot: 1n, confirmations: 0n, err: "InsufficientFundsForFee", confirmationStatus },
        ]);
        await sweep("sandbox");
        expect((await ledgerRow(seeded.movement.id))?.status).not.toBe("failed");
      }
      getSignatureStatuses.mockResolvedValue([
        { slot: 2n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      await sweep("sandbox");
      expect((await ledgerRow(seeded.movement.id))?.status).toBe("finalized");
    }
  );
  it.each(["processed", "confirmed"] as const)(
    "audit: preserves a movement after an error at %s commitment",
    async (confirmationStatus) => {
      const seeded = await seedMovement();
      getSignatureStatuses.mockResolvedValue([
        {
          slot: 1n,
          confirmations: 0n,
          err: { InstructionError: [0, { Custom: 1 }] },
          confirmationStatus,
        },
      ]);
      const observed = await readThrough(seeded.movement);
      getSignatureStatuses.mockResolvedValue([
        { slot: 2n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      const recovered = await readThrough(observed);
      expect(recovered.status).toBe("finalized");
    }
  );

  it("reconciles withdrawals through the same movement queue", async () => {
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);

    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      direction: "withdrawal",
      status: "finalized",
      amount_settled: "1",
    });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("never expires or resubmits an already finalized custody execution during history gaps", async () => {
    const seeded = await seedMovement();
    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightIs(102);
    historyAtFinalizedSlotIs(null);
    const ownedSignature = seeded.movement.signature;
    if (ownedSignature === null) throw new Error("Seeded movement has no signature");
    const owned = vi
      .spyOn(custodyReceipts, "asyncCustodySignatures")
      .mockResolvedValue(new Set([ownedSignature]));
    try {
      await sweep("sandbox");
      await sweep("sandbox");
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "requested",
        failure_reason: null,
        unknown_signature_observed_at: null,
      });
      expect(getTransaction).not.toHaveBeenCalled();
      expect(heightReads()).toHaveLength(0);
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    } finally {
      owned.mockRestore();
    }
  });

  it("marks an observed successful signature confirmed", async () => {
    const seeded = await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);

    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      // Recorded, but NOT settled: settlement waits for finalization.
      settled_at: null,
    });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  describe.each(["requested", "submitted"] as const)("ambiguous %s broadcast recovery", (state) => {
    async function ambiguousMovement(direction: "deposit" | "withdrawal" = "deposit") {
      const seeded =
        direction === "deposit" ? await seedMovement("100") : await seedWithdrawal("100");
      if (state === "submitted")
        await createPostgresEarnMovementsRepository(getDb(env)).advanceVaultMovement({
          movementId: seeded.movement.id,
          organizationId: ORG,
          toStatus: "submitted",
        });
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      return seeded;
    }

    it("recovers finalized history before expiring an unknown signature", async () => {
      const seeded = await ambiguousMovement();
      getTransaction.mockResolvedValue({
        signature: seeded.movement.signature,
        slot: 1n,
        err: null,
        executionResultKnown: true,
      });
      await sweep("sandbox");
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        failure_reason: null,
        amount_settled: "1",
      });
      expect(getTransaction).toHaveBeenCalledWith(
        expect.anything(),
        seeded.movement.signature,
        "finalized"
      );
      // No params is a finalized read: kit leaves `finalized`, the server default, off the wire.
      expect(heightReads()).toEqual([{ cluster: "devnet", method: "getEpochInfo", params: [] }]);
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    });

    it("retries rejected history and reuses the verified withdrawal receipt", async () => {
      const seeded = await ambiguousMovement("withdrawal");
      const receipt = landedPayout(
        seeded.movement,
        required(seeded.movement.destination_address),
        "6999000"
      );
      getTransaction
        .mockRejectedValueOnce(new Error("Mismatched transaction signature"))
        .mockResolvedValueOnce(receipt);
      await expect(sweep("sandbox")).rejects.toThrow();
      expect(await ledgerRow(seeded.movement.id)).toMatchObject({
        status: state,
        token_amount_settled: null,
      });
      await sweep("sandbox");
      expect(await ledgerRow(seeded.movement.id)).toMatchObject({
        status: "finalized",
        token_amount_settled: "6.999",
      });
      expect(getTransaction).toHaveBeenCalledTimes(2);
    });

    it("records an actual finalized transaction error without claiming settlement", async () => {
      const seeded = await ambiguousMovement();
      getTransaction.mockResolvedValue({
        signature: seeded.movement.signature,
        slot: 1n,
        err: "InsufficientFundsForFee",
        executionResultKnown: true,
      });
      await sweep("sandbox");
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "failed",
        amount_settled: null,
      });
    });

    it.each(["deposit", "withdrawal"] as const)(
      "keeps a %s recoverable until historical execution metadata is available",
      async (direction) => {
        const seeded = await ambiguousMovement(direction);
        getTransaction.mockResolvedValue({
          signature: seeded.movement.signature,
          slot: 1n,
          err: null,
          executionResultKnown: false,
        });

        await expect(sweep("sandbox")).rejects.toThrow();
        await expect(sweep("sandbox")).rejects.toThrow();
        await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
          status: state,
          settled_at: null,
          amount_settled: null,
          failure_reason: null,
          unknown_signature_observed_at: null,
          chain_finalized_at: null,
        });
        expect(broadcastVaultTransaction).not.toHaveBeenCalled();

        getTransaction.mockResolvedValue({
          signature: seeded.movement.signature,
          slot: 1n,
          err: null,
          executionResultKnown: true,
        });
        await sweep("sandbox");
        await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
          status: "finalized",
          failure_reason: null,
        });
      }
    );

    it("leaves the movement recoverable when historical evidence cannot be read", async () => {
      const seeded = await ambiguousMovement();
      getTransaction.mockRejectedValue(new Error("history unavailable"));
      await expect(sweep("sandbox")).rejects.toThrow();
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: state,
        failure_reason: null,
      });
    });

    it("waits for another observation and accepts a late finality response", async () => {
      const seeded = await ambiguousMovement();
      await sweep("sandbox");
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
        unknown_signature_observed_at: expect.any(String),
      });
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, err: null, confirmations: null, confirmationStatus: "finalized" },
      ]);
      await sweep("sandbox");
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        failure_reason: null,
      });
    });
  });

  it("expires an unknown intent only after finalized history and a later observation", async () => {
    const seeded = await seedMovement("100");
    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightIs(101);
    historyAtFinalizedSlotIs(null);
    everyEndpointMisses();

    await sweep("sandbox");
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "submitted",
      failure_reason: null,
    });
    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "failed",
      failure_reason: "Transaction blockhash expired before confirmation",
    });
  });

  describe("expiring a SUBMITTED movement takes two unknown-signature observations (PRO-1904)", () => {
    async function seedSubmitted(lastValidBlockHeight = "100") {
      const seeded = await seedMovement(lastValidBlockHeight);
      await createPostgresEarnMovementsRepository(getDb(env)).advanceVaultMovement({
        movementId: seeded.movement.id,
        organizationId: ORG,
        toStatus: "submitted",
      });
      return seeded;
    }

    it("parks the row on the first observation and expires it on the second", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      everyEndpointMisses();

      await sweep("sandbox");

      // One null answer past the window is evidence, not proof: the row stays
      // submitted, remembers the observation, and is not rebroadcast (the
      // blockhash is gone) nor failed.
      const parked = await ledgerRow(seeded.movement.id);
      expect(parked).toMatchObject({ status: "submitted", failure_reason: null });
      expect(parked?.unknown_signature_observed_at).toEqual(expect.any(String));
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();

      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "failed",
        failure_reason: "Transaction blockhash expired before confirmation",
      });
    });

    it("keeps a row whose only endpoint misses it twice pending", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);

      // The real every-endpoint read: the test pool has one endpoint, so absence is uncorroborated.
      await sweep("sandbox");
      await sweep("sandbox");
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
        unknown_signature_observed_at: expect.any(String),
      });
      expect(getSignatureStatusesFromEveryEndpoint).toHaveBeenCalledTimes(2);
      expect(logEvent).toHaveBeenCalledWith(
        "warn",
        expect.objectContaining({
          event: "sdp_api_earn_operation_unsent_uncorroborated",
          signature: seeded.movement.signature,
          answering_endpoint_count: 1,
        })
      );
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    });

    it("never fails a row on one answering endpoint's absence", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      everyEndpointMisses(1);

      await sweep("sandbox");
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
      });
    });

    it("records the finality another endpoint reports while the primary keeps missing", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      getSignatureStatusesFromEveryEndpoint.mockResolvedValue([
        {
          kind: "found",
          status: { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
        },
      ]);

      await sweep("sandbox");
      getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "0"));
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        failure_reason: null,
      });
      expect(getSignatureStatusesFromEveryEndpoint).toHaveBeenCalledTimes(1);
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    });

    it("keeps reading another endpoint's confirmed answer until it reports finality", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      const foundAt = (confirmationStatus: "confirmed" | "finalized") => [
        {
          kind: "found" as const,
          status: { slot: 1n, confirmations: null, err: null, confirmationStatus },
        },
      ];
      getSignatureStatusesFromEveryEndpoint.mockResolvedValue(foundAt("confirmed"));

      await sweep("sandbox");
      await sweep("sandbox");
      // A confirmed row would leave the absence read, and the primary still misses it.
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
      });

      getSignatureStatusesFromEveryEndpoint.mockResolvedValue(foundAt("finalized"));
      getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "0"));
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        failure_reason: null,
      });
      expect(getSignatureStatusesFromEveryEndpoint).toHaveBeenCalledTimes(2);
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    });

    it("leaves a parked row unresolved when an endpoint cannot answer at the floor", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      getSignatureStatusesFromEveryEndpoint.mockResolvedValue([
        { kind: "unresolved", failures: [{ reason: "node_behind_floor", contextSlot: 4_999n }] },
      ]);

      await sweep("sandbox");
      // An endpoint that could not answer is a failed history read: the tick
      // reports it, and the row stays pending.
      await expect(sweep("sandbox")).rejects.toThrow();

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
      });
      expect(getSignatureStatusesFromEveryEndpoint).toHaveBeenCalledTimes(1);
    });

    it("fails the tick and keeps a parked row when the every-endpoint read fails", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      await sweep("sandbox");

      getSignatureStatusesFromEveryEndpoint.mockRejectedValue(new Error("history unavailable"));
      await expect(sweep("sandbox")).rejects.toThrow();

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
      });
      expect(logEvent).toHaveBeenCalledWith(
        "error",
        expect.objectContaining({
          event: "sdp_api_earn_vault_reconciliation_status_read_failed",
          rows: 1,
          min_context_slot: String(FINALIZED_SLOT),
        })
      );
    });

    it("keeps a parked row pending once its expiry is past the history horizon", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(100 + Number(VERDICT_HISTORY_HORIZON_BLOCKS) + 1);
      historyAtFinalizedSlotIs(null);
      everyEndpointMisses();

      await sweep("sandbox");
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
      });
    });

    it("never fails a submitted movement whose signature was unknown once and then lands", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      await sweep("sandbox");
      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "submitted" });

      // RPC history catches up: the transaction had landed all along.
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        failure_reason: null,
        amount_settled: "1",
      });
    });

    it("re-reads an expired row's status from a node at the finalized height's slot", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);

      await sweep("sandbox");

      expect(clusterRpc.requests.filter(({ method }) => method === "getSignatureStatuses")).toEqual(
        [
          {
            cluster: "devnet",
            method: "getSignatureStatuses",
            params: [
              [seeded.movement.signature],
              { searchTransactionHistory: true, minContextSlot: FINALIZED_SLOT },
            ],
          },
        ]
      );
    });

    it("settles a landed transaction a lagging batch read missed instead of expiring it", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      await sweep("sandbox");

      // The batch read comes from an endpoint behind the finalized height; the re-read, from a
      // node at that height's slot, finds the transaction.
      historyAtFinalizedSlotIs({
        slot: 1,
        confirmations: null,
        err: null,
        confirmationStatus: "finalized",
      });
      getTransaction.mockResolvedValue(landedPayout(seeded.movement, OWNER_ADDRESS, "0"));
      await sweep("sandbox");

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "finalized",
        failure_reason: null,
        amount_settled: "1",
      });
    });

    it("never expires a parked row when no node has reached the height's slot", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      await sweep("sandbox");

      clusterRpc.respondSignatureStatusesAt(FINALIZED_SLOT - 1, () => null);
      await expect(sweep("sandbox")).rejects.toThrow();

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
        status: "submitted",
        failure_reason: null,
      });
      expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    });

    it("leaves a parked row alone when the corroborating height read is unavailable", async () => {
      const seeded = await seedSubmitted("100");
      getSignatureStatuses.mockResolvedValue([null]);
      finalizedHeightIs(101);
      historyAtFinalizedSlotIs(null);
      await sweep("sandbox");

      // Exit safety (ADR 0002): an unavailable read is not a second observation.
      finalizedHeightUnavailable();
      await expect(sweep("sandbox")).rejects.toThrow();

      await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "submitted" });
    });
  });

  it("rebroadcasts the exact recorded bytes while the blockhash is valid", async () => {
    const seeded = await seedMovement("100");
    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightIs(99);
    let broadcastCluster: string | undefined;
    broadcastVaultTransaction.mockImplementationOnce(async () => {
      broadcastCluster = currentClusterScope().cluster;
    });

    await sweep("sandbox");

    expect(broadcastVaultTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ bytes: new Uint8Array([1, 2, 3]) })
    );
    expect(broadcastCluster).toBe("devnet");
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "submitted" });
  });

  it("keeps a confirmed movement in the queue until the chain finalizes it", async () => {
    const seeded = await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);
    await sweep("sandbox");

    // Commitment is not settlement (PRO-1716): the row is confirmed, carries no
    // settled_at, and is STILL unsettled work as far as the sweep is concerned.
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "confirmed",
      settled_at: null,
    });
    const queued = await createPostgresEarnMovementsRepository(
      getDb(env)
    ).claimUnsettledVaultMovements({ environment: "sandbox", limit: 256 });
    expect(queued.map((row) => row.id)).toContain(seeded.movement.id);

    // A later tick sees finalization and settles it.
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    await sweep("sandbox");

    const finalized = await ledgerRow(seeded.movement.id);
    // amount_settled rides along with commitment: the intent's amount is what
    // the chain executed, so a settled row always reports what moved.
    expect(finalized).toMatchObject({ status: "finalized", amount_settled: "1" });
    expect(finalized?.settled_at).not.toBeNull();
    expect(finalized?.confirmed_at).not.toBeNull();
    expect(
      (
        await createPostgresEarnMovementsRepository(getDb(env)).claimUnsettledVaultMovements({
          environment: "sandbox",
          limit: 256,
        })
      ).map((row) => row.id)
    ).not.toContain(seeded.movement.id);
  });

  it("settles a movement whose first observation is already finalized", async () => {
    const seeded = await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);

    await sweep("sandbox");

    // It never reported a separate commitment, so confirmed_at is stamped from
    // the moment finalization was observed rather than left null — which 0062's
    // confirmation biconditional would reject outright.
    const row = await ledgerRow(seeded.movement.id);
    expect(row).toMatchObject({ status: "finalized", amount_settled: "1" });
    expect(row?.confirmed_at).not.toBeNull();
    expect(row?.settled_at).not.toBeNull();
  });

  it("does not expire a confirmed movement whose signature aged out of RPC history", async () => {
    const seeded = await seedMovement("100");
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);
    await sweep("sandbox");

    // The transaction demonstrably landed, so an unknown signature later is the
    // RPC forgetting it — never grounds to expire it on the blockhash rule, which
    // only ever applied to a transaction that never made it on chain.
    getSignatureStatuses.mockResolvedValue([null]);
    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "confirmed" });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
    // No stubbed height here on purpose: such a row can never consume one, so
    // a stub would mask the gate that keeps its failure off the tick.
    expect(heightReads()).toEqual([]);
  });

  it("fails a finalized-then-errored signature without regressing a settled row", async () => {
    const seeded = await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);
    await sweep("sandbox");
    expect((await ledgerRow(seeded.movement.id))?.status).toBe("finalized");

    // Finalization is irreversible, so nothing may move the row afterwards — not
    // even a chain error, which at this point can only be noise.
    getSignatureStatuses.mockResolvedValue([
      {
        slot: 1n,
        confirmations: null,
        err: { InstructionError: [0, "Custom"] },
        confirmationStatus: "finalized",
      },
    ]);
    await sweep("sandbox");

    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({
      status: "finalized",
      failure_reason: null,
    });
  });
});

describe("reconcileEarnVaultMovements: environment scope", () => {
  it.each(ENVIRONMENT_CLUSTER_CASES)(
    "settles only $environment movements, on $cluster",
    async ({ environment, cluster }) => {
      const own = await seedWalletMovement(environment);
      const other = await seedWalletMovement(environment === "sandbox" ? "production" : "sandbox");
      getSignatureStatuses.mockResolvedValue([
        { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
      ]);

      await sweep(environment);

      await expect(ledgerRow(own.movement.id)).resolves.toMatchObject({ status: "finalized" });
      await expect(
        getDb(env)
          .prepare("SELECT status, reconciliation_attempted_at FROM earn_movements WHERE id = ?")
          .bind(other.movement.id)
          .first()
      ).resolves.toEqual({ status: "requested", reconciliation_attempted_at: null });
      expect(
        getSignatureStatuses.mock.calls.map(([rpc]) =>
          clusterOfRpcClient(rpc, { corroborateFinalizedReceipts: true })
        )
      ).toEqual([cluster]);
      expect(
        parseKaminoDepositReceipt.mock.calls.map(([, receiptCluster]) => receiptCluster)
      ).toEqual([cluster]);
      expect(logEvent).toHaveBeenCalledWith(
        "info",
        expect.objectContaining({
          event: "sdp_api_earn_vault_reconciliation_tick",
          environment,
          claimed: 1,
          backlog: 0,
        })
      );
    }
  );
});

describe("reconcileEarnVaultMovements: async-withdrawal sibling", () => {
  it("runs the queued-withdrawal sweep independently and propagates its failure", async () => {
    const queueFailure = new Error("queued withdrawal RPC unavailable");
    reconcileEarnVaultQueuedWithdrawals.mockRejectedValueOnce(queueFailure);

    await expect(sweep("sandbox")).rejects.toBe(queueFailure);

    expect(reconcileEarnVaultQueuedWithdrawals).toHaveBeenCalledOnce();
    expect(reconcileEarnVaultQueuedWithdrawals).toHaveBeenCalledWith(env);
    expect(logEvent).toHaveBeenCalledWith(
      "info",
      expect.objectContaining({
        event: "sdp_api_earn_vault_reconciliation_tick",
        claimed: 0,
      })
    );
  });
});

/**
 * Sweep telemetry (PRO-1863, threat model EARN-006).
 *
 * The failure this pins: a chain read failure used to return cleanly, so the
 * per-tick `sdp_cron_run` event read ok while nothing settled and no backlog
 * signal existed anywhere.
 */
describe("reconcileEarnVaultMovements: sweep telemetry", () => {
  function tickPayload(): Record<string, unknown> | undefined {
    const call = logEvent.mock.calls.find(
      ([, payload]) => payload?.event === "sdp_api_earn_vault_reconciliation_tick"
    );
    return call?.[1];
  }

  function tickLevel(): string | undefined {
    const call = logEvent.mock.calls.find(
      ([, payload]) => payload?.event === "sdp_api_earn_vault_reconciliation_tick"
    );
    return call?.[0];
  }

  it("emits an info tick with the batch outcome and an empty backlog", async () => {
    await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: null, err: null, confirmationStatus: "finalized" },
    ]);

    await sweep("sandbox");

    expect(tickLevel()).toBe("info");
    expect(tickPayload()).toMatchObject({
      claimed: 1,
      settled: 1,
      failed: 0,
      status_read_failures: 0,
      block_height_read_failures: 0,
      backlog: 0,
      oldest_unsettled_age_seconds: null,
      batch_saturated: false,
    });
  });

  it("reports the backlog and the age of the oldest unsettled movement", async () => {
    // `confirmed` is not settled (PRO-1716), so both rows stay in the queue and
    // the tick has to say so: this is the number the backlog alert watches.
    await seedMovement();
    await seedMovement();
    getSignatureStatuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map(() => ({
        slot: 1n,
        confirmations: 1n,
        err: null,
        confirmationStatus: "confirmed",
      }))
    );

    await sweep("sandbox");

    const payload = tickPayload();
    expect(payload).toMatchObject({ claimed: 2, confirmed: 2, settled: 0, backlog: 2 });
    expect(payload?.oldest_unsettled_age_seconds).toBeGreaterThanOrEqual(0);
  });

  it("fails the tick loudly when the chain status read is unavailable", async () => {
    // The EARN-006 case: an RPC outage must not read as an ok tick while every
    // claimed movement goes unjudged.
    const seeded = await seedMovement();
    getSignatureStatuses.mockRejectedValue(new Error("rpc unavailable"));

    await expect(sweep("sandbox")).rejects.toThrow(/1 status-read/);

    expect(tickLevel()).toBe("error");
    expect(tickPayload()).toMatchObject({
      claimed: 0,
      settled: 0,
      status_read_failures: 1,
      unchanged: 1,
      backlog: 1,
    });
    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_vault_reconciliation_status_read_failed",
        environment: "sandbox",
        rows: 1,
      })
    );
    // The movement is untouched and stays claimable by the next tick.
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "requested" });
  });

  it("fails the tick when the block height needed for recovery is unavailable", async () => {
    // Without a height the sweep can neither rebroadcast nor expire an unknown
    // signature, so it did none of its recovery duty this tick.
    await seedMovement();
    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightUnavailable();

    await expect(sweep("sandbox")).rejects.toThrow(/1 block-height/);

    expect(tickLevel()).toBe("error");
    expect(tickPayload()).toMatchObject({ block_height_read_failures: 1, backlog: 1 });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("does not read the block height when every unknown signature is already confirmed", async () => {
    // The read is gated on rows that can CONSUME a height. A parked confirmed
    // row (signature aged out of RPC history) is a permanent member of the
    // claim set, so counting its unneeded read failure would page forever for
    // a tick that did its whole job.
    await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);
    await sweep("sandbox");
    logEvent.mockClear();

    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightUnavailable();

    await expect(sweep("sandbox")).resolves.toBeUndefined();

    expect(heightReads()).toEqual([]);
    expect(tickLevel()).toBe("info");
    expect(tickPayload()).toMatchObject({
      block_height_read_failures: 0,
      unchanged: 1,
      backlog: 1,
      backlog_blockhash_bound: 0,
      backlog_confirmed: 1,
    });
    // The parked row cannot pin the actionable age gauge.
    expect(tickPayload()?.oldest_blockhash_bound_age_seconds).toBeNull();
    expect(tickPayload()?.oldest_unsettled_age_seconds).toBeGreaterThanOrEqual(0);
  });

  it("still fails the tick when a blockhash-bound row in the same batch needs the height", async () => {
    // Guards against over-narrowing: one parked confirmed row must not buy
    // immunity for a requested row that genuinely needs recovery.
    await seedMovement();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);
    await sweep("sandbox");
    await seedMovement();
    logEvent.mockClear();

    getSignatureStatuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map(() => null)
    );
    finalizedHeightUnavailable();

    await expect(sweep("sandbox")).rejects.toThrow(/1 block-height/);

    expect(heightReads()).toHaveLength(1);
    expect(tickLevel()).toBe("error");
    expect(tickPayload()).toMatchObject({ block_height_read_failures: 1 });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("fails the tick when the writes fail even though both chain reads answered", async () => {
    // Reads fine, write side down (pool exhaustion, or a send-side RPC
    // outage): counting only read failures reported this as an ok tick, which
    // is the exact EARN-006 shape the job exists to close.
    await seedMovement();
    getSignatureStatuses.mockResolvedValue([null]);
    finalizedHeightIs(99);
    broadcastVaultTransaction.mockRejectedValue(new Error("node is behind"));

    await expect(sweep("sandbox")).rejects.toThrow(/per-movement failures/);

    expect(tickLevel()).toBe("error");
    expect(tickPayload()).toMatchObject({ movement_errors: 1, settled: 0 });
  });

  it("reports the exit path on its own axis (ADR 0002)", async () => {
    const seeded = await seedWithdrawal();
    getSignatureStatuses.mockResolvedValue([
      { slot: 1n, confirmations: 1n, err: null, confirmationStatus: "confirmed" },
    ]);

    await sweep("sandbox");

    expect(tickPayload()).toMatchObject({ backlog: 1, backlog_withdrawals: 1 });
    expect(tickPayload()?.oldest_withdrawal_age_seconds).toBeGreaterThanOrEqual(0);
    await expect(ledgerRow(seeded.movement.id)).resolves.toMatchObject({ status: "confirmed" });
  });

  it("keeps the diagnosable cause on the chain-read failure event", async () => {
    await seedMovement();
    getSignatureStatuses.mockRejectedValue(new Error("429 rate limited by provider"));

    await expect(sweep("sandbox")).rejects.toThrow();

    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_vault_reconciliation_status_read_failed",
        error_message: "429 rate limited by provider",
      })
    );
  });

  it("reports exactly the rows the next claim would take, across every status", async () => {
    // The repository comment promises the backlog predicate and the claim
    // predicate stay in lockstep. Assert it against the claim ITSELF, with one
    // row in every reachable status so a predicate that drops or adds a status
    // fails here instead of drifting silently into production. Comparing the
    // id SETS (not just the counts) also catches a compensating drift that
    // swaps one status for another.
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    const requested = await seedMovement();
    const submitted = await seedMovement();
    const confirmed = await seedMovement();
    const failed = await seedMovement();
    const finalized = await seedMovement();
    const observedAt = new Date(0).toISOString();

    await ledger.advanceVaultMovement({
      movementId: submitted.movement.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    await ledger.advanceVaultMovement({
      movementId: confirmed.movement.id,
      organizationId: ORG,
      toStatus: "confirmed",
      confirmedAt: observedAt,
    });
    await ledger.advanceVaultMovement({
      movementId: failed.movement.id,
      organizationId: ORG,
      toStatus: "failed",
      failureReason: "test setup",
    });
    await ledger.advanceVaultMovement({
      movementId: finalized.movement.id,
      organizationId: ORG,
      toStatus: "finalized",
      confirmedAt: observedAt,
      settledAt: observedAt,
    });

    const stats = await ledger.getUnsettledVaultMovementStats({ environment: "sandbox" });
    const claimable = await ledger.claimUnsettledVaultMovements({
      environment: "sandbox",
      limit: 256,
    });

    // Unsettled: requested, submitted, confirmed. Terminal: failed, finalized.
    expect(new Set(claimable.map((row) => row.id))).toEqual(
      new Set([requested.movement.id, submitted.movement.id, confirmed.movement.id])
    );
    expect(stats.backlog).toBe(claimable.length);
    expect(stats.backlogBlockhashBound).toBe(2);
    expect(stats.backlogConfirmed).toBe(1);
    // Deposits here, so the exit axis stays empty and cannot be a false positive.
    expect(stats.backlogWithdrawals).toBe(0);
    expect(stats.oldestWithdrawalCreatedAt).toBeNull();
    expect(stats.oldestBlockhashBoundCreatedAt).not.toBeNull();
  });

  it("counts a withdrawal on the exit axis of the backlog", async () => {
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    await seedWithdrawal();

    const stats = await ledger.getUnsettledVaultMovementStats({ environment: "sandbox" });

    expect(stats.backlogWithdrawals).toBe(1);
    expect(stats.oldestWithdrawalCreatedAt).not.toBeNull();
  });
});

describe("Earn durable recovery health", () => {
  const dstTestZone = "America/Los_Angeles";

  async function health(environment: SdpEnvironment = "sandbox") {
    return Object.fromEntries(
      (await readEarnRecoveryHealth(getDb(env), environment)).map((row) => [
        row.queue,
        row.overdue_seconds,
      ])
    );
  }

  it("reports empty queues with one database read and no RPC calls", async () => {
    const query = vi.spyOn(getDb(env), "queryMany");
    const before = clusterRpc.requests.length;
    expect(Object.values(await health()).every((age) => age === 0)).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(clusterRpc.requests).toHaveLength(before);
    const statement = query.mock.calls[0];
    if (statement === undefined) throw new Error("Missing health read");
    query.mockRestore();
    const plan = await getDb(env).transaction(async (tx) => {
      await tx.execute("SET LOCAL enable_seqscan = off");
      return tx.queryMany(`EXPLAIN (FORMAT JSON) ${statement[0]}`, statement[1]);
    });
    expect(JSON.stringify(plan)).toContain("idx_earn_valuation_health");
    expect(JSON.stringify(plan)).toContain("operations_recovery_due");
  });

  it("detects overdue observations, excludes active leases and isolates environments", async () => {
    const { movement } = await seedMovement();
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_movements SET observation_due_at = now() - interval '30 seconds' WHERE id = ?",
      [movement.id]
    );
    const before = await ledgerRow(movement.id);
    expect((await health()).movements).toBeGreaterThanOrEqual(30);
    expect((await health("production")).movements).toBe(0);
    expect(await ledgerRow(movement.id)).toEqual(before);
    await db.execute(
      "UPDATE earn_movements SET observation_claim_token = 'busy', observation_claim_until = now() + interval '1 minute' WHERE id = ?",
      [movement.id]
    );
    expect((await health()).movements).toBe(0);
  });

  it("keeps chain-finalized provider obligations visible until delivery", async () => {
    const { movement } = await seedMovement("100", "plume");
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_movements SET status = 'confirmed', confirmed_at = sdp_iso_now(), chain_finalized_at = sdp_format_timestamp(now() - interval '48 hours'), reconciliation_attempted_at = sdp_iso_now() WHERE id = ?",
      [movement.id]
    );
    const stats = await health();
    expect(stats.movements).toBe(0);
    expect(stats.provider_poll).toBe(0);
    expect(stats.provider_delivery).toBeGreaterThan(86_300);
    await db.execute(
      "UPDATE earn_movements SET chain_finalized_at = sdp_iso_now(), reconciliation_attempted_at = sdp_format_timestamp(now() - interval '5 minutes') WHERE id = ?",
      [movement.id]
    );
    expect((await health()).provider_delivery).toBe(0);
    expect((await health()).provider_poll).toBeGreaterThan(230);
  });

  it.each([
    {
      transition: "spring forward",
      finalizedAt: "2026-03-07T12:00:00Z",
      attemptedAt: "2026-03-07 12:00:00",
      pollDue: "2026-03-07T12:01:00Z",
      deliveryDue: "2026-03-08T12:00:00Z",
    },
    {
      transition: "fall back",
      finalizedAt: "2026-10-31T12:00:00Z",
      attemptedAt: "2026-10-31 12:00:00",
      pollDue: "2026-10-31T12:01:00Z",
      deliveryDue: "2026-11-01T12:00:00Z",
    },
  ])("keeps provider deadlines consistent across $transition", async (fixture) => {
    const { movement } = await seedMovement("100", "plume");

    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [dstTestZone]);
      await tx.execute(
        `UPDATE earn_movements SET status = 'confirmed', confirmed_at = sdp_iso_now(),
           chain_finalized_at = ?, reconciliation_attempted_at = ? WHERE id = ?`,
        [fixture.finalizedAt, fixture.attemptedAt, movement.id]
      );
      const expected = required(
        await tx.queryOne<{ poll: string; delivery: string }>(
          `SELECT EXTRACT(EPOCH FROM (now() - ?::timestamptz)) AS poll,
                  EXTRACT(EPOCH FROM (now() - ?::timestamptz)) AS delivery`,
          [fixture.pollDue, fixture.deliveryDue]
        )
      );
      const rows = await readEarnRecoveryHealth(asTransactionalClient(tx), "sandbox");

      expect(rows.find((row) => row.queue === "provider_poll")?.overdue_seconds).toBe(
        Number(expected.poll)
      );
      expect(rows.find((row) => row.queue === "provider_delivery")?.overdue_seconds).toBe(
        Number(expected.delivery)
      );
    });
  });

  it("reports unreadable provider deadlines without losing other queue health", async () => {
    const { movement } = await seedMovement("100", "plume");
    const db = getDb(env);
    await db.execute(
      `UPDATE earn_movements SET status = 'confirmed', confirmed_at = sdp_iso_now(),
         chain_finalized_at = 'unreadable' WHERE id = ?`,
      [movement.id]
    );

    const rows = await readEarnRecoveryHealth(db, "sandbox");
    for (const queue of ["provider_poll", "provider_delivery"]) {
      expect(rows.find((row) => row.queue === queue)).toMatchObject({
        overdue_seconds: null,
        unreadable_timestamp_count: 1,
      });
    }

    // Keep the provider poll in its backoff window while testing the sweep.
    await db.execute(
      "UPDATE earn_movements SET reconciliation_attempted_at = sdp_iso_now() WHERE id = ?",
      [movement.id]
    );
    await expect(sweep("sandbox")).rejects.toThrow("1 health-snapshot failures");
    expect(reconcileEarnVaultQueuedWithdrawals).toHaveBeenCalled();
    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_recovery_health_failed",
        environment: "sandbox",
        queue: "provider_delivery",
        unreadable_timestamp_count: 1,
      })
    );
    expect(logEvent).not.toHaveBeenCalledWith(
      "info",
      expect.objectContaining({ event: "sdp_api_earn_recovery_health", queue: "provider_delivery" })
    );
    expect(logEvent).toHaveBeenCalledWith(
      "info",
      expect.objectContaining({
        event: "sdp_api_earn_recovery_health",
        queue: "provider_poll",
        overdue_seconds: 0,
      })
    );
    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_vault_reconciliation_tick",
        health_snapshot_errors: 1,
      })
    );
  });

  it("counts durable holds independently from polling and delivery lag", async () => {
    const { movement } = await seedMovement("100", "plume");
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_movements SET status = 'confirmed', confirmed_at = sdp_iso_now(), chain_finalized_at = sdp_format_timestamp(now() - interval '48 hours'), reconciliation_attempted_at = sdp_format_timestamp(now() - interval '24 hours') WHERE id = ?",
      [movement.id]
    );
    const ledger = createPostgresEarnMovementsRepository(db);
    await ledger.holdProviderOrderMovement({
      movementId: movement.id,
      organizationId: ORG,
      projectId: movement.project_id,
      environment: "sandbox",
      hold: {
        reason: "identity_mismatch",
        message: "Contradictory finalized credit",
        observedAt: new Date().toISOString(),
      },
    });
    for (let pass = 0; pass < 2; pass++) {
      const rows = await readEarnRecoveryHealth(db, "sandbox");
      expect(rows.find((row) => row.queue === "provider_hold")?.held_count).toBe(1);
      expect(rows.find((row) => row.queue === "provider_poll")?.overdue_seconds).toBe(0);
      expect(rows.find((row) => row.queue === "provider_delivery")?.overdue_seconds).toBe(0);
    }
    expect(
      (await readEarnRecoveryHealth(db, "production")).find((row) => row.queue === "provider_hold")
        ?.held_count
    ).toBe(0);
  });

  it("counts an unreported order on its own, and still notices a missed hourly check", async () => {
    const { movement } = await seedMovement("100", "wisdomtree");
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_movements SET status = 'confirmed', confirmed_at = sdp_iso_now(), chain_finalized_at = sdp_format_timestamp(now() - interval '48 hours'), reconciliation_attempted_at = sdp_format_timestamp(now() - interval '30 minutes') WHERE id = ?",
      [movement.id]
    );
    const unreportedCount = async (environment: SdpEnvironment) =>
      (await readEarnRecoveryHealth(db, environment)).find(
        (row) => row.queue === "provider_unreported"
      )?.held_count;
    const ledger = createPostgresEarnMovementsRepository(db);
    const order = {
      movementId: movement.id,
      organizationId: ORG,
      projectId: movement.project_id,
      environment: "sandbox" as const,
    };
    expect(await unreportedCount("sandbox")).toBe(0);
    expect((await health()).provider_poll).toBeGreaterThan(1_700);

    const changedAt = new Date().toISOString();
    await ledger.transitionProviderReport({
      ...order,
      report: { status: "unreported", changedAt },
    });
    expect(await unreportedCount("sandbox")).toBe(1);
    expect(await unreportedCount("production")).toBe(0);
    expect(await health()).toMatchObject({
      provider_poll: 0,
      provider_delivery: 0,
      provider_unreported: 0,
    });
    await db.execute(
      "UPDATE earn_movements SET reconciliation_attempted_at = sdp_format_timestamp(now() - interval '2 hours') WHERE id = ?",
      [movement.id]
    );
    expect((await health()).provider_poll).toBeGreaterThan(3_590);

    await ledger.transitionProviderReport({ ...order, report: { status: "expected", changedAt } });
    expect(await unreportedCount("sandbox")).toBe(0);
    expect((await health()).provider_delivery).toBeGreaterThan(86_300);
  });

  it("reports persistent missing valuations but quiets after receipt repair", async () => {
    const { movement } = await seedMovement();
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_movements SET status = 'finalized', confirmed_at = sdp_iso_now(), settled_at = sdp_format_timestamp(now() - interval '2 hours') WHERE id = ?",
      [movement.id]
    );
    expect((await health()).valuation).toBeGreaterThan(3_590);
    await createPostgresEarnMovementsRepository(db).recordKaminoDepositReceipt({
      movementId: movement.id,
      organizationId: ORG,
      amount: "1",
      sharesOut: "1",
    });
    expect((await health()).valuation).toBe(0);
  });

  it("keeps recovery running and counts a failed health read once in its minute verdict", async () => {
    const query = vi
      .spyOn(getDb(env), "queryMany")
      .mockRejectedValueOnce(new Error("health query failed"));
    await expect(sweep("sandbox")).rejects.toThrow("1 health-snapshot failures");
    expect(reconcileEarnVaultQueuedWithdrawals).toHaveBeenCalled();
    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_recovery_health_failed",
        environment: "sandbox",
      })
    );
    expect(logEvent).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_vault_reconciliation_tick",
        health_snapshot_errors: 1,
      })
    );
    expect(
      logEvent.mock.calls.some(([, payload]) => payload.event === "sdp_api_earn_recovery_health")
    ).toBe(false);
    query.mockRestore();
  });

  it("never fabricates a healthy snapshot when the query fails", async () => {
    const query = vi
      .spyOn(getDb(env), "queryMany")
      .mockRejectedValueOnce(new Error("health query failed"));
    await expect(health()).rejects.toThrow("health query failed");
    query.mockRestore();
  });
});
