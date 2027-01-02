import { createHash } from "node:crypto";
import type { EarnVaultTransactionPlan } from "@sdp/earn/types";
import { runInClusterScope } from "@sdp/rpc/scope";
import { EARN_DEPOSIT_INELIGIBLE_MESSAGE } from "@sdp/types/earn-deposit-eligibility";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@sdp/types/jupiter-swap-programs";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { SdpVedaError } from "@sdp/veda/errors";
import type { Blockhash } from "@solana/kit";
import {
  AccountRole,
  address,
  decompileTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
  getAddressFromPublicKey,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getSolanaErrorFromJsonRpcError,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  partiallySignTransaction,
  SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SolanaError,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getDb } from "@/db/client";
import {
  createPostgresEarnMovementsRepository,
  generateEarnPositionId,
} from "@/db/repositories/earn-movements.repository";
import { badRequest, serviceUnavailable, vaultExposureCapExceeded } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { asyncTransactionFingerprint } from "@/services/custody/signing/async-transaction-execution";
import { installClusterRpcResponder, signatureStatusesReplyAt } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import {
  expectProjectScoped,
  type SeededDefaultProjects,
  seedDefaultProjects,
} from "@/test/helpers/projects";
import { sendTransactionPreflightError } from "@/test/helpers/rpc-errors";
import { seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";
import { reserveAsyncEarnDeposit } from "./async-custody";
import { JupiterIntermediateAtaRequiredError } from "./jupiter-swap.service";
import { LIGHTHOUSE_PROGRAM_ADDRESS } from "./payout-balance-check";
import { submitPreparedStrategyTransaction } from "./strategy-transactions.service";
import * as exposure from "./vault-exposure";
import { reconcileEarnVaultMovementReadThrough } from "./vault-movement-reconciliation.service";
import type {
  WalletBuiltTransaction,
  WalletDepositBuildInput,
  WalletWithdrawalBuildInput,
} from "./vault-wallet.service";

const buildVaultDeposit = vi.hoisted(() => vi.fn());
const buildVaultWithdrawal = vi.hoisted(() => vi.fn());
const resolveVaultDirectClient = vi.hoisted(() => vi.fn());
const resolveVaultWithdrawClient = vi.hoisted(() => vi.fn());
const simulateVaultPlan = vi.hoisted(() => vi.fn());
const broadcastVaultTransaction = vi.hoisted(() => vi.fn());
const fetchJupiterSwapLeg = vi.hoisted(() => vi.fn());

// RPC boundary for the expiry gate and the audit's independently finalized
// transaction: each cluster's pool, reached through the real factory.
// Transaction construction, signatures and persistence stay real.
const clusterRpc = installClusterRpcResponder();

/** A pool that cannot answer the read. */
const RPC_UNREACHABLE = {
  error: { code: SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR, message: "rpc unreachable" },
} as const;

// `addSwapLegToVaultPlan` stays REAL — instruction ordering is part of
// what the swap-funded cases prove. Only the Jupiter HTTP boundary is stubbed.
vi.mock("./jupiter-swap.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./jupiter-swap.service")>()),
  fetchJupiterSwapLeg,
}));

vi.mock("./execution-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./execution-registry")>()),
  resolveVaultDirectClient,
  resolveVaultWithdrawClient,
}));

// `appendVaultRequestMemo` and `compileUnsignedVaultTransaction` stay REAL:
// the whole point of these tests is that the service hands out genuinely
// signable bytes and verifies genuine ed25519 signatures over them. Only the
// RPC-touching stages are stubbed.
vi.mock("./vault-execution.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./vault-execution.service")>()),
  simulateVaultPlan,
  broadcastVaultTransaction,
}));

const service = await import("./vault-wallet.service");

/** Each call in the cluster scope a sandbox request opens: every case here is on devnet. */
function inRequestScope<TInput, TResult>(
  operation: (env: Env, input: TInput) => Promise<TResult>
): (env: Env, input: TInput) => Promise<TResult> {
  return (scopedEnv, input) =>
    runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      operation(scopedEnv, input)
    );
}

const buildWalletDepositTransaction = inRequestScope(service.buildWalletDepositTransaction);
const buildWalletWithdrawalTransaction = inRequestScope(service.buildWalletWithdrawalTransaction);
const submitStrategyTransaction = inRequestScope(submitPreparedStrategyTransaction);
const { VaultTransactionTooLargeError } = await import("./vault-execution.service");

/**
 * The wallet (caller-signed) flows, end to end minus the chain
 * (PRO-1722): build persists an unsigned transaction, submit verifies a real
 * signature through the shared worker writer, records before broadcast,
 * and answers retries from the ledger.
 *
 * The owner is a REAL keypair generated per run: the signature-verification
 * cases (missing, forged, wrong message) are only proof if the happy path's
 * signature is genuine.
 */

const ORG = "org_ext_wallet";
const PROJECT = "prj_ext_wallet";
const PRODUCTION_PROJECT = `${PROJECT}_production`;
const USER = "usr_ext_wallet";
const TOKEN_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SHARE_MINT = "So11111111111111111111111111111111111111112";
const VAULT = "7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx";
// 32 base58 ones decode to 32 zero bytes — a structurally valid blockhash.
const BLOCKHASH = "11111111111111111111111111111111" as Blockhash;

const MEMO_PROGRAM_ADDRESS = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

let ownerKeyPair: CryptoKeyPair;
let ownerAddress: string;
let projects: SeededDefaultProjects;

function providerInstruction() {
  return {
    programAddress: MEMO_PROGRAM_ADDRESS,
    accounts: [],
    data: Buffer.from("provider-instruction", "utf8").toString("base64"),
  };
}

function depositPlan(overrides: Record<string, unknown> = {}) {
  return {
    cluster: "devnet",
    instructions: [providerInstruction()],
    lookupTables: [],
    assetIdentity: { depositTokenMint: TOKEN_MINT, shareMint: SHARE_MINT },
    accepted: { amount: "25" },
    createsShareAccount: true,
    ...overrides,
  };
}

function withdrawalPlan(overrides: Record<string, unknown> = {}) {
  return {
    cluster: "devnet",
    instructions: [providerInstruction()],
    lookupTables: [],
    assetIdentity: { depositTokenMint: TOKEN_MINT, shareMint: SHARE_MINT },
    accepted: { shares: "10" },
    ...overrides,
  };
}

function depositInput(overrides: Partial<WalletDepositBuildInput> = {}): WalletDepositBuildInput {
  return {
    organizationId: ORG,
    projectId: PROJECT,
    provider: "kamino",
    strategyId: "strategy_ext_test",
    providerReference: VAULT,
    exposureFigures: {
      provider: "kamino" as const,
      host_cluster: "devnet" as const,
      environment: "sandbox" as const,
      figures_status: "observed" as const,
      metrics_observed_at: new Date().toISOString(),
      risk_metadata: {},
    },
    ownerAddress,
    tokenMint: TOKEN_MINT,
    shareMint: SHARE_MINT,
    label: "Test USDC Vault",
    amount: "25",
    userId: USER,
    ...overrides,
  };
}

async function sponsoredDeposit() {
  const custodyWalletId = "wallet_strategy_operation";
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: ORG,
    projectId: PROJECT,
    provider: "privy",
    id: custodyWalletId,
    publicKey: ownerAddress,
  });
  const feePayment = {
    providerId: "test",
    getFeePayer: vi.fn(),
    signAsFeePayer: vi.fn(),
    getSponsorshipConfiguration: vi.fn(),
  };
  const sponsor = await getAddressFromPublicKey((await generateKeyPair()).publicKey);
  const input = depositInput({ custodyWalletId, fee: { kind: "sponsored", sponsor, feePayment } });
  return { input, feePayment, sponsor };
}

function simulatedPlan(plan: EarnVaultTransactionPlan, unitsConsumed?: bigint) {
  return {
    ok: true as const,
    prepared: { plan, lookupTables: {}, blockhash: BLOCKHASH, lastValidBlockHeight: 361n },
    unitsConsumed,
  };
}

async function seedTenancy(): Promise<void> {
  const db = getDb(env);
  await db.batch([
    db
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(ORG, "Wallet Org", "ext-wallet", "enterprise", "active"),
    db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(USER, "ext-wallet@example.com"),
  ]);
  await db.execute(
    `INSERT INTO earn_strategies (id, provider, provider_reference, name, source_kind,
       deposit_mints, share_mint, apy_type, liquidity_term, environment, host_cluster)
     VALUES ('strategy_ext_test', 'kamino', ?, 'Test strategy', 'defi', ?::jsonb, ?,
       'variable', 'instant', 'sandbox', 'devnet')`,
    [VAULT, JSON.stringify([TOKEN_MINT]), SHARE_MINT]
  );
  projects = await seedDefaultProjects(db, {
    organizationId: ORG,
    createdBy: USER,
    members: [],
    ids: { sandbox: PROJECT, production: PRODUCTION_PROJECT },
  });
}

async function seedWalletPosition(
  overrides: Partial<{ projectId: string; ownerAddress: string }> = {}
): Promise<string> {
  const id = generateEarnPositionId();
  await getDb(env)
    .prepare(
      `INSERT INTO earn_positions (
         id, organization_id, project_id, environment, provider, kind,
         owner_address, vault_address, share_mint, token_mint, label, activated_at
       ) VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Exit Vault', sdp_iso_now())`
    )
    .bind(
      id,
      ORG,
      overrides.projectId ?? PROJECT,
      overrides.ownerAddress ?? ownerAddress,
      VAULT,
      SHARE_MINT,
      TOKEN_MINT
    )
    .run();
  return id;
}

function withdrawalInput(
  positionId: string,
  overrides: Partial<WalletWithdrawalBuildInput> = {}
): WalletWithdrawalBuildInput {
  return {
    organizationId: ORG,
    projectId: PROJECT,
    provider: "kamino",
    positionId,
    vaultAddress: VAULT,
    tokenMint: TOKEN_MINT,
    shareMint: SHARE_MINT,
    ownerAddress,
    label: "Exit Vault",
    shareAtaRentFunder: null,
    shares: "10",
    userId: USER,
    ...overrides,
  };
}

/** The RPC's own refusal when preflight does not recognize the blockhash. */
function preflightBlockhashNotFound(): SolanaError {
  return new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, {
    accounts: null,
    fee: null,
    loadedAccountsDataSize: null,
    loadedAddresses: null,
    logs: [],
    postBalances: null,
    postTokenBalances: null,
    preBalances: null,
    preTokenBalances: null,
    replacementBlockhash: null,
    returnData: null,
    unitsConsumed: null,
    cause: new SolanaError(SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND),
  });
}

async function countRows(table: "earn_movements" | "earn_wallet_transactions") {
  const row = await getDb(env)
    .prepare(`SELECT COUNT(*)::int AS rows FROM ${table}`)
    .first<{ rows: number }>();
  return row?.rows ?? 0;
}

/** Return the persisted complete deposit transaction. */
async function buildDepositRow(input: WalletDepositBuildInput): Promise<WalletBuiltTransaction> {
  const result = await buildWalletDepositTransaction(env, input);
  return result.built;
}

async function signBuiltTransaction(
  built: WalletBuiltTransaction,
  keyPair: CryptoKeyPair = ownerKeyPair
): Promise<string> {
  const transaction = getTransactionDecoder().decode(
    Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
  );
  const signed = await partiallySignTransaction([keyPair], transaction);
  return Buffer.from(getTransactionEncoder().encode(signed)).toString("base64");
}

const invalidSignedTransaction = {
  statusCode: 400,
  code: "BAD_REQUEST",
  details: {
    errors: [{ path: "signedTransaction", reason: "invalid_value", message: expect.any(String) }],
  },
};

function submitPrepared(
  built: WalletBuiltTransaction,
  signedTransaction: string,
  requestId: string,
  overrides: Partial<Parameters<typeof submitPreparedStrategyTransaction>[1]> = {}
) {
  return submitStrategyTransaction(env, {
    custodyWalletId: null,
    apiKeyId: null,
    organizationId: ORG,
    projectId: PROJECT,
    transactionId: built.id,
    signedTransaction,
    requestId,
    userId: USER,
    ...overrides,
  });
}

function submitCore(
  built: WalletBuiltTransaction,
  signedTransaction: string,
  overrides: Partial<Parameters<typeof submitPreparedStrategyTransaction>[1]> = {}
) {
  return submitStrategyTransaction(env, {
    organizationId: ORG,
    projectId: PROJECT,
    custodyWalletId: null,
    transactionId: built.id,
    signedTransaction,
    requestId: `operation_${built.id}`,
    userId: USER,
    apiKeyId: null,
    broadcast: false,
    ...overrides,
  });
}

describe("shared asynchronous strategy ledger writer", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["an enforced cap", () => vaultExposureCapExceeded(VAULT)],
    ["unreadable exposure", () => serviceUnavailable("Vault exposure is unavailable")],
  ])("records observed deposit bytes despite %s without broadcasting", async (_name, refusal) => {
    const built = await buildDepositRow(depositInput());
    const signedTransaction = await signBuiltTransaction(built);
    vi.spyOn(exposure, "ledgerVaultExposureGate").mockReturnValue(async () => {
      throw refusal();
    });

    await expect(submitPrepared(built, signedTransaction, "new-deposit")).rejects.toThrow(
      refusal().message
    );
    expect(await countRows("earn_movements")).toBe(0);
    const observed = await submitCore(built, signedTransaction);
    expect(observed.movement).toMatchObject({
      direction: "deposit",
      signed_transaction: signedTransaction,
      amount_requested: "25",
    });
    expect(await countRows("earn_movements")).toBe(1);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("claims discovered holdings only with signed intent, without a synthetic deposit", async () => {
    const built = await buildWalletWithdrawalTransaction(
      env,
      withdrawalInput("discovered", {
        positionId: null,
        strategyId: "strategy_ext_test",
      })
    );
    expect(await getDb(env).queryOne("SELECT id FROM earn_positions")).toBeNull();
    const signedTransaction = await signBuiltTransaction(built);
    const results = await Promise.all([
      submitCore(built, signedTransaction),
      submitCore(built, signedTransaction),
    ]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(results[0]?.position.id).toBe(results[1]?.position.id);
    const position = await getDb(env).queryOne(
      "SELECT cost_basis_known, strategy_id, owner_address FROM earn_positions"
    );
    expect(position).toEqual({
      cost_basis_known: false,
      strategy_id: "strategy_ext_test",
      owner_address: ownerAddress,
    });
    expect(
      await getDb(env).queryMany("SELECT direction, amount_requested FROM earn_movements")
    ).toEqual([{ direction: "withdrawal", amount_requested: "10" }]);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("refuses foreign projects and different signed bytes before claiming a discovered holding", async () => {
    const built = await buildWalletWithdrawalTransaction(
      env,
      withdrawalInput("discovered", {
        positionId: null,
        strategyId: "strategy_ext_test",
      })
    );
    const other = await buildWalletWithdrawalTransaction(
      env,
      withdrawalInput("discovered", {
        positionId: null,
        strategyId: "strategy_ext_test",
      })
    );
    await expect(
      submitCore(built, await signBuiltTransaction(built), { projectId: PRODUCTION_PROJECT })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(submitCore(built, await signBuiltTransaction(other))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await getDb(env).queryOne("SELECT id FROM earn_positions")).toBeNull();
    expect(await countRows("earn_movements")).toBe(0);
    expect(
      await getDb(env).queryOne("SELECT consumed_at FROM earn_wallet_transactions WHERE id = ?", [
        built.id,
      ])
    ).toEqual({ consumed_at: null });
  });

  it("persists and replays a verified deposit without signature history or a rebroadcast", async () => {
    const custodyWalletId = "wallet_receipt_only";
    const db = getDb(env);
    await seedManagedCustodyWallet(db, {
      organizationId: ORG,
      projectId: PROJECT,
      provider: "fireblocks",
      id: custodyWalletId,
      publicKey: ownerAddress,
    });
    const built = await buildDepositRow(depositInput({ custodyWalletId }));
    const signed = await signBuiltTransaction(built);
    const decode = (wire: string) =>
      getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    const signature = getSignatureFromTransaction(decode(signed));
    const asyncExecutionId = `operation_${built.id}`;
    // Start after verification, with the original input cutoff already past.
    await db.execute(
      `INSERT INTO custody_async_transactions
       (id, organization_id, project_id, environment, custody_wallet_id, external_id, movement,
        binding, approval_deadline, unsigned_transaction, fingerprint, principal, status,
        provider_transaction_id, signature, verification_status, verified_transaction,
        executed_block_height, finalized_context)
       VALUES ('verified_deposit', ?, ?, 'sandbox', ?, ?, 'earn.deposit', ?::jsonb, now(),
        ?, ?, 'null'::jsonb, 'completed', 'provider-deposit', ?, 'verified', ?, '1000', ?::jsonb)`,
      [
        ORG,
        PROJECT,
        custodyWalletId,
        asyncExecutionId,
        JSON.stringify({
          provider: "fireblocks",
          walletId: "test",
          sourceAddress: ownerAddress,
          account: { mode: "managed" },
        }),
        built.unsigned_transaction,
        asyncTransactionFingerprint(decode(built.unsigned_transaction)),
        signature,
        signed,
        JSON.stringify({ corroborated: true, slot: "1500", blockTime: "1710000000" }),
      ]
    );
    const reserve = reserveAsyncEarnDeposit(
      env,
      { organizationId: ORG, projectId: PROJECT },
      built.id
    );
    await runInClusterScope({ projectId: PROJECT, environment: "sandbox" }, () =>
      db.transaction((tx) => reserve(tx, "verified_deposit"))
    );
    const ledger = createPostgresEarnMovementsRepository(db);
    const exposureAmount = () =>
      ledger.sumVaultDepositExposure({
        environment: built.environment,
        provider: built.provider,
        vaultAddress: built.vault_address,
      });
    expect(await exposureAmount()).toBe(built.amount_requested);
    clusterRpc.answer("getBlockHeight", 10_000);
    clusterRpc.respond("getSignatureStatuses", () => signatureStatusesReplyAt(10_000, [null]));
    const readCount = clusterRpc.calls.length;
    const submit = () => submitCore(built, signed, { custodyWalletId, asyncExecutionId });
    const result = await submit();
    expect(result.movement).toMatchObject({ status: "finalized", signature });
    expect(result.movement.settled_at).not.toBeNull();
    expect(await exposureAmount()).toBe(built.amount_requested);
    await expect(submit()).resolves.toMatchObject({
      replayed: true,
      movement: { id: result.movement.id, status: "finalized", signature },
    });
    expect(await exposureAmount()).toBe(built.amount_requested);
    expect(clusterRpc.calls).toHaveLength(readCount);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("uses the custody ledger identity for a custody-funded prepared strategy", async () => {
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: ORG,
      projectId: PROJECT,
      provider: "privy",
      id: "wallet_strategy_operation",
      publicKey: ownerAddress,
    });
    const built = await buildDepositRow(
      depositInput({ custodyWalletId: "wallet_strategy_operation" })
    );
    const result = await submitCore(built, await signBuiltTransaction(built), {
      custodyWalletId: "wallet_strategy_operation",
    });
    expect(result.position.custody_wallet_id).toBe("wallet_strategy_operation");
    expect(result.position.owner_address).toBeNull();
    expect(result.movement.custody_wallet_id).toBe("wallet_strategy_operation");
    expect(result.movement.owner_address).toBeNull();
    expect(result.replayed).toBe(false);
    expect(
      await getDb(env).queryOne("SELECT strategy_id FROM earn_positions WHERE id = ?", [
        result.position.id,
      ])
    ).toEqual({ strategy_id: "strategy_ext_test" });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });
});

beforeEach(async () => {
  await seedTestDatabase(env);
  await seedTenancy();
  vi.clearAllMocks();
  fetchJupiterSwapLeg.mockReset();
  simulateVaultPlan.mockReset();
  ownerKeyPair = await generateKeyPair();
  ownerAddress = await getAddressFromPublicKey(ownerKeyPair.publicKey);

  resolveVaultDirectClient.mockReturnValue({ buildVaultDeposit });
  resolveVaultWithdrawClient.mockReturnValue({ buildVaultWithdrawal });
  buildVaultDeposit.mockResolvedValue(depositPlan());
  buildVaultWithdrawal.mockResolvedValue(withdrawalPlan());
  simulateVaultPlan.mockImplementation(async ({ plan }) => simulatedPlan(plan));
  broadcastVaultTransaction.mockResolvedValue(undefined);
  // Well inside the stubbed build window (lastValidBlockHeight 361).
  clusterRpc.answer("getBlockHeight", 100);
  clusterRpc.respond("getSignatureStatuses", () => signatureStatusesReplyAt(100, [null]));
});

describe("buildWalletDepositTransaction", () => {
  it("returns the same refusal for an issuer freeze and a frozen destination at build", async () => {
    const provider = "wisdomtree";
    const reason = EARN_DEPOSIT_INELIGIBLE_MESSAGE;
    const checkDepositEligibility = vi
      .fn()
      .mockResolvedValueOnce({ eligible: false, reason, restriction: "fund_frozen" })
      .mockResolvedValueOnce({ eligible: true });
    resolveVaultDirectClient.mockReturnValue({
      provider,
      checkDepositEligibility,
      buildVaultDeposit,
    });
    const input = depositInput({ provider });
    const refusal = {
      statusCode: 409,
      code: "CONFLICT",
      message: reason,
      details: { provider, owner: ownerAddress, reason: "deposit_ineligible" },
    };
    await expect(buildDepositRow(input)).rejects.toMatchObject(refusal);
    expect(buildVaultDeposit).not.toHaveBeenCalled();

    buildVaultDeposit.mockRejectedValueOnce(
      Object.assign(new Error("frozen destination"), { code: "COMPLIANCE_APPROVAL_REQUIRED" })
    );
    await expect(buildDepositRow(input)).rejects.toMatchObject(refusal);
    expect(checkDepositEligibility).toHaveBeenLastCalledWith(expect.anything(), {
      phase: "before_build",
      providerReference: VAULT,
      owner: ownerAddress,
    });
    expect(buildVaultDeposit).toHaveBeenCalledOnce();
    expect(simulateVaultPlan).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("persists and returns a decodable unsigned transaction for the owner", async () => {
    const built = await buildDepositRow(depositInput());

    expect(built.direction).toBe("deposit");
    expect(built.owner_address).toBe(ownerAddress);
    expect(built.vault_address).toBe(VAULT);
    expect(built.denomination).toBe(TOKEN_MINT);
    expect(built.amount_requested).toBe("25");
    expect(built.creates_share_account).toBe(true);
    expect(built.last_valid_block_height).toBe("361");
    const persisted = await getDb(env)
      .prepare("SELECT movement_id FROM earn_wallet_transactions WHERE id = ?")
      .bind(built.id)
      .first<{ movement_id: string | null }>();
    expect(persisted?.movement_id).toBeNull();

    const decoded = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    // The owner is the fee payer and the only required signer, still unsigned.
    expect(Object.keys(decoded.signatures)).toEqual([ownerAddress]);
    expect(decoded.signatures[ownerAddress as keyof typeof decoded.signatures]).toBeNull();

    // Simulated with the owner paying its own fee — the shape it will sign.
    expect(simulateVaultPlan).toHaveBeenCalledWith(
      expect.objectContaining({ owner: ownerAddress, fee: { kind: "wallet-pays" } })
    );
    // The provider build was NOT asked to name a separate rent payer.
    expect(buildVaultDeposit.mock.calls[0][1]).not.toHaveProperty("rentPayer");
  });

  it("answers 501 when the provider has no vault-direct capability", async () => {
    resolveVaultDirectClient.mockReturnValue(null);
    await expect(buildWalletDepositTransaction(env, depositInput())).rejects.toThrowError(
      /direct vault deposits/
    );
  });

  it.each([
    [
      "missing_token_account",
      "This wallet has no USDC token account. Send USDC to the wallet and try again.",
    ],
    [
      "insufficient_balance",
      "This wallet doesn't have enough USDC. Deposit a smaller amount or add more USDC.",
    ],
  ])("preserves the direct provider funding refusal %s", async (kind, message) => {
    buildVaultDeposit.mockRejectedValueOnce(
      Object.assign(new Error("source unusable"), {
        code: "DEPOSIT_REFUSED",
        depositShortfall: { kind, mint: TOKEN_MINT },
      })
    );
    const details = { reason: "insufficient_token_balance", mint: TOKEN_MINT };
    const expected = kind === "missing_token_account" ? { ...details, cause: kind } : details;
    const result = buildWalletDepositTransaction(env, depositInput());
    await expect(result).rejects.toMatchObject({ code: "BAD_REQUEST", message });
    await expect(result).rejects.toHaveProperty("details", expected);
    expect(simulateVaultPlan).not.toHaveBeenCalled();
  });

  it("maps shared provider refusals to a caller-facing bad request", async () => {
    buildVaultDeposit.mockRejectedValue(
      new SdpVedaError("INVALID_AMOUNT", "Veda deposits require minSharesOut")
    );

    await expect(buildWalletDepositTransaction(env, depositInput())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Veda deposits require minSharesOut",
    });
  });

  it.each([
    ["SWAP_UNAVAILABLE", 503],
    ["SWAP_REFUSED", 400],
  ])("answers a deposit quote's %s with %i, as a build's", async (code, statusCode) => {
    // A quote-capable vault-direct client, so the deposit quotes before it builds.
    resolveVaultDirectClient.mockReturnValue({
      buildVaultDeposit,
      readVaultPositions: vi.fn(),
      sponsoredPrograms: vi.fn(() => []),
      quoteVaultDeposit: vi.fn(async () => {
        throw Object.assign(new Error("Jupiter can't route this swap right now."), { code });
      }),
    });
    await expect(
      buildWalletDepositTransaction(env, depositInput({ slippageBps: 50 }))
    ).rejects.toMatchObject({ statusCode });
    expect(buildVaultDeposit).not.toHaveBeenCalled();
  });

  it.each([
    ["kamino", "DEPOSIT_CAP_EXCEEDED", "deposit_limit_exceeded"],
    ["veda", "DEPOSIT_CAP_EXCEEDED", "deposit_limit_exceeded"],
    ["veda", "TELLER_PAUSED", "provider_refused"],
  ] as const)("maps a %s %s quote to %s before building", async (provider, code, reason) => {
    const message = "This vault cannot take the deposit right now.";
    resolveVaultDirectClient.mockReturnValue({
      buildVaultDeposit,
      readVaultPositions: vi.fn(),
      sponsoredPrograms: vi.fn(() => []),
      quoteVaultDeposit: async () => ({
        sharesOut: "0",
        shareDecimals: 6,
        blockingIssues: [{ code, message }],
      }),
    });
    await expect(
      buildWalletDepositTransaction(env, depositInput({ provider, slippageBps: 50 }))
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message,
      details: { reason },
    });
    expect(buildVaultDeposit).not.toHaveBeenCalled();
  });

  it("refuses a failed simulation before persisting anything", async () => {
    simulateVaultPlan.mockResolvedValue({
      ok: false,
      fault: "caller",
      error:
        "the wallet holds no SOL, so it cannot pay the network fee. Send SOL to the wallet and retry.",
      refusal: { reason: "insufficient_sol", payer: "owner" },
      raw: '"AccountNotFound"',
      logs: [],
    });
    await expect(buildWalletDepositTransaction(env, depositInput())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Vault deposit simulation failed: the wallet holds no SOL, so it cannot pay the network fee. Send SOL to the wallet and retry.",
      details: { simulation: '"AccountNotFound"', reason: "insufficient_sol", payer: "owner" },
    });
    const row = await getDb(env)
      .prepare("SELECT COUNT(*)::int AS builds FROM earn_wallet_transactions")
      .first<{ builds: number }>();
    expect(row?.builds).toBe(0);
  });

  it("keeps a vault's deposit minimum message concise", async () => {
    const error = "This deposit is below the vault minimum.";
    simulateVaultPlan.mockResolvedValue({
      ok: false,
      fault: "caller",
      standalone: true,
      error,
      logs: [],
    });
    await expect(buildWalletDepositTransaction(env, depositInput())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: error,
    });
  });

  it.each(["FTokenMinAmountOut", "SharesOutBelowMinimum"])(
    "names %s as slippage exceeded",
    async (marker) => {
      simulateVaultPlan.mockResolvedValue({
        ok: false,
        fault: "caller",
        error: "custom program error: 0x1771",
        logs: [`Program log: AnchorError. Error Code: ${marker}.`],
      });
      await expect(buildWalletDepositTransaction(env, depositInput())).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "slippage_exceeded" },
        message: "You’d receive less than your minimum. Refresh the quote.",
      });
    }
  );
});

describe("buildWalletWithdrawalTransaction", () => {
  it("marks a token shortfall for preparation to classify, in its balance words", async () => {
    simulateVaultPlan.mockResolvedValue({
      ok: false,
      error: "a token account does not hold enough tokens for this transaction.",
      fault: "caller",
      raw: '{"InstructionError":[1,{"Custom":1}]}',
      logs: ["Program log: Error: insufficient funds"],
    });
    const attempt = buildWalletWithdrawalTransaction(
      env,
      withdrawalInput("discovered", { positionId: null, strategyId: "strategy_ext_test" })
    );
    await expect(attempt).rejects.toBeInstanceOf(service.WithdrawalTokenShortfall);
    await expect(attempt).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Vault withdrawal simulation failed: a token account does not hold enough tokens for this transaction.",
      details: { simulation: '{"InstructionError":[1,{"Custom":1}]}' },
    });
  });

  it("gives a generic withdrawal refusal context without marking a token shortfall", async () => {
    simulateVaultPlan.mockResolvedValue({
      ok: false,
      error: "instruction at index 1 was rejected",
      fault: "caller",
      logs: [],
    });
    const attempt = buildWalletWithdrawalTransaction(
      env,
      withdrawalInput("discovered", { positionId: null, strategyId: "strategy_ext_test" })
    );
    await expect(attempt).rejects.not.toBeInstanceOf(service.WithdrawalTokenShortfall);
    await expect(attempt).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Vault withdrawal simulation failed: instruction at index 1 was rejected",
    });
  });
});

describe("buildWalletDepositTransaction (swap-funded)", () => {
  const SOURCE_MINT = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;

  function swapLeg(overrides: Record<string, unknown> = {}) {
    return {
      instructions: [
        {
          programAddress: MEMO_PROGRAM_ADDRESS,
          accounts: [],
          data: Buffer.from("swap-leg", "utf8").toString("base64"),
        },
      ],
      lookupTableAddresses: [],
      quotedAmount: "24.99",
      minOutAmount: "24.8",
      priceImpactPct: "0.0001",
      routeLabels: ["Whirlpool"],
      ...overrides,
    };
  }

  const enforcedCapEnv = { ...env, EARN_VOLUME_CAPS_ENFORCED: "true" };
  const riskMetadata = { tvlUsd: 248.01 };
  const compactSwapLimits = { maxAccounts: 24, maxBytes: 700 };

  function swapDepositInput(overrides: Partial<WalletDepositBuildInput> = {}) {
    return depositInput({
      swap: { sourceTokenMint: SOURCE_MINT, slippageBps: 50 },
      ...overrides,
    });
  }

  it.each(["wisdomtree", "plume"] as const)(
    "refuses swap funding for %s before starting provider work",
    async (provider) => {
      await expect(
        buildWalletDepositTransaction(env, swapDepositInput({ provider }))
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "swap_requires_atomic_deposit", depositTokenMint: TOKEN_MINT },
      });

      expect(resolveVaultDirectClient).not.toHaveBeenCalled();
      expect(fetchJupiterSwapLeg).not.toHaveBeenCalled();
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    }
  );

  it.each(["frozen", "different mint", "swap"])(
    "keeps a %s refusal separate from direct funding",
    async (caseName) => {
      fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
      const depositShortfall =
        caseName === "frozen"
          ? undefined
          : {
              kind: "insufficient_balance",
              mint: caseName === "swap" ? TOKEN_MINT : VAULT,
            };
      buildVaultDeposit.mockRejectedValueOnce(
        Object.assign(new Error("source unusable"), {
          code: "DEPOSIT_REFUSED",
          depositShortfall,
        })
      );
      const input = caseName === "swap" ? swapDepositInput() : depositInput();
      await expect(buildWalletDepositTransaction(env, input)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "provider_refused" },
      });
    }
  );

  it("refuses a swap floor over the vault cap before building or simulating the deposit", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());

    await expect(
      buildWalletDepositTransaction(
        enforcedCapEnv,
        swapDepositInput({
          exposureFigures: { ...depositInput().exposureFigures, risk_metadata: { tvlUsd: 247 } },
        })
      )
    ).rejects.toMatchObject({ code: "VAULT_EXPOSURE_CAP", details: { vaultAddress: VAULT } });

    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(1);
    expect(buildVaultDeposit).not.toHaveBeenCalled();
    expect(simulateVaultPlan).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("retries a route requiring an intermediate token account with compact limits", async () => {
    fetchJupiterSwapLeg
      .mockRejectedValueOnce(new JupiterIntermediateAtaRequiredError())
      .mockResolvedValueOnce(swapLeg());
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));

    const result = await buildWalletDepositTransaction(env, swapDepositInput());

    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
    expect(fetchJupiterSwapLeg.mock.calls[1]?.[2]).toMatchObject(compactSwapLimits);
    expect(buildVaultDeposit).toHaveBeenCalledTimes(1);
    expect(simulateVaultPlan).toHaveBeenCalledTimes(2);
    expect(simulateVaultPlan.mock.calls.map(([call]) => call.fundingMint)).toEqual([
      SOURCE_MINT,
      SOURCE_MINT,
    ]);
    expect(result.built.amount_requested).toBe("24.8");
    expect(await countRows("earn_wallet_transactions")).toBe(1);
  });

  it("refuses to prepare when both routes require an intermediate token account", async () => {
    fetchJupiterSwapLeg.mockRejectedValue(new JupiterIntermediateAtaRequiredError());

    await expect(buildWalletDepositTransaction(env, swapDepositInput())).rejects.toMatchObject({
      statusCode: 400,
      code: "BAD_REQUEST",
      details: { reason: "atomic_swap_route_unavailable", depositTokenMint: TOKEN_MINT },
      message: expect.stringContaining("Choose a different funding token"),
    });

    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
    expect(fetchJupiterSwapLeg.mock.calls[1]?.[2]).toMatchObject(compactSwapLimits);
    expect(buildVaultDeposit).not.toHaveBeenCalled();
    expect(simulateVaultPlan).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("suggests the strategy deposit token when Jupiter cannot find a route", async () => {
    fetchJupiterSwapLeg.mockRejectedValue(
      badRequest("Jupiter could not route this swap.", { reason: "swap_route_unavailable" })
    );

    await expect(buildWalletDepositTransaction(env, swapDepositInput())).rejects.toMatchObject({
      statusCode: 400,
      code: "BAD_REQUEST",
      details: { reason: "swap_route_unavailable" },
      message: expect.stringMatching(
        /You can also fund the wallet with the strategy's deposit token\.$/
      ),
    });

    expect(fetchJupiterSwapLeg).toHaveBeenCalledOnce();
    expect(buildVaultDeposit).not.toHaveBeenCalled();
    expect(simulateVaultPlan).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("gives a swap-funded refusal context and confirms no funds moved", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    simulateVaultPlan.mockResolvedValueOnce({
      ok: false,
      fault: "caller",
      error: "instruction at index 2 was rejected",
      logs: [],
    });
    await expect(buildWalletDepositTransaction(env, swapDepositInput())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Swap-funded deposit simulation failed: instruction at index 2 was rejected. No funds were swapped or deposited.",
    });
  });

  /** A swap whose price moved, as Mainnet simulates it: Jupiter logs 6001 as a bare number. */
  const movedPrice = {
    ok: false,
    fault: "caller",
    error: "instruction at index 2 was rejected: the program rejected it with error code 6001",
    raw: '{"InstructionError":["2",{"Custom":"6001"}]}',
  };
  const jupiterFailed = `Program ${JUPITER_AGGREGATOR_PROGRAM_ID} failed: custom program error: 0x1771`;

  it.each([1, 2])(
    "returns an actionable swap slippage refusal at simulation %s",
    async (simulationNumber) => {
      fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
      buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
      if (simulationNumber === 2) {
        simulateVaultPlan.mockImplementationOnce(async ({ plan }) => simulatedPlan(plan, 400_000n));
      }
      simulateVaultPlan.mockResolvedValueOnce({
        ...movedPrice,
        logs: [
          `Program ${JUPITER_AGGREGATOR_PROGRAM_ID} invoke [2]`,
          `Program ${JUPITER_AGGREGATOR_PROGRAM_ID} consumed 91 of 1316461 compute units`,
          `Program ${JUPITER_AGGREGATOR_PROGRAM_ID} success`,
          `Program ${JUPITER_AGGREGATOR_PROGRAM_ID} consumed 79528 of 1395512 compute units`,
          jupiterFailed,
        ],
      });

      await expect(buildWalletDepositTransaction(env, swapDepositInput())).rejects.toMatchObject({
        statusCode: 400,
        code: "BAD_REQUEST",
        details: { reason: "slippage_exceeded" },
        message: expect.stringMatching(
          /Request a fresh quote and try again\. No funds were swapped or deposited\.$/
        ),
      });

      expect(simulateVaultPlan).toHaveBeenCalledTimes(simulationNumber);
      expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(1);
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    }
  );

  it("doesn't call an exchange's own error 6001 a moved price", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    // The runtime repeats the exchange's code for Jupiter, which called it.
    simulateVaultPlan.mockResolvedValueOnce({
      ...movedPrice,
      logs: [
        "Program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc failed: custom program error: 0x1771",
        jupiterFailed,
      ],
    });

    await expect(buildWalletDepositTransaction(env, swapDepositInput())).rejects.toMatchObject({
      statusCode: 400,
      details: { simulation: movedPrice.raw },
      message: `Swap-funded deposit simulation failed: ${movedPrice.error}. No funds were swapped or deposited.`,
    });
  });

  it("prepends the swap, sizes the deposit to the floor, and pins a probed CU limit", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    simulateVaultPlan.mockImplementation(async ({ plan }) => simulatedPlan(plan, 400_000n));

    // At 10% of TVL the floor fits exactly, while the funding amount would exceed the cap.
    const result = await buildWalletDepositTransaction(
      enforcedCapEnv,
      swapDepositInput({
        exposureFigures: { ...depositInput().exposureFigures, risk_metadata: riskMetadata },
      })
    );

    // The provider built for the FLOOR, not the request's source amount.
    expect(buildVaultDeposit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount: "24.8" })
    );
    expect(fetchJupiterSwapLeg).toHaveBeenCalledWith(
      enforcedCapEnv,
      expect.anything(),
      expect.objectContaining({
        inputMint: SOURCE_MINT,
        outputMint: TOKEN_MINT,
        amount: "25",
        owner: ownerAddress,
        slippageBps: 50,
      })
    );

    // The persisted amount is the DEPOSIT amount in the deposit token, so the
    // row's denomination stays truthful.
    expect(result.built.amount_requested).toBe("24.8");
    expect(result.built.denomination).toBe(TOKEN_MINT);
    expect(result.swap?.minOutAmount).toBe("24.8");
    const unsigned = getTransactionDecoder().decode(
      getBase64Encoder().encode(result.built.unsigned_transaction)
    );
    expect(getCompiledTransactionMessageDecoder().decode(unsigned.messageBytes).version).toBe(0);

    // TWO simulations: a probe under the MAXIMUM compute-unit limit, then the
    // final plan under the buffered consumption — Jupiter's /build carries no
    // CU limit, so it is derived locally (see jupiter-swap.service.ts).
    expect(simulateVaultPlan).toHaveBeenCalledTimes(2);
    const probe = simulateVaultPlan.mock.calls[0]?.[0]?.plan;
    const probeCu = Buffer.from(probe.instructions[0].data, "base64");
    expect(probe.instructions[0].programAddress).toBe(
      "ComputeBudget111111111111111111111111111111"
    );
    expect(probeCu.readUInt32LE(1)).toBe(1_400_000);

    // Final (compiled) plan order: locally built CU limit — buffered 15% over
    // the probe's consumption — then swap leg, provider deposit, memo last.
    const simulated = simulateVaultPlan.mock.calls[1]?.[0]?.plan;
    const finalCu = Buffer.from(simulated.instructions[0].data, "base64");
    expect(finalCu.readUInt8(0)).toBe(2);
    expect(finalCu.readUInt32LE(1)).toBe(460_001);
    const datas = simulated.instructions
      .slice(1)
      .map((instruction: { data: string }) =>
        Buffer.from(instruction.data, "base64").toString("utf8")
      );
    expect(datas[0]).toBe("swap-leg");
    expect(datas[1]).toBe("provider-instruction");
    expect(datas[2]).toMatch(/^sdp:earn:strategy-deposit:/);
  });

  it("signs a v1 swap deposit with the limits its one probe simulation measured", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    const computeBudget = { computeUnitLimit: 61_000, loadedAccountsDataSizeLimit: 256_384 };
    simulateVaultPlan.mockImplementation(async ({ plan }) => {
      const simulated = simulatedPlan(plan, 50_000n);
      return { ...simulated, prepared: { ...simulated.prepared, version: 1, computeBudget } };
    });

    const result = await buildWalletDepositTransaction(
      env,
      swapDepositInput({ allowedTransactionVersion: 1 })
    );

    expect(simulateVaultPlan).toHaveBeenCalledOnce();
    expect(simulateVaultPlan.mock.calls[0]?.[0]).toMatchObject({ allowedVersion: 1 });
    const unsigned = getTransactionDecoder().decode(
      getBase64Encoder().encode(result.built.unsigned_transaction)
    );
    const message = decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(unsigned.messageBytes)
    );
    expect(message.version).toBe(1);
    expect(getTransactionMessageComputeUnitLimit(message)).toBe(61_000);
    expect(getTransactionMessageLoadedAccountsDataSizeLimit(message)).toBe(256_384);
  });

  const swapTable = getAddressDecoder().decode(new Uint8Array(32).fill(13));
  it("keeps the caller's fee and rent payer and adds the fallback table on the same route first", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    simulateVaultPlan.mockRejectedValueOnce(
      new VaultTransactionTooLargeError(1300, 1232, "caller-provided")
    );
    buildVaultDeposit.mockResolvedValue(
      depositPlan({
        accepted: { amount: "24.8" },
        lookupTableIfOversized: swapTable,
        instructions: [
          {
            ...providerInstruction(),
            accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
          },
        ],
      })
    );

    const result = await buildWalletDepositTransaction(env, {
      ...swapDepositInput(),
      feePayer: VAULT,
    });

    // The compact memo and fallback table fit on the full route, so Jupiter is asked once.
    const routing = { owner: ownerAddress, payer: VAULT, sponsored: false };
    expect(fetchJupiterSwapLeg.mock.calls.map(([, , request]) => request)).toMatchObject([routing]);
    expect(simulateVaultPlan.mock.calls.map(([request]) => request.plan.lookupTables)).toEqual([
      [],
      [swapTable],
      [swapTable],
    ]);
    expect(simulateVaultPlan.mock.calls.at(-1)?.[0].sponsoredSwapPrograms).toBeUndefined();
    const decoded = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(result.built.unsigned_transaction, "base64"))
    );
    expect(Object.keys(decoded.signatures)).toEqual([VAULT, ownerAddress]);
  });

  it("stops a refused sponsored swap before saving a build or retrying wallet-paid", async () => {
    const { input, feePayment } = await sponsoredDeposit();
    resolveVaultDirectClient.mockReturnValue({
      buildVaultDeposit,
      sponsoredPrograms: () => [MEMO_PROGRAM_ADDRESS],
    });
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    const refusal = badRequest("No supported sponsored swap route", {
      reason: "atomic_swap_route_unavailable",
      depositTokenMint: TOKEN_MINT,
    });
    simulateVaultPlan
      .mockImplementationOnce(async ({ plan }) => simulatedPlan(plan))
      .mockRejectedValueOnce(refusal);

    await expect(buildWalletDepositTransaction(env, swapDepositInput(input))).rejects.toBe(refusal);
    expect(simulateVaultPlan.mock.calls.at(-1)?.[0].sponsoredSwapPrograms).toEqual([
      MEMO_PROGRAM_ADDRESS,
    ]);
    expect(fetchJupiterSwapLeg).toHaveBeenCalledOnce();
    expect(feePayment.signAsFeePayer).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it.each([
    {
      source: "vault",
      tables: [swapTable],
      error: new VaultTransactionTooLargeError(1300, 1232, "sponsored"),
    },
    {
      source: "Jupiter",
      tables: [swapTable, VAULT],
      error: new SolanaError(SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES, {
        actualCount: 65,
        maxAllowed: 64,
      }),
    },
  ])(
    "keeps the sponsor and uses the fallback table from $source once on a compact swap",
    async ({ tables, error }) => {
      const { input, feePayment, sponsor } = await sponsoredDeposit();
      const sponsoredPrograms = vi.fn(() => [MEMO_PROGRAM_ADDRESS]);
      resolveVaultDirectClient.mockReturnValue({ buildVaultDeposit, sponsoredPrograms });
      fetchJupiterSwapLeg
        .mockResolvedValueOnce(swapLeg())
        .mockResolvedValueOnce(
          swapLeg({ lookupTableAddresses: tables, quotedAmount: "24.7", minOutAmount: "24.6" })
        );
      buildVaultDeposit.mockImplementation(async (_runtime, { amount }) =>
        depositPlan({
          accepted: { amount },
          lookupTableIfOversized: VAULT,
          instructions: [
            {
              ...providerInstruction(),
              accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
            },
          ],
        })
      );
      // The full request and its compact memo on the same route both overflow; only then is the
      // route narrowed.
      simulateVaultPlan.mockRejectedValueOnce(error).mockRejectedValueOnce(error);

      const { built, swap } = await buildWalletDepositTransaction(env, swapDepositInput(input));

      const routing = { owner: ownerAddress, payer: sponsor, sponsored: true };
      expect(fetchJupiterSwapLeg.mock.calls.map(([, , request]) => request)).toMatchObject([
        routing,
        { ...routing, ...compactSwapLimits },
      ]);
      expect(buildVaultDeposit.mock.calls.map(([, request]) => request)).toMatchObject([
        { amount: "24.8", rentPayer: sponsor },
        { amount: "24.8", rentPayer: sponsor },
        { amount: "24.6", rentPayer: sponsor },
      ]);
      expect(sponsoredPrograms).toHaveBeenCalledWith("devnet");
      expect(simulateVaultPlan.mock.calls[3]?.[0].swapProbe).toEqual({
        lookupTables: {},
        blockhash: BLOCKHASH,
        lastValidBlockHeight: 361n,
      });
      const compactPlan = { lookupTables: [swapTable, VAULT] };
      expect(simulateVaultPlan.mock.calls.map(([request]) => request)).toMatchObject([
        { fee: input.fee, plan: { lookupTables: [] } },
        { fee: input.fee, plan: { lookupTables: [VAULT] } },
        { fee: input.fee, plan: compactPlan },
        { fee: input.fee, plan: compactPlan, sponsoredSwapPrograms: [MEMO_PROGRAM_ADDRESS] },
      ]);
      expect(swap).toMatchObject({ quotedAmount: "24.7", minOutAmount: "24.6" });
      expect(built).toMatchObject({
        amount_requested: "24.6",
        fee_mode: "sponsored",
        fee_payer: sponsor,
        share_ata_rent_funder: sponsor,
      });
      const transaction = getTransactionDecoder().decode(
        getBase64Encoder().encode(built.unsigned_transaction)
      );
      expect(Object.keys(transaction.signatures)).toEqual([sponsor, ownerAddress]);
      expect(Object.values(transaction.signatures)).toEqual([null, null]);
      expect(feePayment.signAsFeePayer).not.toHaveBeenCalled();
      expect(await countRows("earn_wallet_transactions")).toBe(1);
      expect(await countRows("earn_movements")).toBe(0);
    }
  );

  it("retries an oversized route compactly while keeping the swap and deposit together", async () => {
    fetchJupiterSwapLeg
      .mockResolvedValueOnce(swapLeg())
      .mockResolvedValueOnce(swapLeg({ quotedAmount: "24.7", minOutAmount: "24.6" }));
    buildVaultDeposit.mockImplementation(async (_runtime, input) =>
      depositPlan({ accepted: { amount: input.amount }, lookupTableIfOversized: VAULT })
    );
    // The full request and its compact memo on the same route both overflow.
    simulateVaultPlan
      .mockImplementationOnce(async () => {
        throw new VaultTransactionTooLargeError(1_300, 1232, false);
      })
      .mockImplementationOnce(async () => {
        throw new VaultTransactionTooLargeError(1_250, 1232, false);
      });

    const result = await buildWalletDepositTransaction(env, swapDepositInput());

    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
    expect(fetchJupiterSwapLeg.mock.calls[1]?.[2]).toMatchObject(compactSwapLimits);
    expect(buildVaultDeposit.mock.calls.map(([, input]) => input.amount)).toEqual([
      "24.8",
      "24.8",
      "24.6",
    ]);
    expect(result.built.amount_requested).toBe("24.6");
    expect(result.swap?.minOutAmount).toBe("24.6");
    const prepared = simulateVaultPlan.mock.calls.at(-1)?.[0]?.plan;
    expect(prepared.lookupTables).toEqual([VAULT]);
    const instructionData = prepared.instructions.map((instruction: { data: string }) =>
      Buffer.from(instruction.data, "base64").toString("utf8")
    );
    expect(instructionData.slice(1, 3)).toEqual(["swap-leg", "provider-instruction"]);
    expect(instructionData.at(-1)).toMatch(/^sdp:e:sd:[A-Za-z0-9_-]{22}$/);
    expect(await countRows("earn_wallet_transactions")).toBe(1);
    expect(await countRows("earn_movements")).toBe(0);
  });

  it("checks the compact route's new swap floor against the vault cap", async () => {
    fetchJupiterSwapLeg
      .mockResolvedValueOnce(swapLeg())
      .mockResolvedValueOnce(swapLeg({ minOutAmount: "24.9" }));
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    simulateVaultPlan
      .mockImplementationOnce(async () => {
        throw new VaultTransactionTooLargeError(1_300, 1232, false);
      })
      .mockImplementationOnce(async () => {
        throw new VaultTransactionTooLargeError(1_250, 1232, false);
      });

    await expect(
      buildWalletDepositTransaction(
        enforcedCapEnv,
        swapDepositInput({
          exposureFigures: { ...depositInput().exposureFigures, risk_metadata: riskMetadata },
        })
      )
    ).rejects.toMatchObject({ code: "VAULT_EXPOSURE_CAP", details: { vaultAddress: VAULT } });

    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
    expect(fetchJupiterSwapLeg.mock.calls[1]?.[2]).toMatchObject(compactSwapLimits);
    expect(buildVaultDeposit).toHaveBeenCalledTimes(2);
    expect(simulateVaultPlan).toHaveBeenCalledTimes(2);
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("refuses an oversized composed transaction without persisting or exposing a standalone swap", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(swapLeg());
    // Both route widths overflow at final compilation, even though the swap
    // alone would fit. Preparation must never offer that partial action.
    buildVaultDeposit.mockResolvedValue(
      depositPlan({
        accepted: { amount: "24.8" },
        instructions: [
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [],
            data: Buffer.alloc(1300).toString("base64"),
          },
        ],
      })
    );

    await expect(buildWalletDepositTransaction(env, swapDepositInput())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "This swap and strategy deposit cannot fit in one Solana transaction. " +
        "Fund the wallet with the strategy's deposit token and retry.",
      details: {
        reason: "atomic_swap_deposit_too_large",
        depositTokenMint: TOKEN_MINT,
      },
    });

    // Every attempt includes the swap and deposit; there is no standalone build. The compact
    // memo reuses the full route, so Jupiter is asked twice for three attempts.
    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
    expect(fetchJupiterSwapLeg.mock.calls[1]?.[2]).toMatchObject(compactSwapLimits);
    const usedCompactMemo = simulateVaultPlan.mock.calls.some(([input]) =>
      input.plan.instructions.some((instruction: { data: string }) =>
        /^sdp:e:sd:[A-Za-z0-9_-]{22}$/.test(
          Buffer.from(instruction.data, "base64").toString("utf8")
        )
      )
    );
    expect(usedCompactMemo).toBe(true);

    expect(simulateVaultPlan).toHaveBeenCalledTimes(6);
    expect(await countRows("earn_wallet_transactions")).toBe(0);
    expect(await countRows("earn_movements")).toBe(0);
  });

  it("refuses an oversized composed probe before any partial transaction is persisted", async () => {
    fetchJupiterSwapLeg.mockResolvedValue(
      swapLeg({
        instructions: [
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
            data: Buffer.from("swap-leg", "utf8").toString("base64"),
          },
        ],
      })
    );
    buildVaultDeposit.mockResolvedValue(depositPlan({ accepted: { amount: "24.8" } }));
    simulateVaultPlan.mockImplementation(async () => {
      throw new VaultTransactionTooLargeError(2_056, 1232, "caller-provided");
    });

    await expect(
      buildWalletDepositTransaction(env, {
        ...swapDepositInput(),
        feePayer: VAULT,
      })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      details: { reason: "atomic_swap_deposit_too_large", depositTokenMint: TOKEN_MINT },
    });

    expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
    expect(simulateVaultPlan).toHaveBeenCalledTimes(3);
    expect(await countRows("earn_wallet_transactions")).toBe(0);
    expect(await countRows("earn_movements")).toBe(0);
  });
});

describe("buildWalletDepositTransaction (direct deposits)", () => {
  it.each([
    { feeMode: "wallet", feePayer: undefined },
    { feeMode: "partner", feePayer: SHARE_MINT },
  ])("fits a large direct deposit when the $feeMode pays", async ({ feeMode, feePayer }) => {
    // The owner-only transaction is 1,426 bytes even before its memo. A
    // compact memo alone cannot make this many reserve accounts fit.
    const accounts = Array.from({ length: 17 }, (_, index) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(index + 1))
    );
    buildVaultDeposit.mockResolvedValue(
      depositPlan({
        lookupTableIfOversized: VAULT,
        instructions: [
          {
            programAddress: "11111111111111111111111111111111",
            accounts: [
              { address: ownerAddress, role: AccountRole.READONLY_SIGNER },
              ...accounts.map((key) => ({ address: key, role: AccountRole.READONLY })),
            ],
            data: Buffer.alloc(692).toString("base64"),
          },
        ],
      })
    );
    simulateVaultPlan.mockImplementationOnce(async ({ plan }) => {
      expect(plan.lookupTables).toEqual([VAULT]);
      const simulation = simulatedPlan(plan);
      return {
        ...simulation,
        prepared: { ...simulation.prepared, lookupTables: { [VAULT]: accounts } },
      };
    });

    const built = await buildDepositRow(depositInput({ feePayer }));
    const bytes = Buffer.from(built.unsigned_transaction, "base64");
    const transaction = getTransactionDecoder().decode(bytes);
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (message.version !== 0) throw new Error("expected a v0 deposit");
    const digest = createHash("sha256").update(built.id).digest("base64url").slice(0, 22);
    expect(Buffer.from(message.instructions.at(-1)?.data ?? []).toString("utf8")).toBe(
      `sdp:e:sd:${digest}`
    );
    expect(Object.keys(transaction.signatures)).toEqual(
      feePayer === undefined ? [ownerAddress] : [feePayer, ownerAddress]
    );
    expect(bytes.length).toBe(feePayer === undefined ? 999 : 1095);
    expect(built.fee_mode).toBe(feeMode);
    expect(buildVaultDeposit).toHaveBeenCalledOnce();
    expect(simulateVaultPlan).toHaveBeenCalledOnce();
    expect(fetchJupiterSwapLeg).not.toHaveBeenCalled();
  });

  it("retries with a compact memo when the provider already requires the fallback table", async () => {
    const { input, feePayment } = await sponsoredDeposit();
    buildVaultDeposit.mockResolvedValue(
      depositPlan({
        lookupTables: [VAULT],
        lookupTableIfOversized: VAULT,
        instructions: [
          {
            ...providerInstruction(),
            accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
          },
        ],
      })
    );
    simulateVaultPlan.mockRejectedValueOnce(
      new VaultTransactionTooLargeError(1250, 1232, "sponsored")
    );

    const built = await buildDepositRow(input);

    expect(simulateVaultPlan.mock.calls.map(([{ plan }]) => plan.lookupTables)).toEqual([
      [VAULT],
      [VAULT],
    ]);
    const memos = simulateVaultPlan.mock.calls.map(([{ plan }]) =>
      Buffer.from(plan.instructions.at(-1).data, "base64").toString("utf8")
    );
    expect(memos).toEqual([
      `sdp:earn:strategy-deposit:${built.id}`,
      expect.stringMatching(/^sdp:e:sd:[A-Za-z0-9_-]{22}$/),
    ]);
    expect(built.fee_mode).toBe("sponsored");
    expect(feePayment.signAsFeePayer).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(1);
  });

  it("refuses a sponsored deposit that still overflows with the vault table without rebuilding", async () => {
    const { input, feePayment } = await sponsoredDeposit();
    buildVaultDeposit.mockResolvedValue(
      depositPlan({
        lookupTableIfOversized: VAULT,
        instructions: [{ ...providerInstruction(), data: Buffer.alloc(1300).toString("base64") }],
      })
    );
    simulateVaultPlan.mockRejectedValueOnce(
      new VaultTransactionTooLargeError(1500, 1232, "sponsored")
    );

    await expect(buildWalletDepositTransaction(env, input)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      details: { reason: "transaction_too_large" },
    });

    expect(simulateVaultPlan.mock.calls[0]?.[0].plan.lookupTables).toEqual([VAULT]);
    expect(buildVaultDeposit).toHaveBeenCalledTimes(1);
    expect(feePayment.signAsFeePayer).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("returns an actionable refusal when a direct plan cannot fit even with a compact memo", async () => {
    buildVaultDeposit.mockResolvedValue(
      depositPlan({
        instructions: [
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [],
            data: Buffer.alloc(1300).toString("base64"),
          },
        ],
      })
    );

    await expect(buildWalletDepositTransaction(env, depositInput())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "This vault deposit cannot fit in one Solana transaction, even with a compact request binding.",
      details: { reason: "transaction_too_large" },
    });
    expect(buildVaultDeposit).toHaveBeenCalledTimes(2);
    expect(fetchJupiterSwapLeg).not.toHaveBeenCalled();
  });
});

describe("prepared strategy deposit submission", () => {
  it("verifies the owner signature, records before broadcast, and claims the position", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    const requestId = crypto.randomUUID();

    const result = await submitPrepared(built, signed, requestId);

    expect(result.replayed).toBe(false);
    expect(result.movement.status).toBe("submitted");
    expect(result.movement.direction).toBe("deposit");
    expect(result.movement.owner_address).toBe(ownerAddress);
    expect(result.movement.custody_wallet_id).toBeNull();
    expect(result.movement.source_address).toBe(ownerAddress);
    expect(result.movement.destination_address).toBe(VAULT);
    expect(result.movement.denomination).toBe(TOKEN_MINT);
    expect(result.movement.request_id).toBe(requestId);
    // The owner funded its own share-account rent: recorded as the NULL funder
    // so the exit's refund defaults back to the owner.
    expect(result.movement.creates_share_account).toBe(true);
    expect(result.movement.share_ata_rent_funder).toBeNull();

    expect(result.position.owner_address).toBe(ownerAddress);
    expect(result.position.custody_wallet_id).toBeNull();
    expect(result.position.project_id).toBe(PROJECT);
    expect(result.position.activated_at).not.toBeNull();

    // The signed bytes that were broadcast are the recorded outbox bytes.
    expect(broadcastVaultTransaction).toHaveBeenCalledTimes(1);
    expect(Buffer.from(broadcastVaultTransaction.mock.calls[0][0].bytes).toString("base64")).toBe(
      result.movement.signed_transaction
    );

    // The build is consumed by exactly this movement.
    const consumed = await getDb(env)
      .prepare("SELECT movement_id FROM earn_wallet_transactions WHERE id = ?")
      .bind(built.id)
      .first<{ movement_id: string | null }>();
    expect(consumed?.movement_id).toBe(result.movement.id);
  });

  it("replays the original movement for the same key without re-broadcasting", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    const requestId = crypto.randomUUID();

    const first = await submitPrepared(built, signed, requestId);
    const replay = await submitPrepared(built, signed, requestId);

    expect(replay.replayed).toBe(true);
    expect(replay.movement.id).toBe(first.movement.id);
    expect(broadcastVaultTransaction).toHaveBeenCalledTimes(1);
  });

  it("rejects the same key used for a different build", async () => {
    const first = await buildDepositRow(depositInput());
    const second = await buildDepositRow(depositInput());
    const requestId = crypto.randomUUID();

    await submitPrepared(first, await signBuiltTransaction(first), requestId);
    await expect(
      submitPrepared(second, await signBuiltTransaction(second), requestId)
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("replays a consumed build with the same signed bytes under another delivery key", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);

    const first = await submitPrepared(built, signed, crypto.randomUUID());
    const replay = await submitPrepared(built, signed, crypto.randomUUID());
    expect(replay.replayed).toBe(true);
    expect(replay.movement.id).toBe(first.movement.id);
    expect(broadcastVaultTransaction).toHaveBeenCalledTimes(1);
    // One built transaction, one movement — the ledger holds no duplicate.
    const rows = await getDb(env)
      .prepare("SELECT COUNT(*)::int AS movements FROM earn_movements")
      .first<{ movements: number }>();
    expect(rows?.movements).toBe(1);
  });

  it("prevents one movement from consuming more than one built transaction", async () => {
    const first = await buildDepositRow(depositInput());
    const second = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      first,
      await signBuiltTransaction(first),
      crypto.randomUUID()
    );

    await expect(
      getDb(env)
        .prepare(
          `UPDATE earn_wallet_transactions
           SET movement_id = ?, consumed_at = sdp_iso_now()
           WHERE id = ?`
        )
        .bind(result.movement.id, second.id)
        .run()
    ).rejects.toThrow(/earn_wallet_transactions_movement_id_key/i);
  });

  it("rejects signed bytes whose message is not the built transaction", async () => {
    // Two builds of the SAME intent still differ by message: each carries its
    // own transaction id in the memo. Signing build B and submitting it as
    // build A is exactly the substitution the message comparison exists for.
    const built = await buildDepositRow(depositInput());
    const other = await buildDepositRow(depositInput());

    await expect(
      submitPrepared(built, await signBuiltTransaction(other), crypto.randomUUID())
    ).rejects.toMatchObject(invalidSignedTransaction);
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("rejects a submit with no owner signature", async () => {
    const built = await buildDepositRow(depositInput());
    await expect(
      submitPrepared(built, built.unsigned_transaction, crypto.randomUUID())
    ).rejects.toMatchObject(invalidSignedTransaction);
  });

  it("rejects a forged owner signature", async () => {
    const built = await buildDepositRow(depositInput());
    const transaction = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    const forged = {
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [ownerAddress]: new Uint8Array(64).fill(7),
      },
      // biome-ignore lint/suspicious/noExplicitAny: deliberately corrupting the branded signature map to prove verification rejects it.
    } as any;
    const bytes = Buffer.from(getTransactionEncoder().encode(forged)).toString("base64");

    await expect(submitPrepared(built, bytes, crypto.randomUUID())).rejects.toMatchObject(
      invalidSignedTransaction
    );
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("scopes the build to its exact project", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    await expectProjectScoped(
      (projectId) =>
        submitPrepared(built, signed, crypto.randomUUID(), { projectId }).catch((error: unknown) =>
          error instanceof Error && "code" in error ? error.code : error
        ),
      { own: projects.sandbox, other: projects.production },
      (result) => result === "NOT_FOUND"
    );
  });

  it("enforces the owner-address position's project claim in the database", async () => {
    const built = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );
    await getDb(env)
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(
        "org_ext_wallet_unclaimed",
        "Unclaimed Org",
        "ext-wallet-unclaimed",
        "enterprise",
        "active"
      )
      .run();
    const unclaimed = await seedDefaultProjects(getDb(env), {
      organizationId: "org_ext_wallet_unclaimed",
      createdBy: USER,
      members: [],
    });
    await expect(
      getDb(env)
        .prepare("UPDATE earn_movements SET project_id = ? WHERE id = ?")
        .bind(unclaimed.sandbox.id, result.movement.id)
        .run()
    ).rejects.toThrow(/earn_movements_external_wallet_claim_fkey/i);
  });

  it("preserves owner-address position and movement history after project deletion", async () => {
    const built = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );

    await getDb(env).prepare("DELETE FROM projects WHERE id = ?").bind(PROJECT).run();

    const movement = await getDb(env)
      .prepare("SELECT project_id FROM earn_movements WHERE id = ?")
      .bind(result.movement.id)
      .first<{ project_id: string | null }>();
    const position = await getDb(env)
      .prepare("SELECT project_id FROM earn_positions WHERE id = ?")
      .bind(result.position.id)
      .first<{ project_id: string | null }>();

    expect(movement?.project_id).toBeNull();
    expect(position?.project_id).toBeNull();
  });

  it("leaves the movement requested and reconcilable when broadcast fails", async () => {
    const log = vi.spyOn(getLogger(), "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    const outage = new Error("rpc unreachable");
    broadcastVaultTransaction.mockRejectedValue(outage);
    const built = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );

    expect(result.movement.status).toBe("requested");
    expect(result.movement.signature).not.toBeNull();
    expect(result.movement.signed_transaction).not.toBeNull();
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ error: outage }),
      expect.stringContaining("broadcast outcome unknown")
    );
  });

  it("warns with the matching Anchor error and keeps the signed deposit reconcilable", async () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    broadcastVaultTransaction.mockRejectedValue(
      sendTransactionPreflightError(6001, [
        "Program log: AnchorError occurred. Error Code: Other. Error Number: 6000. Error Message: Unrelated.",
        "Program log: AnchorError occurred. Error Code: SlippageExceeded. Error Number: 6001. Error Message: Slippage exceeded.",
      ])
    );
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    const { movement } = await submitPrepared(built, signed, crypto.randomUUID());

    expect(warn).toHaveBeenCalledWith(
      {
        movementId: movement.id,
        signature: movement.signature,
        rpcCode: -32002,
        causeCode: expect.any(Number),
        causeName: "InstructionError",
        instructionIndex: 0,
        programErrorCode: 6001,
        programErrorName: "SlippageExceeded",
      },
      expect.stringContaining("broadcast rejected at preflight")
    );
    expect(movement).toMatchObject({
      status: "requested",
      signed_transaction: signed,
      failure_reason: null,
    });
  });

  it("can confirm the recorded signature after preflight reports AlreadyProcessed", async () => {
    broadcastVaultTransaction.mockRejectedValue(
      getSolanaErrorFromJsonRpcError({
        code: SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
        message: "Transaction simulation failed",
        data: { err: "AlreadyProcessed", logs: [] },
      })
    );
    const built = await buildDepositRow(depositInput());
    const { movement } = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );
    expect(movement.status).toBe("requested");
    clusterRpc.respond("getSignatureStatuses", () =>
      signatureStatusesReplyAt(110, [
        { slot: 105, confirmations: 5, err: null, confirmationStatus: "confirmed" },
      ])
    );
    const observed = await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      reconcileEarnVaultMovementReadThrough(env, movement)
    );
    expect(observed).toMatchObject({
      status: "confirmed",
      signature: movement.signature,
      failure_reason: null,
    });
    expect(broadcastVaultTransaction).toHaveBeenCalledTimes(1);
  });

  it("records an expired signed build and leaves broadcast refusal reconcilable", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    clusterRpc.answer("getBlockHeight", 362);
    broadcastVaultTransaction.mockRejectedValue(preflightBlockhashNotFound());

    const result = await submitPrepared(built, signed, crypto.randomUUID());

    expect(result.movement.status).toBe("requested");
    expect(result.movement.signature).toBe(
      getSignatureFromTransaction(
        getTransactionDecoder().decode(Uint8Array.from(Buffer.from(signed, "base64")))
      )
    );
    expect(result.movement.signed_transaction).toBe(signed);
    expect(await countRows("earn_movements")).toBe(1);
    const row = await getDb(env)
      .prepare("SELECT movement_id FROM earn_wallet_transactions WHERE id = ?")
      .bind(built.id)
      .first<{ movement_id: string | null }>();
    expect(row?.movement_id).toBe(result.movement.id);
  });

  it("answers a replay from the ledger after the build's blockhash expired", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    const requestId = crypto.randomUUID();
    const first = await submitPrepared(built, signed, requestId);

    clusterRpc.answer("getBlockHeight", 10_000);
    const replay = await submitPrepared(built, signed, requestId);

    expect(replay.replayed).toBe(true);
    expect(replay.movement.id).toBe(first.movement.id);
    // A replay is a durable read; no chain call decides it.
    expect(clusterRpc.calls).toEqual([]);
  });

  it("audit: retains a signed deposit that finalized before its first expired-build submit", async () => {
    const built = await buildDepositRow(depositInput());
    const signed = await signBuiltTransaction(built);
    const signature = getSignatureFromTransaction(
      getTransactionDecoder().decode(Uint8Array.from(Buffer.from(signed, "base64")))
    );
    clusterRpc.answer("getBlockHeight", 362);
    // The owner broadcast these bytes independently while the build was valid.
    // This RPC boundary represents that transaction's later finalized receipt.
    clusterRpc.respond("getSignatureStatuses", () =>
      signatureStatusesReplyAt(400, [
        { slot: 350, confirmations: null, err: null, confirmationStatus: "finalized" },
      ])
    );

    await submitPrepared(built, signed, crypto.randomUUID()).catch(() => undefined);

    // Whatever HTTP outcome is chosen, preserve the actual signed intent so
    // accounting and retries can reconcile it instead of starting a new deposit.
    const recorded = await getDb(env)
      .prepare("SELECT signature FROM earn_movements WHERE signature = ?")
      .bind(signature)
      .first<{ signature: string }>();
    expect(recorded?.signature).toBe(signature);
  });

  it("does not refuse when the block height cannot be read", async () => {
    clusterRpc.respond("getBlockHeight", () => RPC_UNREACHABLE);
    const built = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );
    expect(result.movement.status).toBe("submitted");
  });

  it("leaves an expired-blockhash refusal reconcilable after an external broadcast", async () => {
    broadcastVaultTransaction.mockRejectedValue(preflightBlockhashNotFound());
    clusterRpc.answer("getBlockHeight", 361);
    const built = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );

    expect(result.replayed).toBe(false);
    expect(result.movement.status).toBe("requested");
    expect(result.movement.failure_reason).toBeNull();
    const persisted = await getDb(env)
      .prepare("SELECT status FROM earn_movements WHERE id = ?")
      .bind(result.movement.id)
      .first<{ status: string }>();
    expect(persisted?.status).toBe("requested");
  });

  it("keeps a preflight blockhash refusal reconcilable while the window is open", async () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    broadcastVaultTransaction.mockRejectedValue(preflightBlockhashNotFound());
    const built = await buildDepositRow(depositInput());
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );

    expect(result.movement.status).toBe("requested");
    expect(result.movement.failure_reason).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        causeCode: SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
        causeName: "BlockhashNotFound",
      }),
      expect.stringContaining("broadcast rejected at preflight")
    );
  });
});

describe("separate fee payer", () => {
  let partnerKeyPair: CryptoKeyPair;
  let partnerAddress: string;

  /**
   * A provider instruction that names the OWNER as a signer, the way every
   * real deposit/exit plan does (the owner's tokens move). This matters here
   * more than anywhere: with the partner in the fee-payer seat, the owner's
   * authorization comes ONLY from instruction-level signer roles.
   */
  function ownerSignerInstruction() {
    return {
      programAddress: MEMO_PROGRAM_ADDRESS,
      accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
      data: Buffer.from("provider-instruction", "utf8").toString("base64"),
    };
  }

  beforeEach(async () => {
    partnerKeyPair = await generateKeyPair();
    partnerAddress = await getAddressFromPublicKey(partnerKeyPair.publicKey);
    buildVaultDeposit.mockResolvedValue(depositPlan({ instructions: [ownerSignerInstruction()] }));
    buildVaultWithdrawal.mockResolvedValue(
      withdrawalPlan({ instructions: [ownerSignerInstruction()] })
    );
  });

  it.each([
    {
      scenario: "separate payer",
      overrides: { feePayer: MEMO_PROGRAM_ADDRESS },
      field: "feePayer",
    },
    {
      scenario: "implicit owner",
      overrides: { ownerAddress: MEMO_PROGRAM_ADDRESS },
      field: "source.ownerAddress",
    },
    {
      scenario: "owner named as payer",
      overrides: { ownerAddress: MEMO_PROGRAM_ADDRESS, feePayer: MEMO_PROGRAM_ADDRESS },
      field: "source.ownerAddress",
    },
  ])(
    "rejects a collision with the appended memo before sizing ($scenario)",
    async ({ overrides, field }) => {
      const input = depositInput(overrides);
      buildVaultDeposit.mockResolvedValue(
        depositPlan({
          instructions: [
            {
              ...providerInstruction(),
              programAddress: VAULT,
              accounts: [{ address: input.ownerAddress, role: AccountRole.READONLY_SIGNER }],
            },
          ],
          lookupTableIfOversized: VAULT,
        })
      );
      await expect(buildDepositRow(input)).rejects.toMatchObject({
        statusCode: 400,
        code: "BAD_REQUEST",
        message: expect.stringContaining(field),
      });
      expect(simulateVaultPlan).not.toHaveBeenCalled();
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    }
  );

  it("refuses a fee-payer build whose plan does not require the owner's signature", async () => {
    // Without the owner in the fee-payer seat, a plan that never names the
    // owner as a signer would move money on the partner's signature alone —
    // the compile-time signer assertion is what makes that unrepresentable.
    buildVaultDeposit.mockResolvedValue(depositPlan());
    await expect(buildDepositRow(depositInput({ feePayer: partnerAddress }))).rejects.toThrow(
      "must require exactly the fee-payer and owner signatures"
    );
  });

  it("binds both signer slots and rent to the sponsored build for an external owner", async () => {
    const { feePayment } = await sponsoredDeposit();
    const fee = { kind: "sponsored" as const, sponsor: address(partnerAddress), feePayment };
    const built = await buildDepositRow(depositInput({ fee }));
    expect(built).toMatchObject({
      custody_wallet_id: null,
      fee_mode: "sponsored",
      fee_payer: partnerAddress,
      share_ata_rent_funder: partnerAddress,
    });
    expect(simulateVaultPlan).toHaveBeenCalledWith(expect.objectContaining({ fee }));
    expect(buildVaultDeposit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rentPayer: partnerAddress })
    );
    const tx = getTransactionDecoder().decode(Buffer.from(built.unsigned_transaction, "base64"));
    expect(Object.keys(tx.signatures)).toEqual([partnerAddress, ownerAddress]);
    const partial = Buffer.from(
      getTransactionEncoder().encode(await partiallySignTransaction([ownerKeyPair], tx))
    ).toString("base64");
    await expect(service.verifySponsoredOwnerTransaction(built, partial)).resolves.toBe(partial);
    await expect(
      service.verifySponsoredOwnerTransaction({ ...built, fee_mode: "partner" }, partial)
    ).rejects.toThrow();
    await expect(service.verifySignedWalletTransaction(built, partial)).rejects.toThrow(
      "fee-payer signature"
    );
    expect(feePayment.signAsFeePayer).not.toHaveBeenCalled();
  });

  it("builds a two-signer transaction, funds rent from the partner, and records both facts", async () => {
    const built = await buildDepositRow(depositInput({ feePayer: partnerAddress }));

    expect(built.fee_payer).toBe(partnerAddress);
    // The plan creates the share account and the partner was its rent payer,
    // so the funder is recorded for the exit's refund.
    expect(built.share_ata_rent_funder).toBe(partnerAddress);

    // Slot order is the on-chain contract: fee payer at zero, owner beside it,
    // both unsigned.
    const decoded = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    expect(Object.keys(decoded.signatures)).toEqual([partnerAddress, ownerAddress]);
    expect(Object.values(decoded.signatures)).toEqual([null, null]);

    // The funds check ran against the partner wallet, and the provider was
    // asked to charge account rent to the same identity.
    expect(simulateVaultPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        fee: { kind: "caller-provided", feePayer: partnerAddress },
      })
    );
    expect(buildVaultDeposit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rentPayer: partnerAddress })
    );
  });

  it("retries an oversized partner-paid plan with a compact request binding", async () => {
    simulateVaultPlan.mockImplementation(async (input) => {
      const memo = Buffer.from(input.plan.instructions.at(-1)?.data ?? "", "base64").toString(
        "utf8"
      );
      if (memo.startsWith("sdp:earn:strategy-deposit:")) {
        throw new VaultTransactionTooLargeError(1_290, 1232, "caller-provided");
      }
      expect(memo).toMatch(/^sdp:e:sd:[A-Za-z0-9_-]{22}$/);
      return {
        ok: true,
        prepared: {
          plan: input.plan,
          lookupTables: {},
          blockhash: BLOCKHASH,
          lastValidBlockHeight: 361n,
        },
      };
    });

    const built = await buildDepositRow(depositInput({ feePayer: partnerAddress }));
    const decoded = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );

    expect(Object.keys(decoded.signatures)).toEqual([partnerAddress, ownerAddress]);
    expect(buildVaultDeposit).toHaveBeenCalledTimes(2);
    expect(simulateVaultPlan).toHaveBeenCalledTimes(2);
  });

  it("records no rent funder when the plan creates no account", async () => {
    buildVaultDeposit.mockResolvedValue(
      depositPlan({ createsShareAccount: false, instructions: [ownerSignerInstruction()] })
    );
    const built = await buildDepositRow(depositInput({ feePayer: partnerAddress }));
    expect(built.fee_payer).toBe(partnerAddress);
    expect(built.share_ata_rent_funder).toBeNull();
  });

  it("treats a fee payer equal to the owner as the default", async () => {
    const built = await buildDepositRow(depositInput({ feePayer: ownerAddress }));
    expect(built.fee_payer).toBeNull();
    expect(built.share_ata_rent_funder).toBeNull();
    const decoded = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    expect(Object.keys(decoded.signatures)).toEqual([ownerAddress]);
    expect(simulateVaultPlan).toHaveBeenCalledWith(
      expect.objectContaining({ fee: { kind: "wallet-pays" } })
    );
  });

  it("accepts a submit signed by both parties and records the fee payer's signature as the txid", async () => {
    const built = await buildDepositRow(depositInput({ feePayer: partnerAddress }));
    const transaction = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    const signed = await partiallySignTransaction([ownerKeyPair, partnerKeyPair], transaction);
    const signedBase64 = Buffer.from(getTransactionEncoder().encode(signed)).toString("base64");

    const result = await submitPrepared(built, signedBase64, crypto.randomUUID());

    expect(result.movement.status).toBe("submitted");
    // Slot zero is the partner's signature — the on-chain txid the ledger and
    // the reconciler poll by.
    expect(result.movement.signature).toBe(getSignatureFromTransaction(signed));
    expect(result.movement.creates_share_account).toBe(true);
    expect(result.movement.share_ata_rent_funder).toBe(partnerAddress);
    expect(broadcastVaultTransaction).toHaveBeenCalledTimes(1);

    // The projection carries the funder onto the position, where the exit
    // build reads it as `rentRefundTo`.
    const position = await getDb(env)
      .prepare("SELECT share_ata_rent_funder FROM earn_positions WHERE id = ?")
      .bind(result.position.id)
      .first<{ share_ata_rent_funder: string | null }>();
    expect(position?.share_ata_rent_funder).toBeNull();
  });

  it("rejects a submit the fee payer has not co-signed", async () => {
    const built = await buildDepositRow(depositInput({ feePayer: partnerAddress }));
    // Owner-only signature: the partner slot stays null.
    const ownerOnly = await signBuiltTransaction(built);

    await expect(submitPrepared(built, ownerOnly, crypto.randomUUID())).rejects.toMatchObject({
      ...invalidSignedTransaction,
      message: expect.stringContaining("fee-payer signature"),
    });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("rejects a forged fee-payer signature by name", async () => {
    const built = await buildDepositRow(depositInput({ feePayer: partnerAddress }));
    const transaction = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    const ownerSigned = await partiallySignTransaction([ownerKeyPair], transaction);
    const forged = {
      ...ownerSigned,
      signatures: {
        ...ownerSigned.signatures,
        [partnerAddress]: new Uint8Array(64).fill(9),
      },
      // biome-ignore lint/suspicious/noExplicitAny: deliberately corrupting the branded signature map to prove verification rejects it.
    } as any;
    const bytes = Buffer.from(getTransactionEncoder().encode(forged)).toString("base64");

    await expect(submitPrepared(built, bytes, crypto.randomUUID())).rejects.toMatchObject({
      ...invalidSignedTransaction,
      message: expect.stringContaining("invalid fee-payer signature"),
    });
    expect(broadcastVaultTransaction).not.toHaveBeenCalled();
  });

  it("builds the exit with the partner paying and refunds the recorded funder", async () => {
    const positionId = await seedWalletPosition();
    const built = await buildWalletWithdrawalTransaction(
      env,
      withdrawalInput(positionId, {
        feePayer: partnerAddress,
        // The deposit recorded the partner as the funder; the exit must refund
        // THAT address, independent of who pays this exit's fee.
        shareAtaRentFunder: partnerAddress,
      })
    );

    expect(built.fee_payer).toBe(partnerAddress);
    expect(buildVaultWithdrawal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rentPayer: partnerAddress, rentRefundTo: partnerAddress })
    );
    const decoded = getTransactionDecoder().decode(
      Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
    );
    expect(Object.keys(decoded.signatures)).toEqual([partnerAddress, ownerAddress]);
  });
});

describe("wallet withdrawals", () => {
  it("builds and submits the exit against the recorded position", async () => {
    const positionId = await seedWalletPosition();
    const built = await buildWalletWithdrawalTransaction(env, withdrawalInput(positionId));
    expect(built.direction).toBe("withdrawal");
    expect(built.position_id).toBe(positionId);
    expect(built.denomination).toBe(SHARE_MINT);
    expect(built.amount_requested).toBe("10");

    const result = await submitStrategyTransaction(env, {
      custodyWalletId: null,
      apiKeyId: null,
      organizationId: ORG,
      projectId: PROJECT,
      transactionId: built.id,
      signedTransaction: await signBuiltTransaction(built),
      requestId: crypto.randomUUID(),
      userId: USER,
    });

    expect(result.replayed).toBe(false);
    expect(result.movement.direction).toBe("withdrawal");
    expect(result.movement.status).toBe("submitted");
    expect(result.movement.position_id).toBe(positionId);
    expect(result.movement.denomination).toBe(SHARE_MINT);
    // The mirror image of the deposit: out of the instrument, back to the owner.
    expect(result.movement.source_address).toBe(VAULT);
    expect(result.movement.destination_address).toBe(ownerAddress);
    expect(result.movement.owner_address).toBe(ownerAddress);
    expect(result.movement.custody_wallet_id).toBeNull();
  });

  it("carries the caller's withdrawal floor through the shared provider plan", async () => {
    const positionId = await seedWalletPosition();
    buildVaultWithdrawal.mockResolvedValue(
      withdrawalPlan({ accepted: { shares: "10", minAmountOut: "9.5" } })
    );

    const built = await buildWalletWithdrawalTransaction(
      env,
      withdrawalInput(positionId, { minAmountOut: "9.5" })
    );

    expect(buildVaultWithdrawal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ shares: "10", minAmountOut: "9.5" })
    );
    expect(built.min_shares_out).toBe("9.5");
  });

  it("refuses a floor the provider's exit plan cannot enforce, persisting nothing", async () => {
    const positionId = await seedWalletPosition();
    // The default plan reports shares only, the way Kamino's kvault exit does.
    await expect(
      buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { minAmountOut: "9.5" }))
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("minAmountOut is not supported for kamino exits"),
    });
    expect(simulateVaultPlan).not.toHaveBeenCalled();
    expect(await countRows("earn_wallet_transactions")).toBe(0);
  });

  it("fails closed when the plan echoes a floor other than the one requested", async () => {
    const positionId = await seedWalletPosition();
    buildVaultWithdrawal.mockResolvedValue(
      withdrawalPlan({ accepted: { shares: "10", minAmountOut: "9.0" } })
    );
    await expect(
      buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { minAmountOut: "9.5" }))
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(simulateVaultPlan).not.toHaveBeenCalled();
  });

  it("retains an expired signed exit when broadcast cannot establish execution", async () => {
    const positionId = await seedWalletPosition();
    const built = await buildWalletWithdrawalTransaction(env, withdrawalInput(positionId));
    clusterRpc.answer("getBlockHeight", 362);

    broadcastVaultTransaction.mockRejectedValue(preflightBlockhashNotFound());
    const result = await submitStrategyTransaction(env, {
      custodyWalletId: null,
      apiKeyId: null,
      organizationId: ORG,
      projectId: PROJECT,
      transactionId: built.id,
      signedTransaction: await signBuiltTransaction(built),
      requestId: crypto.randomUUID(),
      userId: USER,
    });
    expect(result.movement.status).toBe("requested");
    expect(result.movement.signature).not.toBeNull();
    expect(await countRows("earn_movements")).toBe(1);
  });

  it("answers 501 when the provider cannot build an exit", async () => {
    resolveVaultWithdrawClient.mockReturnValue(null);
    const positionId = await seedWalletPosition();
    await expect(
      buildWalletWithdrawalTransaction(env, withdrawalInput(positionId))
    ).rejects.toThrowError(/vault withdrawals/);
  });

  it("maps shared withdrawal refusals to a caller-facing bad request", async () => {
    buildVaultWithdrawal.mockRejectedValue(
      new SdpVedaError("WITHDRAW_REFUSED", "The Veda vault is temporarily paused")
    );
    const positionId = await seedWalletPosition();

    await expect(
      buildWalletWithdrawalTransaction(env, withdrawalInput(positionId))
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The Veda vault is temporarily paused",
    });
  });

  /** The plan's Lighthouse instructions' data, in order. */
  function lighthouseChecks(plan: { instructions: { programAddress: string; data: string }[] }) {
    return plan.instructions
      .filter((instruction) => instruction.programAddress === LIGHTHOUSE_PROGRAM_ADDRESS)
      .map((instruction) => [...Buffer.from(instruction.data, "base64")]);
  }

  it("reads nothing and adds no balance check without a payout swap", async () => {
    const positionId = await seedWalletPosition();

    await buildWalletWithdrawalTransaction(env, withdrawalInput(positionId));

    const final = simulateVaultPlan.mock.calls.at(-1)?.[0]?.plan;
    expect(lighthouseChecks(final)).toEqual([]);
    expect(clusterRpc.calls.filter(({ method }) => method === "getMultipleAccounts")).toHaveLength(
      0
    );
  });

  describe("payout swap", () => {
    const PAYOUT_MINT = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;
    const payoutSwap = { mint: PAYOUT_MINT, inputAmount: "9.5", slippageBps: 2 };

    function payoutLeg(overrides: Record<string, unknown> = {}) {
      return {
        instructions: [
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts: [],
            data: Buffer.from("payout-swap-leg", "utf8").toString("base64"),
          },
        ],
        lookupTableAddresses: [],
        quotedAmount: "9.49",
        minOutAmount: "9.48",
        priceImpactPct: "0",
        routeLabels: ["Whirlpool"],
        slippageBps: 2,
        ...overrides,
      };
    }

    it("appends the swap after the exit, stores its input and stamps it on the movement", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
      simulateVaultPlan.mockImplementation(async ({ plan }) => simulatedPlan(plan, 300_000n));

      const built = await buildWalletWithdrawalTransaction(
        env,
        withdrawalInput(positionId, { payoutSwap })
      );

      // The swap spends the deposit token the exit pays, into the payout stablecoin.
      expect(fetchJupiterSwapLeg).toHaveBeenCalledWith(
        env,
        expect.anything(),
        expect.objectContaining({
          inputMint: TOKEN_MINT,
          outputMint: PAYOUT_MINT,
          amount: "9.5",
          owner: ownerAddress,
          sponsored: false,
          slippageBps: 2,
        })
      );
      // A probe at the maximum compute limit, then the final plan: limit, the owner's
      // deposit-token account and its balance snapshot, exit, swap, the delta check and the
      // snapshot's close, memo.
      expect(simulateVaultPlan).toHaveBeenCalledTimes(2);
      const final = simulateVaultPlan.mock.calls[1]?.[0]?.plan;
      expect(
        final.instructions.map(
          (instruction: { programAddress: string }) => instruction.programAddress
        )
      ).toEqual([
        "ComputeBudget111111111111111111111111111111",
        ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
        LIGHTHOUSE_PROGRAM_ADDRESS,
        expect.any(String),
        expect.any(String),
        LIGHTHOUSE_PROGRAM_ADDRESS,
        LIGHTHOUSE_PROGRAM_ADDRESS,
        expect.any(String),
      ]);
      const datas = final.instructions.map((instruction: { data: string }) =>
        Buffer.from(instruction.data, "base64").toString("utf8")
      );
      expect(datas[3]).toBe("provider-instruction");
      expect(datas[4]).toBe("payout-swap-leg");
      expect(datas[7]).toMatch(/^sdp:earn:strategy-withdrawal:/);

      // The ledger still counts the exit in shares; the swap's input rides beside it.
      expect(built.denomination).toBe(SHARE_MINT);
      expect(built.payout_swap_mint).toBe(PAYOUT_MINT);
      expect(built.payout_swap_input).toBe("9.5");
      expect(built.payoutSwap?.quotedAmount).toBe("9.49");

      const result = await submitPrepared(
        built,
        await signBuiltTransaction(built),
        crypto.randomUUID()
      );
      expect(result.movement.payout_swap_mint).toBe(PAYOUT_MINT);
      expect(
        await getDb(env).queryOne(
          "SELECT payout_swap_mint, payout_swap_input, payout_swap_settled FROM earn_movements"
        )
      ).toEqual({
        payout_swap_mint: PAYOUT_MINT,
        payout_swap_input: "9.5",
        payout_swap_settled: null,
      });
    });

    it("tries a compact memo on the same route before narrowing it, then refuses too_large", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
      simulateVaultPlan.mockImplementation(async () => {
        throw new VaultTransactionTooLargeError(1_300, 1232, false);
      });

      await expect(
        buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
      ).rejects.toMatchObject({ details: { cause: "too_large" } });

      // Full, then the compact memo on the full route (no new Jupiter call), then the narrowed
      // route: three builds, two route requests.
      expect(simulateVaultPlan).toHaveBeenCalledTimes(3);
      expect(fetchJupiterSwapLeg).toHaveBeenCalledTimes(2);
      expect(fetchJupiterSwapLeg.mock.calls[0]?.[2]).not.toHaveProperty("maxAccounts");
      expect(fetchJupiterSwapLeg.mock.calls[1]?.[2]).toMatchObject({
        maxAccounts: 24,
        maxBytes: 700,
      });
      const memos = simulateVaultPlan.mock.calls.map(([request]) =>
        Buffer.from(request.plan.instructions.at(-1).data, "base64").toString("utf8")
      );
      expect(memos[0]).toMatch(/^sdp:earn:strategy-withdrawal:/);
      expect(memos[1]).toMatch(/^sdp:e:sw:/);
      expect(memos[2]).toMatch(/^sdp:e:sw:/);
    });

    it("checks the balance change inside the transaction, with no read ahead of it", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
      simulateVaultPlan.mockImplementation(async ({ plan }) => simulatedPlan(plan, 300_000n));

      await buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }));

      // Nothing is read for the check: the transaction takes its own snapshot.
      expect(
        clusterRpc.calls.filter(({ method }) => method === "getMultipleAccounts")
      ).toHaveLength(0);
      const [tokenAccount] = await findAssociatedTokenPda({
        owner: address(ownerAddress),
        mint: address(TOKEN_MINT),
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      const [write, assertDelta, close] = lighthouseChecks(
        simulateVaultPlan.mock.calls[1]?.[0]?.plan
      );
      // MemoryWrite copies the amount (offset 64, 8 bytes); the delta check wants it not to fall;
      // the close shares the write's memory id and bump.
      expect(write?.slice(3)).toEqual([0, 0, 64, 0, 8, 0]);
      expect(assertDelta).toEqual([4, 4, 1, 0, 64, 6, ...new Array(16).fill(0), 4]);
      expect(close).toEqual([1, write?.[1], write?.[2]]);
      const plan = simulateVaultPlan.mock.calls[1]?.[0]?.plan;
      const snapshot = plan.instructions[2];
      expect(snapshot.accounts.at(-1)).toEqual({ address: tokenAccount, role: 0 });
      // The owner pays the snapshot's rent here (no sponsor), and gets it back from the close.
      expect(snapshot.accounts[2]).toEqual({ address: ownerAddress, role: 3 });
    });

    it.each([
      {
        scenario: "the balance check fails",
        logs: [
          `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} invoke [1]`,
          `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`,
          `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} invoke [1]`,
          `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: custom program error: 0x1900`,
        ],
      },
      {
        scenario: "the swap runs the account short",
        logs: [
          "Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]",
          "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]",
          "Program log: Error: insufficient funds",
        ],
      },
    ])("refuses a vault that pays under its quote when $scenario", async ({ logs }) => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
      simulateVaultPlan.mockResolvedValue({
        ok: false,
        fault: "caller",
        error: "custom program error",
        raw: '{"InstructionError":[3,{"Custom":6400}]}',
        logs,
      });

      await expect(
        buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "payout_swap_unavailable", cause: "short_payout" },
      });
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    });

    it("keeps a vault shortfall a route shortfall, swap or not", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
      simulateVaultPlan.mockResolvedValue({
        ok: false,
        fault: "caller",
        error: "a token account does not hold enough tokens for this transaction.",
        raw: '{"InstructionError":[1,{"Custom":1}]}',
        logs: [
          "Program KvauGMspG5k6rtzrqqn7WNh3oZdyKqLKwK2XWQ8FLjd invoke [1]",
          "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]",
          "Program log: Error: insufficient funds",
        ],
      });

      await expect(
        buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
      ).rejects.toBeInstanceOf(service.WithdrawalTokenShortfall);
    });

    it.each([
      { simulation: "probe", resolvedFirst: 0 },
      { simulation: "final", resolvedFirst: 1 },
    ])(
      "answers a sponsored route the $simulation simulation rejects with the withdrawal's refusal",
      async ({ resolvedFirst }) => {
        const positionId = await seedWalletPosition();
        fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
        const refusal = badRequest("No supported sponsored swap route", {
          reason: "atomic_swap_route_unavailable",
          depositTokenMint: TOKEN_MINT,
        });
        for (let call = 0; call < resolvedFirst; call += 1)
          simulateVaultPlan.mockImplementationOnce(async ({ plan }) =>
            simulatedPlan(plan, 300_000n)
          );
        simulateVaultPlan.mockRejectedValueOnce(refusal);

        await expect(
          buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          details: {
            reason: "payout_swap_unavailable",
            cause: "no_route",
            payoutMint: PAYOUT_MINT,
            depositTokenMint: TOKEN_MINT,
          },
        });
        expect(simulateVaultPlan).toHaveBeenCalledTimes(resolvedFirst + 1);
        expect(await countRows("earn_wallet_transactions")).toBe(0);
      }
    );

    it("refuses a swap Jupiter can't route, persisting nothing", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockRejectedValue(
        badRequest("Jupiter could not route this swap", { reason: "swap_route_unavailable" })
      );

      await expect(
        buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: {
          reason: "payout_swap_unavailable",
          cause: "no_route",
          payoutMint: PAYOUT_MINT,
          depositTokenMint: TOKEN_MINT,
        },
      });
      expect(buildVaultWithdrawal).not.toHaveBeenCalled();
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    });

    it("retries compactly, then refuses an exit and swap that can't share a transaction", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockResolvedValue(payoutLeg());
      simulateVaultPlan.mockRejectedValue(
        new VaultTransactionTooLargeError(1300, 1232, "caller-provided")
      );

      await expect(
        buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "payout_swap_unavailable", cause: "too_large" },
      });
      // The second route asks Jupiter for its compact width.
      expect(fetchJupiterSwapLeg.mock.calls.map(([, , request]) => request)).toMatchObject([
        { inputMint: TOKEN_MINT },
        { inputMint: TOKEN_MINT, maxAccounts: 24, maxBytes: 700 },
      ]);
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    });

    it("retries compactly when Jupiter needs an intermediate account on the first route", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg
        .mockRejectedValueOnce(new JupiterIntermediateAtaRequiredError())
        .mockResolvedValueOnce(payoutLeg());

      const built = await buildWalletWithdrawalTransaction(
        env,
        withdrawalInput(positionId, { payoutSwap })
      );

      expect(fetchJupiterSwapLeg.mock.calls.map(([, , request]) => request)).toMatchObject([
        { inputMint: TOKEN_MINT },
        { inputMint: TOKEN_MINT, maxAccounts: 24, maxBytes: 700 },
      ]);
      expect(built.payout_swap_input).toBe("9.5");
    });

    it("refuses as no route when the compact route needs an intermediate account too", async () => {
      const positionId = await seedWalletPosition();
      fetchJupiterSwapLeg.mockRejectedValue(new JupiterIntermediateAtaRequiredError());

      await expect(
        buildWalletWithdrawalTransaction(env, withdrawalInput(positionId, { payoutSwap }))
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "payout_swap_unavailable", cause: "no_route" },
      });
      expect(await countRows("earn_wallet_transactions")).toBe(0);
    });

    it("adds no swap when none is asked for", async () => {
      const positionId = await seedWalletPosition();
      const built = await buildWalletWithdrawalTransaction(env, withdrawalInput(positionId));
      expect(fetchJupiterSwapLeg).not.toHaveBeenCalled();
      expect(simulateVaultPlan).toHaveBeenCalledTimes(1);
      expect(built.payout_swap_mint).toBeNull();
      expect(built).not.toHaveProperty("payoutSwap");
    });
  });

  it("takes the movement direction from the prepared build", async () => {
    const positionId = await seedWalletPosition();
    const built = await buildWalletWithdrawalTransaction(env, withdrawalInput(positionId));
    const result = await submitPrepared(
      built,
      await signBuiltTransaction(built),
      crypto.randomUUID()
    );
    expect(result.movement.direction).toBe("withdrawal");
    expect(result.movement.position_id).toBe(positionId);
    expect(await getDb(env).queryOne("SELECT direction FROM earn_movements")).toEqual({
      direction: "withdrawal",
    });
  });
});
