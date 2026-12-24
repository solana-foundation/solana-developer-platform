import { AsyncLocalStorage } from "node:async_hooks";
import { SigningError } from "@sdp/custody/signing";
import type {
  EarnRuntimeContext,
  EarnVaultOwnerBatchProvider,
  EarnVaultOwnerPositionsInput,
} from "@sdp/earn/types";
import * as kaminoReceipts from "@sdp/kamino/deposit-receipt";
import { RpcUnavailableError } from "@sdp/rpc/errors";
import { currentMinimumRpcSlot, observeRpcRead, prepareRpcRead } from "@sdp/rpc/read-context";
import { currentClusterScope, runInClusterScope } from "@sdp/rpc/scope";
import * as solanaRpc from "@sdp/rpc/solana";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_LIVE_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS,
  type EarnVaultWithdrawalMechanism,
  type EarnVaultWithdrawalRequestStatus,
} from "@sdp/types/earn";
import { EARN_DEPOSIT_INELIGIBLE_MESSAGE } from "@sdp/types/earn-deposit-eligibility";
import * as earnShelf from "@sdp/types/earn-shelf";
import {
  EARN_WITHDRAWAL_ROUTES,
  type EarnWithdrawalRouteId,
} from "@sdp/types/earn-withdrawal-routes";
import type { MovementId } from "@sdp/types/movements";
import {
  OPERATION_NETWORK_FEE_KIND,
  type Operation,
  type OperationStatus,
  type OperationWithdrawalRequest,
  operationResponseSchema,
  operationSchema,
  operationsPageSchema,
  operationTermsSchema,
} from "@sdp/types/operations";
import {
  CONFIG_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
  STAKE_PROGRAM_ADDRESS,
} from "@sdp/types/well-known-programs";
import {
  CLUSTER_BY_SDP_ENVIRONMENT,
  SOL_MINT,
  WELL_KNOWN_TOKENS,
  wellKnownMint,
} from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createSignerFromKeyPair,
  createTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase58Decoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getSolanaErrorFromJsonRpcError,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { z } from "zod";
import { refreshEarnCustomerRoutes } from "@/cron/earn-customer-routes";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import {
  claimCustomerRoutes,
  reconcileCustomerRoutes,
} from "@/db/repositories/earn-customer-routes.repository";
import {
  claimDiscoveredStrategyPosition,
  createPostgresEarnMovementsRepository,
  generateEarnPositionId,
} from "@/db/repositories/earn-movements.repository";
import * as networkFees from "@/db/repositories/earn-network-fees.repository";
import {
  createPostgresEarnVaultWithdrawalRequestsRepository,
  generateEarnVaultWithdrawalRequestId,
  generateEarnWalletWithdrawalRequestTransactionId,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import * as walletTransactions from "@/db/repositories/earn-wallet-transactions.repository";
import {
  createPostgresEarnWalletTransactionsRepository,
  generateEarnWalletTransactionId,
} from "@/db/repositories/earn-wallet-transactions.repository";
import { createOperationsRepository } from "@/db/repositories/operations.repository";
import { SponsorshipBudgetRepository } from "@/db/repositories/sponsorship-budget.repository";
import { app } from "@/index";
import { AppError } from "@/lib/errors";
import { decideMovement, readMoneyAdmissionFacts } from "@/lib/money-admission";
import * as meteredQuota from "@/middleware/metered-quota";
import { RATE_LIMIT_WINDOW_MS } from "@/middleware/rate-limit";
import { earnPositionsResponseSchema } from "@/openapi/schemas/earn-core";
import { encodeDiscoveredEarnPositionLocator } from "@/routes/earn/core/discovered-position";
import * as admission from "@/routes/earn/handlers/admission";
import * as catalogue from "@/routes/earn/strategy-catalogue";
import * as moneyPathEvents from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import { parseBackofficeCommand, runBackofficeCommand } from "@/services/backoffice-ops";
import type { CustodyWalletRef } from "@/services/custody/signing/custody-runtime-target";
import { admissionCheck } from "@/services/custody/signing/signer-admission";
import * as depositEligibility from "@/services/earn/deposit-eligibility";
import * as swapRoutes from "@/services/earn/deposit-swap-routes";
import * as executionRegistry from "@/services/earn/execution-registry";
import { observeOwnerTransactions } from "@/services/earn/observe-owner-transactions";
import * as observationRpc from "@/services/earn/operation-observation-rpc";
import * as ownerReceipts from "@/services/earn/owner-transaction-receipt";
import * as partnerDepositLimits from "@/services/earn/partner-deposit-limits";
import * as strategyMint from "@/services/earn/strategy-mint";
import type {
  PlannedWithdrawalExit,
  PreparedStrategyWithdrawalChoice,
  StrategyWithdrawalPlan,
} from "@/services/earn/strategy-queued-operations.service";
import * as queuedOperations from "@/services/earn/strategy-queued-operations.service";
import * as vaultExecution from "@/services/earn/vault-execution.service";
import * as intentExecution from "@/services/earn/vault-intent-execution.service";
import * as queuedWithdraw from "@/services/earn/vault-queued-withdraw.service";
import { describeVaultSimulationError } from "@/services/earn/vault-simulation-error";
import type {
  WalletDepositBuildInput,
  WalletWithdrawalBuildInput,
} from "@/services/earn/vault-wallet.service";
import * as vaultWallet from "@/services/earn/vault-wallet.service";
import { reconcileEarnVaultMovements } from "@/services/jobs/reconcile-earn-vault-movements";
import * as operationsService from "@/services/operations.service";
import * as sponsorshipService from "@/services/sponsorship.service";
import { SponsorshipDisabledError } from "@/services/sponsorship-budget.service";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { clerkHeaders } from "@/test/helpers/clerk";
import { enableCorroboratingTestRpc, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import {
  spyOnCustodySigner,
  spyOnCustodyTransactionHandle,
} from "@/test/helpers/custody-runtime-targets";
import { keychainTestSigner } from "@/test/helpers/custody-signer";
import {
  type EarnAuthzTenant,
  type EarnTestApiKey,
  seedEarnApiKey,
  seedEarnAuthzTenant,
} from "@/test/helpers/earn";
import { adminDatabaseUrl, env } from "@/test/helpers/env";
import { expireIdempotencyKey } from "@/test/helpers/idempotency-records";
import { setOrganizationProviderOverrides } from "@/test/helpers/provider-overrides";
import { reconcileOperations } from "@/test/helpers/reconcile-operations";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores, seedRateLimit } from "@/test/mocks/kv";
import type { Env } from "@/types/env";

// Seeded rows stand in for confirmed figures: the metrics refresh coverage
// policy is swapped out so a covered row is not inserted awaiting_metrics.
vi.mock("@/services/earn/strategy-figure-freshness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/earn/strategy-figure-freshness")>()),
  isCoveredByMetricsRefresh: vi.fn(() => false),
}));

/**
 * Rewrite a stored intent as only a later revision could have written it. The immutability
 * trigger is off only inside this one transaction, on this worker's own database.
 */
async function storeLaterRevisionIntent(
  operationId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const client = new pg.Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE operations DISABLE TRIGGER operations_immutable_intent");
    await client.query("UPDATE operations SET intent = intent || $2::jsonb WHERE id = $1", [
      operationId,
      JSON.stringify(patch),
    ]);
    await client.query("ALTER TABLE operations ENABLE TRIGGER operations_immutable_intent");
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/** The replay step's row lookup misses, as when a same-key request commits its row just after. */
function missReplayStepLookup() {
  const actual = operationsService.createOperationsService;
  let missed = false;
  vi.spyOn(operationsService, "createOperationsService").mockImplementation((binding) => {
    const service = actual(binding);
    const find = service.repository.findByRequest;
    vi.spyOn(service.repository, "findByRequest").mockImplementation((...args) => {
      if (missed) return find(...args);
      missed = true;
      return Promise.resolve(null);
    });
    return service;
  });
}

/** Switches a test flips, beside the collaborators it replaces. */
interface FlowSwitches {
  withdrawalEnabled: boolean;
  withdrawalChoices: boolean;
  directWithdrawalAvailable: boolean;
}
const mocks: FlowSwitches &
  Record<
    | "build"
    | "withdrawBuild"
    | "quoteWithdrawal"
    | "readPositions"
    | "choiceReads"
    | "queuedBuild"
    | "cancelBuild"
    | "sign"
    | "transactionHandle"
    | "broadcast",
    Mock
  > = {
  build: vi.fn(),
  withdrawBuild: vi.fn(),
  quoteWithdrawal: vi.fn(),
  readPositions: vi.fn(),
  choiceReads: vi.fn(),
  queuedBuild: vi.fn(),
  cancelBuild: vi.fn(),
  withdrawalEnabled: false,
  withdrawalChoices: false,
  directWithdrawalAvailable: true,
  sign: vi.fn(),
  transactionHandle: vi.fn(),
  broadcast: vi.fn(),
};
// Captured before any spy replaces them, so a fake can fall back to the real behavior.
const actualResolveClient = executionRegistry.resolveEarnExecutionClient;
const actualPlanWithdrawal = queuedOperations.planStrategyWithdrawal;

/** A route's row, so stand-in choices carry the same names and settlement as real ones. */
function routeRow(id: EarnWithdrawalRouteId) {
  const route = EARN_WITHDRAWAL_ROUTES.find((row) => row.id === id);
  if (route === undefined) throw new Error(`Unknown withdrawal route ${id}`);
  return route;
}

const QUEUED_SCALE = { shareDecimals: 9, assetDecimals: 6 };

/** An open exit as the real planner reports it, named and settled by the route table. */
function openExit(id: EarnWithdrawalRouteId, kind: "direct" | "queued"): PlannedWithdrawalExit {
  const route = routeRow(id);
  const option = {
    id,
    label: route.label,
    settlement: route.settlement,
    estimatedSeconds: kind === "queued" ? 600 : null,
    amount: { mint: TOKEN, value: kind === "queued" ? "9.800001" : "9.9" },
    mechanism: id,
  };
  const terms = {
    mechanism: "solver_queue" as const,
    shares: "10",
    discountBps: 25,
    deadlineSeconds: 120,
  };
  const choice: PreparedStrategyWithdrawalChoice =
    kind === "queued"
      ? { id, kind, queued: { terms, scale: QUEUED_SCALE }, option, minimumRemainingShares: "1" }
      : { id, kind, option, providerFee: "0.001" };
  return { route, outcome: { status: "open", choice } };
}

/** The configured strategy's client, or a Kamino stand-in while a test enables withdrawals. */
function resolveFlowClient(...args: Parameters<typeof actualResolveClient>) {
  if (!mocks.withdrawalEnabled) return actualResolveClient(...args);
  const client = {
    provider: "kamino",
    buildVaultDeposit: vi.fn(),
    buildVaultWithdrawal: vi.fn(),
    readVaultPositions: mocks.readPositions,
    sponsoredPrograms: () => [],
    quoteVaultWithdrawal: mocks.quoteWithdrawal,
  };
  return client;
}

/** Withdrawal routes a test configures; anything else reads the real provider routes. */
function planFlowWithdrawal(
  ...args: Parameters<typeof actualPlanWithdrawal>
): Promise<StrategyWithdrawalPlan> {
  mocks.choiceReads(...args);
  if (!mocks.withdrawalChoices) return actualPlanWithdrawal(...args);
  const direct = openExit("direct", "direct");
  return Promise.resolve({
    provider: "kamino",
    exits: [
      mocks.directWithdrawalAvailable
        ? direct
        : {
            route: direct.route,
            outcome: { status: "closed", reason: "The vault isn't taking instant withdrawals" },
          },
      openExit("solver_queue", "queued"),
    ],
  });
}

/**
 * Real modules with spies on the boundaries this suite replaces: transaction builders, provider
 * routes and broadcasts, custody signers, deposit admission and the chain height.
 */
function spyOnFlowBoundaries() {
  vi.spyOn(vaultWallet, "buildWalletDepositTransaction").mockImplementation(mocks.build);
  vi.spyOn(vaultWallet, "buildWalletWithdrawalTransaction").mockImplementation(mocks.withdrawBuild);
  vi.mocked(vi.spyOn(executionRegistry, "resolveEarnExecutionClient"), {
    partial: true,
  }).mockImplementation(resolveFlowClient);
  vi.spyOn(vaultExecution, "broadcastVaultTransaction").mockImplementation(mocks.broadcast);
  vi.spyOn(queuedWithdraw, "buildWalletQueuedWithdrawalCancel").mockImplementation(
    mocks.cancelBuild
  );
  vi.spyOn(queuedOperations, "planStrategyWithdrawal").mockImplementation(planFlowWithdrawal);
  vi.mocked(vi.spyOn(queuedOperations, "prepareQueuedStrategyWithdrawal"), {
    partial: true,
    deep: true,
  }).mockImplementation(mocks.queuedBuild);
  spyOnCustodySigner().mockImplementation(mocks.sign);
  spyOnCustodyTransactionHandle().mockImplementation(mocks.transactionHandle);
  vi.spyOn(admission, "assertVaultDepositAdmissible").mockResolvedValue("kamino");
  vi.spyOn(admission, "assertRecordedStrategyDepositAdmitted").mockResolvedValue(undefined);
  vi.spyOn(catalogue, "isStrategyRowOnShelf").mockReturnValue(true);
  vi.spyOn(intentExecution, "readConfirmedBlockHeight").mockResolvedValue(50n);
}
const TOKEN = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const SHARE = SOL_MINT;
const VAULT = "7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx";
let tenant: EarnAuthzTenant;
let apiKey: EarnTestApiKey;
let strategyId: string;
let owner: string;
let keyPair: CryptoKeyPair;
let unsigned: string;
let signed: string;
let requestEnv: Env = env;

async function transaction(
  message: string,
  recentBlockhash = "11111111111111111111111111111111",
  payer = owner
) {
  const compiled = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (value) => setTransactionMessageFeePayer(address(payer), value),
      (value) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash(recentBlockhash), lastValidBlockHeight: 100n },
          value
        ),
      (value) =>
        appendTransactionMessageInstruction(
          {
            programAddress: MEMO_PROGRAM_ADDRESS,
            accounts:
              payer === owner
                ? []
                : [{ address: address(owner), role: AccountRole.READONLY_SIGNER }],
            data: new TextEncoder().encode(message),
          },
          value
        )
    )
  );
  const authorized = await partiallySignTransaction([keyPair], compiled);
  return {
    unsigned: Buffer.from(getTransactionEncoder().encode(compiled)).toString("base64"),
    signed: Buffer.from(getTransactionEncoder().encode(authorized)).toString("base64"),
  };
}

async function seedOperationScope(environment: SdpEnvironment) {
  const tag = `core_operation_flow_${environment}`;
  tenant = await seedEarnAuthzTenant(env, tag, { environment });
  apiKey = await seedEarnApiKey(env, tenant, {
    id: tag,
    grants: ["earn.read", "earn.execute", "earn.manage"],
    environment,
  });
  await seedDepositStrategy(environment, "kamino");
}

async function seedDepositStrategy(environment: SdpEnvironment, provider: "kamino" | "veda") {
  const strategy = await createPostgresEarnRepository(getDb(env)).upsertStrategy({
    observedAt: new Date().toISOString(),
    provider,
    providerReference: VAULT,
    name: "Test strategy",
    sourceKind: "defi",
    underlyingSource: null,
    depositMints: [TOKEN],
    shareMint: SHARE,
    apyType: "variable",
    currentApy: "0.04",
    liquidityTerm: "instant",
    redemptionDelayDays: null,
    riskMetadata: {},
    status: "active",
    hostCluster: CLUSTER_BY_SDP_ENVIRONMENT[environment],
    environment,
  });
  if (strategy === null) throw new Error("Strategy fixture was not created");
  strategyId = strategy.id;
}

const clusterRpc = installClusterRpcStub();

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  requestEnv = env;
  await seedTestDatabase(env);
  await clearKVStores(env);
  vi.resetAllMocks();
  spyOnFlowBoundaries();
  clusterRpc.answer("getFeeForMessage", { context: { slot: 40 }, value: 5_001 });
  // Chain observations are this suite's boundary: nothing is seen landing or expiring.
  vi.spyOn(observationRpc, "createOperationObservationRpc").mockReturnValue({
    confirmedHeight: async () => 50n,
    hasSignature: async () => false,
    unsentVerdict: async () => "pending",
  });
  mocks.withdrawalEnabled = false;
  mocks.withdrawalChoices = false;
  mocks.directWithdrawalAvailable = true;
  mocks.readPositions.mockResolvedValue([]);
  mocks.quoteWithdrawal.mockResolvedValue({
    assetsOut: "9.9",
    assetDecimals: 6,
    blockingIssues: [],
  });
  await seedOperationScope("sandbox");
  keyPair = await generateKeyPair();
  owner = await getAddressFromPublicKey(keyPair.publicKey);
  const bytes = await transaction("reviewed strategy deposit");
  unsigned = bytes.unsigned;
  signed = bytes.signed;
  mocks.broadcast.mockResolvedValue(undefined);
  mocks.build.mockImplementation(async (binding: Env, input: WalletDepositBuildInput) => {
    const swap = input.swap && {
      instructions: [],
      lookupTableAddresses: [],
      quotedAmount: "9.99",
      minOutAmount: "9.98",
      priceImpactPct: "0",
      routeLabels: [],
    };
    return {
      kind: "built",
      quote:
        swap || input.fee?.kind === "provider-executed"
          ? {
              sharesOut: "9.2",
              providerFee: "0.000004",
              shareDecimals: 6,
              blockingIssues: [],
            }
          : undefined,
      swap,
      built: await createPostgresEarnWalletTransactionsRepository(getDb(binding)).create({
        id: generateEarnWalletTransactionId(),
        organizationId: input.organizationId,
        projectId: input.projectId,
        environment: currentClusterScope().environment,
        provider: input.provider,
        custodyWalletId: input.custodyWalletId,
        feeMode: input.fee?.kind === "sponsored" ? "sponsored" : "wallet",
        feePayer: input.fee?.kind === "sponsored" ? input.fee.sponsor : null,
        strategyId: input.strategyId,
        direction: "deposit",
        ownerAddress: input.ownerAddress,
        vaultAddress: input.providerReference,
        tokenMint: input.tokenMint,
        shareMint: input.shareMint,
        label: input.label,
        denomination: input.tokenMint,
        amountRequested: swap?.minOutAmount ?? input.amount,
        minSharesOut: "1",
        createsShareAccount: false,
        unsignedTransaction: unsigned,
        lastValidBlockHeight: "100",
        createdBy: input.userId,
        initiatedByKeyId: input.apiKeyId,
      }),
    };
  });
  mocks.withdrawBuild.mockImplementation(async (binding: Env, input: WalletWithdrawalBuildInput) =>
    createPostgresEarnWalletTransactionsRepository(getDb(binding)).create({
      id: generateEarnWalletTransactionId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      environment: currentClusterScope().environment,
      provider: input.provider,
      direction: "withdrawal",
      strategyId: input.strategyId,
      positionId: input.positionId,
      custodyWalletId: input.custodyWalletId,
      feeMode: input.fee?.kind === "sponsored" ? "sponsored" : "wallet",
      feePayer: input.fee?.kind === "sponsored" ? input.fee.sponsor : null,
      ownerAddress: input.ownerAddress,
      vaultAddress: input.vaultAddress,
      tokenMint: input.tokenMint,
      shareMint: input.shareMint,
      label: input.label,
      denomination: input.shareMint,
      amountRequested: input.shares,
      createsShareAccount: false,
      unsignedTransaction: unsigned,
      lastValidBlockHeight: "100",
      createdBy: input.userId,
      initiatedByKeyId: input.apiKeyId,
    })
  );
});

function request(
  path: string,
  method = "GET",
  body?: unknown,
  idempotencyKey?: string,
  authKey = apiKey
) {
  return app.request(
    `/v1/${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${authKey.raw}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    requestEnv
  );
}

async function readOperation(response: Response): Promise<Operation> {
  const body: unknown = await response.json();
  return z.object({ data: operationResponseSchema }).parse(body).data.operation;
}

const depositBody = (value: string) => ({
  strategyId,
  source: { ownerAddress: owner },
  amount: { mint: TOKEN, value },
});

const invalidTokenAmounts = [
  ["1.0000001", "USDC supports up to 6 decimal places."],
  [`0.${"0".repeat(99)}1`, "USDC supports up to 6 decimal places."],
  ["18446744073709.551616", "This amount is too large for USDC."],
  ["9".repeat(80), "This amount is too large for USDC."],
] as const;

async function prepare(key = "prepare-one") {
  const response = await request("earn/deposit", "POST", depositBody("10"), key);
  expect(response.status, await response.clone().text()).toBe(202);
  return readOperation(response);
}

const action = (operation: Operation, signedTransaction = signed) => ({
  actionId: operation.actionId,
  version: operation.version,
  signedTransaction,
});

async function unfinishedCounts() {
  return getDb(env).queryOne<{ movements: number; positions: number }>(
    "SELECT (SELECT count(*) FROM earn_movements) AS movements, (SELECT count(*) FROM earn_positions) AS positions"
  );
}

async function seedOperationCustodyWallet(tag: string, environment: SdpEnvironment = "sandbox") {
  const walletId = `cwlt_${tag}`;
  if (environment === "production") {
    await seedUnreadPrivyWallet(getDb(env), {
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      createdBy: tenant.user.id,
      custodyWalletId: walletId,
      walletId: `privy_${tag}`,
      publicKey: owner,
    });
    return walletId;
  }
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: tenant.org.id,
    projectId: tenant.project.id,
    provider: "privy",
    id: walletId,
    walletId: `privy_${tag}`,
    publicKey: owner,
  });
  return walletId;
}

/** Seed a real shelf entry at the requested TVL. */
async function seedMainnetTvl(tvlUsd: number) {
  await seedOperationScope("production");
  const entry = earnShelf
    .earnShelfEntries("mainnet-beta")
    .find(({ provider }) => provider === "kamino");
  if (entry === undefined) throw new Error("Expected a mainnet Kamino shelf entry");
  await getDb(env).execute(
    "UPDATE earn_strategies SET provider_reference = ?, risk_metadata = ?::jsonb WHERE id = ?",
    [entry.providerReference, JSON.stringify({ tvlUsd }), strategyId]
  );
  return entry.providerReference;
}

async function seedAdmittedMainnetStrategy() {
  const reference = await seedMainnetTvl(10_000_000);
  // An undeclared jurisdiction would independently block the worker.
  await getDb(env).execute(
    `UPDATE organizations
        SET jurisdiction_country_code = 'AE', terms_accepted_version = 'test',
            mainnet_requested_at = sdp_iso_now(), mainnet_requested_by_user_id = ?
      WHERE id = ?`,
    [tenant.user.id, tenant.org.id]
  );
  vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
  vi.mocked(admission.assertVaultDepositAdmissible).mockRestore();
  vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
  return reference;
}

function changeStrategyPause(operation: "pause" | "resume") {
  const command = parseBackofficeCommand([
    "earn-strategy",
    operation,
    "--scope",
    strategyId,
    "--environment",
    "production",
    "--operator",
    "github:oncall",
    "--reason",
    "Stage drill",
    "--run-id",
    ...(operation === "pause" ? ["100"] : ["101", "--pause-run-id", "100"]),
  ]);
  return runWithSystemDatabaseIdentity("script:backoffice-ops", () =>
    runBackofficeCommand(env, command)
  );
}

async function updateMainnetTvl(tvlUsd: number) {
  const repo = createPostgresEarnRepository(getDb(env));
  const strategy = await repo.getStrategyById(strategyId);
  if (strategy === null) throw new Error("Expected the mainnet strategy fixture");
  await repo.updateStrategyMetrics({
    observedAt: new Date().toISOString(),
    confirmableStrategyId: null,
    provider: "kamino",
    providerReference: strategy.provider_reference,
    environment: "production",
    currentApy: "0.04",
    riskMetadata: { tvlUsd },
  });
}

/**
 * A catalogue pass whose provider read started at `observedAt` and whose write
 * lands now: the slow-response case. It reports the strategy as it was when
 * the read started.
 */
async function lateCatalogueWrite(observedAt: string, tvlUsd: number) {
  const repo = createPostgresEarnRepository(getDb(env));
  const strategy = await repo.getStrategyById(strategyId);
  if (strategy === null) throw new Error("Expected the mainnet strategy fixture");
  await repo.upsertStrategies([
    {
      provider: "kamino",
      providerReference: strategy.provider_reference,
      name: strategy.name,
      sourceKind: strategy.source_kind,
      underlyingSource: strategy.underlying_source,
      depositMints: strategy.deposit_mints,
      shareMint: strategy.share_mint,
      apyType: strategy.apy_type,
      currentApy: "0.05",
      liquidityTerm: strategy.liquidity_term,
      redemptionDelayDays: strategy.redemption_delay_days,
      riskMetadata: { tvlUsd },
      status: "active",
      hostCluster: strategy.host_cluster,
      environment: "production",
      observedAt,
    },
  ]);
}

/** Catalogue read starts, metrics drop TVL below the floor, the catalogue write lands. */
async function interleaveLateCatalogueAboveFloor() {
  const catalogueReadStartedAt = new Date(Date.now() - 1_000).toISOString();
  await updateMainnetTvl(9_999_999.99);
  await lateCatalogueWrite(catalogueReadStartedAt, 50_000_000);
  const row = await createPostgresEarnRepository(getDb(env)).getStrategyById(strategyId);
  expect(row?.risk_metadata.tvlUsd).toBe(9_999_999.99);
}

describe("Earn customer balances", () => {
  const summaryQuery =
    "earn/positions?sourceType=address&includeSummary=true&includeOwnerAddresses=true&includePositions=true";
  const customers = `${summaryQuery}&includeCustomerRoutes=true`;
  const dashboard = (path = customers, auth = tenant) =>
    app.request(`/v1/${path}`, { headers: clerkHeaders(auth.token, auth.project.id) }, requestEnv);
  const routes = () =>
    getDb(env).queryMany("SELECT owner_address, strategy_id, status FROM earn_customer_routes");
  let balance = "1100";
  let shares: string | undefined;
  let slot = 150;
  beforeEach(() => {
    balance = "1100";
    shares = undefined;
    slot = 150;
    // Owner receipts settle money, so two providers must agree on each one.
    enableCorroboratingTestRpc();
    clusterRpc.answer("getEpochInfo", { blockHeight: 101, absoluteSlot: 150 });
    clusterRpc.answer("getBlockTime", Math.floor(Date.now() / 1000));
    vi.mocked(vi.spyOn(executionRegistry, "resolveVaultDirectClient"), {
      partial: true,
    }).mockReturnValue({ readVaultPositions: mocks.readPositions });
    mocks.readPositions.mockImplementation(async () => {
      const read = prepareRpcRead({
        method: "getMultipleAccounts",
        params: [[owner], { commitment: "confirmed" }],
      });
      if (currentMinimumRpcSlot() !== undefined)
        expect(read).toMatchObject({
          params: [[owner], { commitment: "finalized", minContextSlot: 150 }],
        });
      observeRpcRead(read, { result: { context: { slot } } });
      return [
        {
          owner,
          providerReference: VAULT,
          tokenMint: TOKEN,
          shareMint: SHARE,
          cluster: "devnet",
          shares: shares ?? balance,
          withdrawableShares: shares ?? balance,
          tokenValue: balance,
        },
      ];
    });
  });
  async function refresh(blockHeight = 101) {
    await getDb(env).execute("UPDATE earn_customer_routes SET next_check_at = now()");
    clusterRpc.answer("getEpochInfo", { blockHeight, absoluteSlot: 150 });
    return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      refreshEarnCustomerRoutes(env)
    );
  }

  const observe = () =>
    runWithSystemDatabaseIdentity("cron:observe-earn-owner-transactions", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
        observeOwnerTransactions(env)
      )
    );

  const recordedFees = () =>
    getDb(env).queryMany(
      `SELECT attempt.operation_id, fee.owner_address, fee.fee_mode, fee.fee_payer, fee.lamports
         FROM operation_attempt_network_fees fee
         JOIN operation_attempts attempt ON attempt.id = fee.attempt_id`
    );

  const sampleSignature = (index: number) =>
    getBase58Decoder().decode(new Uint8Array(64).fill(index));

  async function externalDeposit(compact: boolean) {
    const build = generateEarnWalletTransactionId();
    vi.spyOn(walletTransactions, "generateEarnWalletTransactionId").mockReturnValueOnce(build);
    const memo = vaultExecution.vaultRequestMemo("strategy-deposit", build, compact);
    const original = await transaction(memo);
    unsigned = original.unsigned;
    signed = original.signed;
    const operation = await prepare(build);
    const landed = compact ? await transaction(memo, VAULT) : original;
    const signature = getSignatureFromTransaction(
      getTransactionDecoder().decode(Buffer.from(landed.signed, "base64"))
    );
    const entry = {
      signature,
      slot: 112,
      err: null,
      blockTime: null,
      confirmationStatus: "finalized",
      memo: `[${memo.length}] ${memo}`,
    };
    const shares = (amount: string) => ({
      accountIndex: 1,
      mint: SHARE,
      owner,
      uiTokenAmount: { amount, decimals: 9 },
    });
    const receipt = {
      slot: entry.slot,
      meta: {
        err: null,
        fee: 5_000,
        preBalances: [1_000_000_000, 2_039_280],
        postBalances: [999_995_000, 2_039_280],
        preTokenBalances: [shares("0")],
        postTokenBalances: [shares("9000000000")],
        innerInstructions: [],
      },
      transaction: {
        signatures: [signature],
        message: {
          recentBlockhash: compact ? VAULT : "11111111111111111111111111111111",
          accountKeys: [
            { pubkey: owner, signer: true, writable: true },
            { pubkey: SHARE, signer: false, writable: true },
          ],
          instructions: [{ programId: MEMO_PROGRAM_ADDRESS, parsed: memo }],
        },
      },
    };
    vi.spyOn(kaminoReceipts, "parseKaminoDepositReceipt").mockReturnValue({
      amount: "9.75",
      sharesOut: "9",
    });
    clusterRpc.answer("getSignaturesForAddress", [entry]);
    clusterRpc.answer("getTransaction", receipt);
    return { operation, entry, receipt, landed };
  }

  const sweep = (environment: SdpEnvironment = "sandbox") =>
    runWithSystemDatabaseIdentity("cron:reconcile-earn-vault-movements", () =>
      runInClusterScope({ projectId: null, environment }, () => reconcileEarnVaultMovements(env))
    );

  describe.each(["kamino", "veda"] as const)("late signed %s deposits", (provider) => {
    const advance = () =>
      runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          reconcileOperations(env)
        )
      );

    async function read(id: string) {
      const detail = await readOperation(await request(`operations/${id}`));
      const list = await request(`operations?ownerAddress=${owner}&operationIds=${id}`);
      const page = z.object({ data: operationsPageSchema }).parse(await list.json());
      expect(page.data.operations).toEqual([detail]);
      return detail;
    }

    async function submitLate() {
      if (provider === "veda") {
        await seedDepositStrategy("sandbox", provider);
        vi.mocked(admission.assertVaultDepositAdmissible).mockResolvedValue(provider);
      }
      const { operation, entry, receipt, landed } = await externalDeposit(false);
      await getDb(env).execute(
        `UPDATE operations SET terms = jsonb_set(terms, '{expiresAt}', '"2020-01-01T00:00:00.000Z"') WHERE id = ?`,
        [operation.id]
      );
      // The wallet may already have sent these exact bytes. The original height limit is 100.
      vi.mocked(intentExecution.readConfirmedBlockHeight).mockResolvedValue(101n);
      mocks.broadcast.mockRejectedValueOnce(
        getSolanaErrorFromJsonRpcError({
          code: SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
          message: "Transaction simulation failed",
          data: { err: "BlockhashNotFound", logs: [] },
        })
      );
      const accepted = await request(
        `operations/${operation.id}/submit`,
        "POST",
        action(operation, landed.signed),
        "late-submit"
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      await advance();
      clusterRpc.answer("getSignatureStatuses", { context: { slot: 150 }, value: [null] });
      vi.spyOn(solanaRpc, "getTransactionWithReceipt").mockResolvedValueOnce(null);
      await sweep();
      expect(await read(operation.id)).toMatchObject({
        status: "submitted",
        nextAction: { type: "wait" },
        error: null,
        result: { signature: entry.signature },
      });
      return { id: operation.id, receipt };
    }

    it("reports proven expiry on detail and list before and after the operation worker", async () => {
      const { id } = await submitLate();
      vi.mocked(solanaRpc.getTransactionWithReceipt).mockResolvedValueOnce(null);
      await sweep();
      const expired = await read(id);
      expect(expired).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "TRANSACTION_EXPIRED" },
        result: { settledAmount: null, settlementOutcome: null },
      });
      await getDb(env).execute("UPDATE operations SET next_check_at = now() WHERE id = ?", [id]);
      await advance();
      expect(
        await getDb(env).queryOne("SELECT status, error FROM operations WHERE id = ?", [id])
      ).toEqual({ status: "failed", error: expired.error });
      expect(await read(id)).toMatchObject({ status: "failed", error: expired.error });
      expect(mocks.broadcast).toHaveBeenCalledOnce();
    });

    it("settles a wallet broadcast when its receipt appears after the first miss", async () => {
      const { id } = await submitLate();
      await sweep();
      expect(await read(id)).toMatchObject({
        status: "completed",
        error: null,
        result: { settlementOutcome: "delivered" },
      });
      expect(mocks.broadcast).toHaveBeenCalledOnce();
    });

    it("preserves a finalized execution error after the first miss", async () => {
      const { id, receipt } = await submitLate();
      clusterRpc.answer("getTransaction", {
        ...receipt,
        meta: { ...receipt.meta, err: { InstructionError: [0, { Custom: 6001 }] } },
      });
      await sweep();
      expect(await read(id)).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "TRANSACTION_FAILED" },
      });
    });
  });

  it("shares one signature lookup across two preparations in the same observer batch", async () => {
    await externalDeposit(false);
    expect((await request("earn/deposit", "POST", depositBody("12"), "second")).status).toBe(202);
    // SKIP LOCKED can split two preparations between concurrent workers.
    // Only preparations claimed by the same worker share the history read.
    await observe();
    await observe();
    expect(
      clusterRpc.calls.filter(({ method }) => method === "getSignaturesForAddress")
    ).toHaveLength(1);
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
  });

  it.each([false, true])(
    "recovers a finalized owner deposit once (compact and rehashed: %s)",
    async (compact) => {
      const { operation, entry, landed } = await externalDeposit(compact);
      // The following preparation replaces the balance watch's build ID.
      expect((await request("earn/deposit", "POST", depositBody("12"), "second")).status).toBe(202);
      await Promise.all([observe(), observe()]);
      await observe();
      // One receipt read, sent to both independent providers.
      expect(clusterRpc.calls.filter(({ method }) => method === "getTransaction")).toHaveLength(2);
      expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
      expect(
        await getDb(env).queryOne(
          "SELECT status, signature, signed_transaction, shares_out, amount_settled FROM earn_movements"
        )
      ).toEqual({
        status: "finalized",
        signature: entry.signature,
        signed_transaction: landed.signed,
        shares_out: "9",
        amount_settled: "9.75",
      });
      expect(await recordedFees()).toEqual([
        {
          operation_id: operation.id,
          owner_address: owner,
          fee_mode: "wallet",
          fee_payer: owner,
          lamports: 5_000,
        },
      ]);
      expect(
        await getDb(env).queryOne(
          "SELECT execution_requested_at, dispatch_started_at, observation_only FROM operation_attempts"
        )
      ).toEqual({
        execution_requested_at: null,
        dispatch_started_at: null,
        observation_only: true,
      });
      expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
        status: "completed",
        nextAction: null,
        result: { signature: entry.signature, settledAmount: { mint: TOKEN, value: "9.75" } },
      });
      balance = "10";
      shares = "9";
      await refresh();
      expect(await (await dashboard()).json()).toMatchObject({
        data: {
          summary: { positionCount: 1, totalsByToken: [{ costBasis: "9.75", earned: null }] },
        },
      });
      await getDb(env).execute(
        "UPDATE earn_movements SET updated_at = sdp_format_timestamp(now() - interval '1 minute')"
      );
      expect(await (await dashboard()).json()).toMatchObject({
        data: { summary: { totalsByToken: [{ costBasis: "9.75", earned: "0.25" }] } },
      });
      expect(
        (
          await request(
            `operations/${operation.id}/submit`,
            "POST",
            action(operation),
            "late-submit"
          )
        ).status
      ).toBe(400);
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();
    }
  );

  it("commits an owner transaction's fee together with its settlement", async () => {
    const { operation } = await externalDeposit(false);
    const write = networkFees.insertNetworkFee;
    const committedStatus: (OperationStatus | undefined)[] = [];
    vi.spyOn(networkFees, "insertNetworkFee").mockImplementation(async (tx, fee) => {
      const written = await write(tx, fee);
      // Another connection sees only what has committed, so a crash here loses neither.
      const committed = await getDb(env).queryOne<{ status: OperationStatus }>(
        "SELECT status FROM operations WHERE id = ?",
        [operation.id]
      );
      committedStatus.push(committed?.status);
      return written;
    });

    await observe();

    expect(committedStatus).toEqual(["prepared"]);
    expect(await recordedFees()).toMatchObject([{ operation_id: operation.id, lamports: 5_000 }]);
  });

  it("settles an owner transaction whose fee cannot be written", async () => {
    const { operation } = await externalDeposit(false);
    const events = vi.spyOn(moneyPathEvents, "logEvent");
    // A real statement error, which aborts the settlement unless a savepoint contains it.
    vi.spyOn(networkFees, "insertNetworkFee").mockImplementation((tx) =>
      tx.execute("SELECT 1 / 0")
    );

    await observe();

    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
    expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
      status: "completed",
    });
    expect(await recordedFees()).toEqual([]);
    expect(events).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_earn_network_fee_write_failed",
        organization_id: tenant.org.id,
        lamports: "5000",
      })
    );
  });

  async function externalWithdrawal() {
    await externalDeposit(false);
    await observe();
    const position = await getDb(env).queryOne<{ id: string }>("SELECT id FROM earn_positions");
    if (!position) throw new Error("Missing funded owner position");
    return ownerWithdrawal(position.id);
  }

  /** An instant exit of 4 shares that the wallet signs and broadcasts itself. */
  async function ownerWithdrawal(positionId: string) {
    balance = "10";
    shares = "9";
    mocks.withdrawalEnabled = true;
    const build = generateEarnWalletTransactionId();
    vi.spyOn(walletTransactions, "generateEarnWalletTransactionId").mockReturnValueOnce(build);
    const memo = vaultExecution.vaultRequestMemo("strategy-withdrawal", build, true);
    const original = await transaction(memo);
    unsigned = original.unsigned;
    signed = original.signed;
    const response = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "4" } },
      build
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const operation = await readOperation(response);
    expect(operation.terms.selectedOptionId).toBe("direct");
    const landed = await transaction(memo, VAULT);
    const signature = getSignatureFromTransaction(
      getTransactionDecoder().decode(Buffer.from(landed.signed, "base64"))
    );
    const entry = {
      signature,
      slot: 113,
      err: null,
      blockTime: Math.floor(Date.now() / 1000),
      confirmationStatus: "finalized",
      memo,
    };
    const tokenBalance = (
      accountIndex: number,
      mint: string,
      amount: string,
      decimals: number
    ) => ({
      accountIndex,
      mint,
      owner,
      uiTokenAmount: { amount, decimals },
    });
    const receipt = {
      slot: entry.slot,
      blockTime: entry.blockTime,
      meta: {
        err: null,
        fee: 5_000,
        preBalances: [1_000_000_000, 2_039_280, 2_039_280],
        postBalances: [999_995_000, 2_039_280, 2_039_280],
        preTokenBalances: [
          tokenBalance(1, SHARE, "9000000000", 9),
          tokenBalance(2, TOKEN, "10000000", 6),
        ],
        postTokenBalances: [
          tokenBalance(1, SHARE, "5000000000", 9),
          tokenBalance(2, TOKEN, "14500000", 6),
        ],
        innerInstructions: [],
      },
      transaction: {
        signatures: [signature],
        message: {
          recentBlockhash: VAULT,
          accountKeys: [
            { pubkey: owner, signer: true, writable: true },
            { pubkey: SHARE, signer: false, writable: true },
            { pubkey: TOKEN, signer: false, writable: true },
          ],
          instructions: [{ programId: MEMO_PROGRAM_ADDRESS, parsed: memo }],
        },
      },
    };
    clusterRpc.answer("getSignaturesForAddress", [entry]);
    clusterRpc.answer("getTransaction", receipt);
    return { operation, entry, receipt };
  }

  it("shows the same embedded deposit and withdrawal in Earn and global Activity", async () => {
    const { receipt } = await externalWithdrawal();
    clusterRpc.answer("getTransaction", receipt);
    await observe();
    for (const scope of ["organization", "customers", "all"]) {
      const earn = await dashboard(`operations?status=movement&scope=${scope}`);
      const global = await dashboard(`transactions?module=earn&scope=${scope}`);
      expect(earn.status).toBe(200);
      expect(global.status).toBe(200);
      const { operations } = (await earn.json()).data;
      const { transactions } = (await global.json()).data;
      if (scope === "organization") {
        expect(operations).toEqual([]);
        expect(transactions).toEqual([]);
        continue;
      }
      expect(operations).toHaveLength(2);
      expect(transactions).toHaveLength(2);
      for (const kind of ["deposit", "withdraw"]) {
        const operation = operations.find((op: Operation) => op.kind === `earn.${kind}`);
        expect(operation).toMatchObject({
          status: "completed",
          result: { signature: expect.any(String) },
        });
        expect(transactions).toContainEqual(
          expect.objectContaining({
            kind,
            signature: operation.result.signature,
            activityWallet: { address: owner },
          })
        );
      }
    }
  });

  it("records an instant owner withdrawal once after finalized debit and payout", async () => {
    const { operation, entry, receipt } = await externalWithdrawal();
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_movements SET updated_at = sdp_format_timestamp(now() - interval '1 minute')"
    );
    const expectFigures = async (costBasis: string | null, earned: string | null) => {
      expect(await (await dashboard()).json()).toMatchObject({
        data: { summary: { totalsByToken: [{ costBasis, earned }] } },
      });
    };

    await expectFigures("9.75", "0.25");
    // A matched withdrawal whose receipt omits token metadata also withholds
    // earnings when the live share read still shows the pre-withdrawal balance.
    clusterRpc.answer("getTransaction", {
      ...receipt,
      meta: { ...receipt.meta, preTokenBalances: null, postTokenBalances: null },
    });
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    await expectFigures(null, null);
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });

    await db.execute("UPDATE operations SET owner_scan_at = now() WHERE id = ?", [operation.id]);
    clusterRpc.answer("getTransaction", receipt);
    await Promise.all([observe(), observe()]);
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 2 });
    expect(
      await db.queryOne(
        "SELECT status, signature, amount_settled, token_amount_settled FROM earn_movements WHERE direction = 'withdrawal'"
      )
    ).toEqual({
      status: "finalized",
      signature: entry.signature,
      amount_settled: "4",
      token_amount_settled: "4.5",
    });
    expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
      status: "completed",
      result: { signature: entry.signature, settledAmount: { mint: TOKEN, value: "4.5" } },
    });
    expect(
      (await request(`operations/${operation.id}/submit`, "POST", action(operation), "late-exit"))
        .status
    ).toBe(400);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();

    shares = "5";
    balance = "5.75";
    await db.execute(
      "UPDATE earn_movements SET updated_at = sdp_format_timestamp(now() - interval '1 minute')"
    );
    await expectFigures("5.25", "0.5");
  });

  it.each([
    { scenario: "change left over", input: "4.49999", left: "10000010" },
    { scenario: "the whole exit swapped", input: "4.5", left: "10000000" },
  ])(
    "settles an owner-broadcast payout withdrawal from both sides of its swap ($scenario)",
    async ({ input, left }) => {
      const usdt = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
      const { operation, entry, receipt } = await externalWithdrawal();
      const db = getDb(env);
      // As a payout-swap build records it; the swap spends `input` of the 4.5 exit.
      await db.execute(
        "UPDATE earn_wallet_transactions SET payout_swap_mint = ?, payout_swap_input = ? WHERE direction = 'withdrawal'",
        [usdt, input]
      );
      const payoutBalance = (amount: string) => ({
        accountIndex: 3,
        mint: usdt,
        owner,
        uiTokenAmount: { amount, decimals: 6 },
      });
      clusterRpc.answer("getTransaction", {
        ...receipt,
        meta: {
          ...receipt.meta,
          preBalances: [...receipt.meta.preBalances, 0],
          postBalances: [...receipt.meta.postBalances, 2_039_280],
          preTokenBalances: [...receipt.meta.preTokenBalances, payoutBalance("0")],
          postTokenBalances: [
            receipt.meta.postTokenBalances[0],
            { ...receipt.meta.postTokenBalances[1], uiTokenAmount: { amount: left, decimals: 6 } },
            payoutBalance("4490000"),
          ],
        },
        transaction: {
          ...receipt.transaction,
          message: {
            ...receipt.transaction.message,
            accountKeys: [
              ...receipt.transaction.message.accountKeys,
              { pubkey: usdt, signer: false, writable: true },
            ],
          },
        },
      });

      await observe();

      expect(
        await db.queryOne(
          `SELECT status, signature, token_amount_settled, payout_swap_mint, payout_swap_settled
             FROM earn_movements WHERE direction = 'withdrawal'`
        )
      ).toEqual({
        status: "finalized",
        signature: entry.signature,
        token_amount_settled: "4.5",
        payout_swap_mint: usdt,
        payout_swap_settled: "4.49",
      });
      expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
        status: "completed",
        result: { signature: entry.signature, settledAmount: { mint: TOKEN, value: "4.5" } },
      });
    }
  );

  it("leaves a concurrently submitted owner withdrawal to the execution worker", async () => {
    const { operation } = await externalWithdrawal();
    const verify = ownerReceipts.verifyOwnerTransactionReceipt;
    const submit = AsyncLocalStorage.bind(() =>
      request(`operations/${operation.id}/submit`, "POST", action(operation), "race-exit")
    );
    vi.spyOn(ownerReceipts, "verifyOwnerTransactionReceipt").mockImplementationOnce(
      async (...args) => {
        expect((await submit()).status).toBe(202);
        return verify(...args);
      }
    );
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
    expect(
      await getDb(env).queryOne(
        "SELECT execution_requested_at IS NOT NULL AS queued, observation_only FROM operation_attempts WHERE operation_id = ?",
        [operation.id]
      )
    ).toEqual({ queued: true, observation_only: false });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("keeps the original withdrawal scannable while refresh is refused", async () => {
    const { operation, entry } = await externalWithdrawal();
    vi.spyOn(solanaRpc, "getTransactionWithReceipt").mockResolvedValueOnce(null);
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    const response = await request(
      `operations/${operation.id}/refresh`,
      "POST",
      { actionId: operation.actionId, version: operation.version },
      "refresh-exit"
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { details: { reason: "wallet_transaction_outcome_unknown" } },
    });
    const db = getDb(env);
    expect(
      await db.queryOne("SELECT owner_scan_candidate_signature FROM operations WHERE id = ?", [
        operation.id,
      ])
    ).toEqual({ owner_scan_candidate_signature: entry.signature });
    await db.execute("UPDATE operations SET owner_scan_at = now() WHERE id = ?", [operation.id]);
    await observe();
    expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
      status: "completed",
      result: { signature: entry.signature },
    });
  });

  const discoveredHolding = () =>
    encodeDiscoveredEarnPositionLocator({ strategyId, source: { ownerAddress: owner } });
  const scanDue = (operationId: string, due: boolean) =>
    getDb(env).execute(
      `UPDATE operations SET owner_scan_at = now()${due ? "" : " + interval '1 hour'"} WHERE id = ?`,
      [operationId]
    );
  // Each receipt read goes to both corroborating providers.
  const receiptReads = () =>
    clusterRpc.calls.filter(({ method }) => method === "getTransaction").length;

  it("records a withdrawal from discovered shares after the deposit it spent", async () => {
    const db = getDb(env);
    const deposit = await externalDeposit(false);
    // No position exists until the deposit is recorded, so the exit spends discovered shares.
    const withdrawal = await ownerWithdrawal(discoveredHolding());
    expect(
      await db.queryOne(
        "SELECT position_id, strategy_id FROM earn_wallet_transactions WHERE direction = 'withdrawal'"
      )
    ).toEqual({ position_id: null, strategy_id: strategyId });
    clusterRpc.answer("getSignaturesForAddress", [withdrawal.entry, deposit.entry]);

    // The withdrawal's fresher scan runs first. It pins its receipt and waits.
    await scanDue(deposit.operation.id, false);
    await observe();
    expect(
      await db.queryOne(
        "SELECT owner_scan_status, owner_scan_candidate_signature FROM operations WHERE id = ?",
        [withdrawal.operation.id]
      )
    ).toEqual({
      owner_scan_status: "receipt",
      owner_scan_candidate_signature: withdrawal.entry.signature,
    });
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    expect(receiptReads()).toBe(0);

    await scanDue(withdrawal.operation.id, false);
    await scanDue(deposit.operation.id, true);
    clusterRpc.answer("getTransaction", deposit.receipt);
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });

    await scanDue(withdrawal.operation.id, true);
    clusterRpc.answer("getTransaction", withdrawal.receipt);
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 2 });
    expect(receiptReads()).toBe(4);
    expect(await db.queryOne("SELECT cost_basis_known FROM earn_positions")).toEqual({
      cost_basis_known: true,
    });
    shares = "5";
    balance = "5.75";
    await db.execute(
      "UPDATE earn_movements SET updated_at = sdp_format_timestamp(now() - interval '1 minute')"
    );
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { totalsByToken: [{ costBasis: "5.25", earned: "0.5" }] } },
    });
  });

  it.each(["prepared", "queued"])(
    "waits for the worker after acceptance while the deposit is %s",
    async (status) => {
      const db = getDb(env);
      const deposit = await externalDeposit(false);
      const withdrawal = await ownerWithdrawal(discoveredHolding());
      clusterRpc.answer("getSignaturesForAddress", [withdrawal.entry, deposit.entry]);
      clusterRpc.answer("getTransaction", withdrawal.receipt);
      const accepted = await request(
        `operations/${deposit.operation.id}/submit`,
        "POST",
        action(deposit.operation, deposit.landed.signed),
        "submitted-deposit"
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);

      // Acceptance commits before the queued transition. Even an exhausted scan
      // can't release the withdrawal once the worker owns the deposit.
      if (status === "prepared") {
        await db.execute(
          `UPDATE operations SET status = 'prepared', next_action = ?::jsonb,
             owner_scan_status = 'completed', owner_scan_until_slot = ? WHERE id = ?`,
          [
            JSON.stringify(deposit.operation.nextAction),
            withdrawal.entry.slot,
            deposit.operation.id,
          ]
        );
      }
      const events = vi.spyOn(moneyPathEvents, "logEvent");
      await observe();
      expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
      expect(receiptReads()).toBe(0);
      expect(events).toHaveBeenCalledWith(
        "info",
        expect.objectContaining({
          event: "sdp_api_earn_owner_withdrawal_waiting",
          operation_id: withdrawal.operation.id,
        })
      );

      await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          reconcileOperations(env)
        )
      );
      expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });

      await scanDue(withdrawal.operation.id, true);
      await observe();
      expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 2 });
      expect(await db.queryOne("SELECT cost_basis_known FROM earn_positions")).toEqual({
        cost_basis_known: true,
      });
    }
  );

  it("reports a prolonged wait from the first blocked scan and clears it on release", async () => {
    const db = getDb(env);
    const deposit = await externalDeposit(false);
    const withdrawal = await ownerWithdrawal(discoveredHolding());
    const events = vi.spyOn(moneyPathEvents, "logEvent");
    const overdue = async (environment: SdpEnvironment) => {
      const start = events.mock.calls.length;
      await sweep(environment);
      const health = events.mock.calls
        .slice(start)
        .find(
          ([, payload]) =>
            payload.event === "sdp_api_earn_recovery_health" &&
            payload.environment === environment &&
            payload.queue === "operations"
        );
      return health?.[1].overdue_seconds;
    };
    await scanDue(deposit.operation.id, false);
    await observe();
    expect(events).toHaveBeenCalledWith(
      "info",
      expect.objectContaining({
        event: "sdp_api_earn_owner_withdrawal_waiting",
        operation_id: withdrawal.operation.id,
        wait_seconds: 0,
      })
    );
    expect(await overdue("sandbox")).toBe(0);
    await db.execute(
      "UPDATE operations SET owner_scan_waiting_since = now() - interval '119 minutes' WHERE id = ?",
      [withdrawal.operation.id]
    );
    expect(await overdue("sandbox")).toBe(0);
    await db.execute(
      `UPDATE operations SET owner_scan_waiting_since = now() - interval '2 hours 1 minute',
         owner_scan_at = now() WHERE id = ?`,
      [withdrawal.operation.id]
    );
    await observe();
    expect(receiptReads()).toBe(0);
    const waits = events.mock.calls.filter(
      ([, payload]) => payload.event === "sdp_api_earn_owner_withdrawal_waiting"
    );
    expect(waits).toHaveLength(2);
    expect(waits[1][1].wait_seconds).toBeGreaterThanOrEqual(7260);
    expect(await overdue("sandbox")).toBeGreaterThanOrEqual(60);
    expect(await overdue("production")).toBe(0);

    await scanDue(deposit.operation.id, true);
    await observe();
    await scanDue(withdrawal.operation.id, true);
    await observe();
    expect(receiptReads()).toBe(2);
    expect(
      await db.queryOne("SELECT owner_scan_waiting_since FROM operations WHERE id = ?", [
        withdrawal.operation.id,
      ])
    ).toEqual({ owner_scan_waiting_since: null });
    expect(await overdue("sandbox")).toBe(0);
  });

  it("stops waiting for an unsigned deposit once its scan searches past the withdrawal", async () => {
    const db = getDb(env);
    const deposit = await externalDeposit(false);
    const older = { ...deposit.entry, signature: sampleSignature(7), slot: 100, memo: null };
    clusterRpc.answer("getSignaturesForAddress", [older]);
    await observe();
    expect(
      await db.queryOne("SELECT owner_scan_until_slot FROM operations WHERE id = ?", [
        deposit.operation.id,
      ])
    ).toEqual({ owner_scan_until_slot: 100 });

    // The deposit never lands. The shares the wallet exits came from elsewhere.
    // A pass that ended before the withdrawal landed proves nothing about it.
    const withdrawal = await ownerWithdrawal(discoveredHolding());
    clusterRpc.answer("getSignaturesForAddress", [withdrawal.entry, older]);
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    expect(receiptReads()).toBe(0);

    // The next full pass searches through the withdrawal's slot without a match.
    await scanDue(withdrawal.operation.id, false);
    await scanDue(deposit.operation.id, true);
    await observe();
    expect(
      await db.queryOne(
        "SELECT owner_scan_status, owner_scan_until_slot FROM operations WHERE id = ?",
        [deposit.operation.id]
      )
    ).toEqual({ owner_scan_status: "ready", owner_scan_until_slot: withdrawal.entry.slot });

    await scanDue(withdrawal.operation.id, true);
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
    expect(receiptReads()).toBe(2);
    expect(await db.queryOne("SELECT cost_basis_known FROM earn_positions")).toEqual({
      cost_basis_known: false,
    });
  });

  it.each(["missing", "stale"])(
    "recovers a %s deposit slot on a quiet wallet after a worker rollback",
    async (state) => {
      const db = getDb(env);
      const deposit = await externalDeposit(false);
      const older = { ...deposit.entry, signature: sampleSignature(7), slot: 100, memo: null };
      if (state === "stale") {
        clusterRpc.answer("getSignaturesForAddress", [older]);
        await observe();
      }
      const withdrawal = await ownerWithdrawal(discoveredHolding());
      const { signature, slot } = withdrawal.entry;
      // The older worker finishes a pass at the withdrawal, writing only the
      // signature. The slot is now either missing or still reads 100.
      await db.execute("UPDATE operations SET owner_scan_until_signature = ? WHERE id = ?", [
        signature,
        deposit.operation.id,
      ]);
      await scanDue(deposit.operation.id, false);
      await observe();
      expect(receiptReads()).toBe(0);
      expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });

      // Nothing newer has landed.
      clusterRpc.answer("getSignaturesForAddress", [withdrawal.entry]);
      const history = solanaRpc.getSignaturesForAddress;
      const pages = vi
        .spyOn(solanaRpc, "getSignaturesForAddress")
        .mockImplementation(async (rpc, wallet, options) =>
          options?.until === signature ? [] : history(rpc, wallet, options)
        );
      await scanDue(deposit.operation.id, true);
      await observe();
      expect(
        await db.queryOne("SELECT owner_scan_until_slot FROM operations WHERE id = ?", [
          deposit.operation.id,
        ])
      ).toEqual({ owner_scan_until_slot: slot });
      expect(receiptReads()).toBe(0);

      await scanDue(deposit.operation.id, true);
      await scanDue(withdrawal.operation.id, true);
      await observe();
      expect(pages.mock.calls.map(([, , options]) => options?.until)).toEqual([
        state === "stale" ? older.signature : undefined,
        signature,
      ]);
      expect(receiptReads()).toBe(2);
      expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
    }
  );

  it("sees a sibling owner build and receipt on a custody-only ledger read", async () => {
    const db = getDb(env);
    const walletId = await seedOperationCustodyWallet("sibling-receipt");
    const positionId = generateEarnPositionId();
    await db.execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
        kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    await db.execute(
      `INSERT INTO earn_position_observations (organization_id, environment, position_id, provider,
        observed_at, newest_slot, shares, intermediate_amount)
       VALUES (?, 'sandbox', ?, 'kamino', now(), 1, '2', '0')`,
      [tenant.org.id, positionId]
    );
    await seedOwnerPosition();
    const ledger = createPostgresEarnMovementsRepository(db);
    const read = async () =>
      (
        await ledger.aggregatePositionLedgers({
          organizationId: tenant.org.id,
          environment: "sandbox",
          positionIds: [positionId],
          changedSince: new Date().toISOString(),
        })
      ).get(positionId);
    expect(await read()).toMatchObject({ preparedOwnerTransaction: false, sharedHolding: false });
    await externalDeposit(false);
    expect(await read()).toMatchObject({ preparedOwnerTransaction: true, sharedHolding: false });
    vi.spyOn(solanaRpc, "getTransactionWithReceipt").mockResolvedValueOnce(null);
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    expect(await read()).toMatchObject({ preparedOwnerTransaction: true, sharedHolding: true });
  });

  it("withholds repeat deposit earnings through a delayed receipt and restores them on settlement", async () => {
    const db = getDb(env);
    const ageLedger = () =>
      db.execute(
        "UPDATE earn_movements SET updated_at = sdp_format_timestamp(now() - interval '1 minute')"
      );
    const expectFigures = async (costBasis: string | null, earned: string | null) => {
      expect(await (await dashboard()).json()).toMatchObject({
        data: { summary: { totalsByToken: [{ costBasis, earned }] } },
      });
    };
    await externalDeposit(false);
    await observe();
    balance = "10";
    shares = "9";
    await refresh();
    await ageLedger();
    const { operation, entry } = await externalDeposit(false);
    await expectFigures("9.75", "0.25");

    balance = "19.75";
    shares = "18";
    await expectFigures(null, null);
    vi.spyOn(solanaRpc, "getTransactionWithReceipt").mockResolvedValueOnce(null);
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    expect(
      await db.queryOne(
        "SELECT owner_scan_candidate_signature, owner_scan_status FROM operations WHERE id = ?",
        [operation.id]
      )
    ).toEqual({
      owner_scan_status: "receipt",
      owner_scan_candidate_signature: entry.signature,
    });
    // Even if the balance returns to its old size, the receipt is unresolved.
    shares = "9";
    await expectFigures(null, null);
    shares = "18";
    await db.execute(
      "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '25 hours'), owner_scan_at = now() WHERE id = ?",
      [operation.id]
    );
    clusterRpc.answer("getSignaturesForAddress", []);
    await observe();
    expect(
      clusterRpc.calls.filter(({ method }) => method === "getSignaturesForAddress")
    ).toHaveLength(2);
    expect(
      await db.queryOne("SELECT owner_scan_status FROM operations WHERE id = ?", [operation.id])
    ).toEqual({ owner_scan_status: "completed" });
    await expectFigures("19.5", null);
    await ageLedger();
    await expectFigures("19.5", "0.25");

    // A withdrawal prepared outside SDP has no recorded payout.
    shares = "9";
    balance = "10";
    await expectFigures(null, null);
  });

  it("waits for the finalized bank to pass the deadline before the last history page", async () => {
    const { entry, receipt } = await externalDeposit(false);
    const db = getDb(env);
    const cutoff = Math.floor(Date.now() / 1000) - 5;
    await db.execute("UPDATE operations SET created_at = ?, owner_scan_at = now()", [
      new Date((cutoff - 24 * 60 * 60) * 1000).toISOString(),
    ]);
    clusterRpc.answer("getBlockTime", cutoff - 2);
    clusterRpc.answer("getSignaturesForAddress", []);
    await observe();
    expect(await db.queryOne("SELECT owner_scan_status FROM operations")).toEqual({
      owner_scan_status: "final_pass",
    });
    expect(clusterRpc.calls.some(({ method }) => method === "getSignaturesForAddress")).toBe(false);

    await db.execute("UPDATE operations SET owner_scan_at = now()");
    const rpcFetch = vi.spyOn(globalThis, "fetch");
    clusterRpc.answer("getEpochInfo", { blockHeight: 104, absoluteSlot: 155 });
    clusterRpc.answer("getBlockTime", cutoff + 2);
    clusterRpc.answer("getSignaturesForAddress", [{ ...entry, blockTime: cutoff - 1 }]);
    clusterRpc.answer("getTransaction", { ...receipt, blockTime: cutoff - 1 });
    await observe();
    expect(rpcFetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.stringMatching(/"method":"getSignaturesForAddress".*"minContextSlot":155/),
      })
    );
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
  });

  it("finishes a paged final scan when the 23h50 check backs off past hour 24", async () => {
    const { entry } = await externalDeposit(false);
    const db = getDb(env);
    await db.execute(
      "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '23 hours 50 minutes')"
    );
    clusterRpc.answer("getSignaturesForAddress", []);
    await observe();
    expect(
      await db.queryOne(
        "SELECT owner_scan_at > sdp_try_parse_timestamp(created_at) + interval '24 hours' AS late FROM operations"
      )
    ).toEqual({ late: true });
    await db.execute(
      "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '24 hours 5 minutes'), owner_scan_at = now()"
    );
    const now = Math.floor(Date.now() / 1000);
    clusterRpc.answer(
      "getSignaturesForAddress",
      Array.from({ length: 200 }, (_, index) => ({
        ...entry,
        signature: sampleSignature(index + 1),
        blockTime: now,
      }))
    );
    await observe();
    expect(clusterRpc.calls.some(({ method }) => method === "getTransaction")).toBe(false);
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    expect(await db.queryOne("SELECT owner_scan_status FROM operations")).toEqual({
      owner_scan_status: "final_pass",
    });
    clusterRpc.answer("getSignaturesForAddress", [{ ...entry, blockTime: now - 600 }]);
    vi.spyOn(solanaRpc, "getTransactionWithReceipt").mockResolvedValueOnce(null);
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    expect(await db.queryOne("SELECT owner_scan_status FROM operations")).toEqual({
      owner_scan_status: "final_receipt",
    });
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
  });

  it.each([true, false])(
    "uses receipt time when final history is undated (in window: %s)",
    async (timely) => {
      const { entry, receipt } = await externalDeposit(false);
      const db = getDb(env);
      await db.execute(
        "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '24 hours 5 minutes'), owner_scan_at = now()"
      );
      // Neither endpoint reports a time yet. Preserve the signature and retry.
      await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
      expect(
        await db.queryOne(
          "SELECT owner_scan_status, owner_scan_candidate_signature FROM operations"
        )
      ).toEqual({
        owner_scan_status: "awaiting_time",
        owner_scan_candidate_signature: entry.signature,
      });
      clusterRpc.answer("getTransaction", {
        ...receipt,
        blockTime: Math.floor(Date.now() / 1000) - (timely ? 600 : 0),
      });
      await db.execute("UPDATE operations SET owner_scan_at = now()");
      await observe();
      expect(
        clusterRpc.calls.filter(({ method }) => method === "getSignaturesForAddress")
      ).toHaveLength(1);
      expect(await db.queryOne("SELECT owner_scan_status FROM operations")).toEqual({
        owner_scan_status: timely ? "completed" : "final_pass",
      });
      expect(await unfinishedCounts()).toEqual(
        timely ? { positions: 1, movements: 1 } : { positions: 0, movements: 0 }
      );
    }
  );

  /** A finalized receipt never changes: hold it pinned, alert once, never read it again. */
  async function expectHeld(operationId: string, signature: string) {
    const db = getDb(env);
    const events = vi.spyOn(moneyPathEvents, "logEvent");
    await observe();
    expect(
      await db.queryOne(
        "SELECT owner_scan_status, owner_scan_candidate_signature FROM operations WHERE id = ?",
        [operationId]
      )
    ).toEqual({ owner_scan_status: "held", owner_scan_candidate_signature: signature });
    expect(
      events.mock.calls.filter(([, { event }]) => event === "sdp_api_earn_owner_transaction_held")
    ).toEqual([["error", expect.objectContaining({ operation_id: operationId })]]);
    await db.execute("UPDATE operations SET owner_scan_at = now() WHERE id = ?", [operationId]);
    const reads = clusterRpc.calls.length;
    await observe();
    expect(clusterRpc.calls).toHaveLength(reads);
    // The claim skips it instead of leasing it again.
    expect(
      await db.queryOne("SELECT owner_scan_at <= now() AS due FROM operations WHERE id = ?", [
        operationId,
      ])
    ).toEqual({ due: true });
  }

  it.each([
    "no share credit",
    "a credit under the floor",
    "a Kamino receipt that disagrees",
  ] as const)(
    "holds a finalized owner deposit with %s instead of retrying it",
    async (contradiction) => {
      const { operation, entry, receipt } = await externalDeposit(false);
      if (contradiction === "no share credit")
        clusterRpc.answer("getTransaction", {
          ...receipt,
          meta: { ...receipt.meta, postTokenBalances: receipt.meta.preTokenBalances },
        });
      if (contradiction === "a credit under the floor")
        await getDb(env).execute("UPDATE earn_wallet_transactions SET min_shares_out = '9.5'");
      if (contradiction === "a Kamino receipt that disagrees")
        vi.spyOn(kaminoReceipts, "parseKaminoDepositReceipt").mockReturnValue({
          amount: "9.75",
          sharesOut: "8",
        });
      await expectHeld(operation.id, entry.signature);
      expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    }
  );

  it.each(["a different share debit", "no payout"] as const)(
    "holds a finalized owner withdrawal with %s and keeps its earnings withheld",
    async (contradiction) => {
      const { operation, entry, receipt } = await externalWithdrawal();
      await getDb(env).execute(
        "UPDATE earn_movements SET updated_at = sdp_format_timestamp(now() - interval '1 minute')"
      );
      const expectFigures = async (costBasis: string | null, earned: string | null) => {
        expect(await (await dashboard()).json()).toMatchObject({
          data: { summary: { totalsByToken: [{ costBasis, earned }] } },
        });
      };
      await expectFigures("9.75", "0.25");
      const [debit, payout] = receipt.meta.postTokenBalances;
      clusterRpc.answer("getTransaction", {
        ...receipt,
        meta: {
          ...receipt.meta,
          postTokenBalances:
            contradiction === "no payout"
              ? [debit, receipt.meta.preTokenBalances[1]]
              : [{ ...debit, uiTokenAmount: { amount: "6000000000", decimals: 9 } }, payout],
        },
      });
      await expectHeld(operation.id, entry.signature);
      // The live read is unchanged, so only the held receipt withholds them.
      await expectFigures(null, null);
      expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
    }
  );

  it.each([true, false])(
    "dates an undated contradiction before holding it (in window: %s)",
    async (timely) => {
      const { entry, receipt } = await externalDeposit(false);
      const db = getDb(env);
      await db.execute(
        "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '24 hours 5 minutes'), owner_scan_at = now()"
      );
      const contradicted = {
        ...receipt,
        meta: { ...receipt.meta, postTokenBalances: receipt.meta.preTokenBalances },
      };
      clusterRpc.answer("getTransaction", contradicted);
      // It may have landed after the deadline, so it is neither held nor recorded yet.
      await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
      expect(
        await db.queryOne(
          "SELECT owner_scan_status, owner_scan_candidate_signature FROM operations"
        )
      ).toEqual({
        owner_scan_status: "awaiting_time",
        owner_scan_candidate_signature: entry.signature,
      });
      clusterRpc.answer("getTransaction", {
        ...contradicted,
        blockTime: Math.floor(Date.now() / 1000) - (timely ? 600 : 0),
      });
      await db.execute("UPDATE operations SET owner_scan_at = now()");
      await observe();
      expect(await db.queryOne("SELECT owner_scan_status FROM operations")).toEqual({
        owner_scan_status: timely ? "held" : "final_pass",
      });
    }
  );

  it("retires an unsigned deposit after its last page", async () => {
    await externalDeposit(false);
    const db = getDb(env);
    await db.execute(
      "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '25 hours'), owner_scan_at = now()"
    );
    clusterRpc.answer("getSignaturesForAddress", []);
    await observe();
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    await observe();
    expect(
      clusterRpc.calls.filter(({ method }) => method === "getSignaturesForAddress")
    ).toHaveLength(1);
  });

  it("credits only the delivered shares on a fixed-input deposit", async () => {
    await seedDepositStrategy("sandbox", "veda");
    vi.mocked(admission.assertVaultDepositAdmissible).mockResolvedValue("veda");
    const { receipt } = await externalDeposit(false);
    receipt.meta.preTokenBalances[0].uiTokenAmount.amount = "2000000000";
    await observe();
    expect(kaminoReceipts.parseKaminoDepositReceipt).not.toHaveBeenCalled();
    expect(
      await getDb(env).queryOne("SELECT provider, shares_out, amount_settled FROM earn_movements")
    ).toEqual({ provider: "veda", shares_out: "7", amount_settled: "10" });
  });

  it("skips failed and unrelated memos, then pages past a copied memo", async () => {
    const { entry, receipt } = await externalDeposit(false);
    clusterRpc.answer("getSignaturesForAddress", [
      { ...entry, signature: sampleSignature(1), err: "failed" },
      { ...entry, signature: sampleSignature(2), memo: null },
    ]);
    await observe();
    expect(clusterRpc.calls.some(({ method }) => method === "getTransaction")).toBe(false);
    const copy = await transaction("different instruction");
    const signature = getSignatureFromTransaction(
      getTransactionDecoder().decode(Buffer.from(copy.signed, "base64"))
    );
    clusterRpc.answer("getSignaturesForAddress", [{ ...entry, signature }]);
    clusterRpc.answer("getTransaction", {
      ...receipt,
      transaction: { ...receipt.transaction, signatures: [signature] },
    });
    const db = getDb(env);
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    expect(
      await db.queryOne("SELECT owner_scan_before_signature, owner_scan_status FROM operations")
    ).toEqual({
      owner_scan_before_signature: signature,
      owner_scan_status: "paging",
    });
    clusterRpc.answer("getSignaturesForAddress", [entry]);
    clusterRpc.answer("getTransaction", receipt);
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
  });

  it("preserves a pinned receipt when a scan update was computed from a stale state", async () => {
    const { entry, operation } = await externalDeposit(false);
    const db = getDb(env);
    vi.spyOn(ownerReceipts, "verifyOwnerTransactionReceipt").mockImplementationOnce(async () => {
      await db.execute("UPDATE operations SET owner_scan_status = 'final_receipt' WHERE id = ?", [
        operation.id,
      ]);
      return null;
    });
    await observe();
    expect(
      await db.queryOne(
        "SELECT owner_scan_status, owner_scan_candidate_signature FROM operations WHERE id = ?",
        [operation.id]
      )
    ).toEqual({
      owner_scan_status: "final_receipt",
      owner_scan_candidate_signature: entry.signature,
    });
  });

  it("retries incomplete evidence without advancing the cursor or consuming the build", async () => {
    const { receipt } = await externalDeposit(false);
    clusterRpc.answer("getTransaction", {
      ...receipt,
      meta: { ...receipt.meta, postTokenBalances: [] },
    });
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    const db = getDb(env);
    expect(await db.queryOne("SELECT owner_scan_until_signature FROM operations")).toEqual({
      owner_scan_until_signature: null,
    });
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    clusterRpc.answer("getTransaction", receipt);
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
  });

  it("rolls back the operation, position and build consumption together if settlement fails", async () => {
    await externalDeposit(false);
    // The ledger refuses a debit above the approved Kamino maximum.
    vi.mocked(kaminoReceipts.parseKaminoDepositReceipt).mockReturnValueOnce({
      amount: "11",
      sharesOut: "9",
    });
    await expect(observe()).rejects.toThrow("Could not check 1 Earn owner transactions");
    const db = getDb(env);
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    expect(await db.queryOne("SELECT movement_id FROM earn_wallet_transactions")).toEqual({
      movement_id: null,
    });
    expect(await db.queryOne("SELECT status FROM operations")).toEqual({ status: "prepared" });
    expect(await db.queryOne("SELECT id FROM operation_attempts")).toBeNull();
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
  });

  it("does not scan a different environment, an unlisted preview project or an expired preparation", async () => {
    await externalDeposit(false);
    await runInClusterScope({ projectId: null, environment: "production" }, () =>
      observeOwnerTransactions(env)
    );
    await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      observeOwnerTransactions({ ...env, SDP_RELEASE_CHANNEL: "stable" })
    );
    await getDb(env).execute(
      "UPDATE operations SET created_at = sdp_format_timestamp(now() - interval '25 hours')"
    );
    await observe();
    expect(clusterRpc.calls.some(({ method }) => method === "getSignaturesForAddress")).toBe(false);
  });

  async function startPagedDepositScan() {
    const { entry, operation } = await externalDeposit(false);
    const page = Array.from({ length: 200 }, (_, index) => ({
      ...entry,
      signature: sampleSignature(index + 1),
      slot: 400 - index,
      memo: null,
    }));
    clusterRpc.answer("getSignaturesForAddress", page);
    await observe();
    return { operation, page };
  }

  it("keeps a busy wallet's scan head while paging and resumes from it next time", async () => {
    const { page } = await startPagedDepositScan();
    const db = getDb(env);
    const cursor = () =>
      db.queryOne(
        "SELECT owner_scan_before_signature, owner_scan_until_signature, owner_scan_head_signature, owner_scan_head_slot, owner_scan_until_slot FROM operations"
      );
    expect(await cursor()).toEqual({
      owner_scan_before_signature: page.at(-1)?.signature,
      owner_scan_until_signature: null,
      owner_scan_head_signature: page[0].signature,
      owner_scan_head_slot: 400,
      owner_scan_until_slot: null,
    });
    await db.execute("UPDATE operations SET owner_scan_at = now()");
    clusterRpc.answer("getSignaturesForAddress", []);
    await observe();
    // The pass searched through its head, not just through its last page.
    expect(await cursor()).toEqual({
      owner_scan_before_signature: null,
      owner_scan_until_signature: page[0].signature,
      owner_scan_head_signature: null,
      owner_scan_head_slot: null,
      owner_scan_until_slot: 400,
    });
    expect(clusterRpc.calls.some(({ method }) => method === "getTransaction")).toBe(false);
  });

  it("never pairs a new page head with the slot left by an interrupted pass", async () => {
    const { operation, page } = await startPagedDepositScan();
    const db = getDb(env);
    // An older worker finished the pass and started another at slot 500.
    // Its writes leave the previous head slot (400) untouched.
    const newest = { ...page[0], signature: sampleSignature(201), slot: 500 };
    await db.execute(
      `UPDATE operations SET owner_scan_at = now(), owner_scan_until_signature = ?,
         owner_scan_head_signature = ?, owner_scan_before_signature = ? WHERE id = ?`,
      [page[0].signature, newest.signature, sampleSignature(202), operation.id]
    );
    clusterRpc.answer("getSignaturesForAddress", []);
    await observe();
    expect(await db.queryOne("SELECT owner_scan_until_slot FROM operations")).toEqual({
      owner_scan_until_slot: null,
    });

    await scanDue(operation.id, true);
    clusterRpc.answer("getSignaturesForAddress", [newest]);
    await observe();
    expect(await db.queryOne("SELECT owner_scan_until_slot FROM operations")).toEqual({
      owner_scan_until_slot: 500,
    });
  });

  it("defers to a submission accepted while the scan verifies a receipt", async () => {
    const { operation } = await externalDeposit(false);
    const verify = ownerReceipts.verifyOwnerTransactionReceipt;
    // HTTP requests start outside the cron's system identity and cluster scope.
    const submit = AsyncLocalStorage.bind(() =>
      request(`operations/${operation.id}/submit`, "POST", action(operation), "race")
    );
    vi.spyOn(ownerReceipts, "verifyOwnerTransactionReceipt").mockImplementationOnce(
      async (...args) => {
        expect((await submit()).status).toBe(202);
        return verify(...args);
      }
    );
    await observe();
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    // The submission's own settlement records what it paid.
    expect(await recordedFees()).toEqual([]);
    expect(
      await getDb(env).queryOne(
        "SELECT execution_requested_at IS NOT NULL AS queued, observation_only FROM operation_attempts"
      )
    ).toEqual({ queued: true, observation_only: false });
  });

  it("leaves accepted submissions out of the scan", async () => {
    const { operation } = await externalDeposit(false);
    expect(
      (await request(`operations/${operation.id}/submit`, "POST", action(operation), "accepted"))
        .status
    ).toBe(202);
    await observe();
    expect(clusterRpc.calls.some(({ method }) => method === "getSignaturesForAddress")).toBe(false);
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
  });

  const saveReference = (reference: string, auth = tenant) =>
    app.request(
      "/v1/earn/customer-reference",
      {
        method: "PUT",
        headers: {
          ...clerkHeaders(auth.token, auth.project.id),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ownerAddress: owner, reference }),
      },
      requestEnv
    );

  it("audits one dashboard claim and enforces the same ID on later deposits", async () => {
    expect((await saveReference("label")).status).toBe(404);
    await externalDeposit(false);
    await observe();
    const other = await seedEarnAuthzTenant(env, "reference_other", { environment: "sandbox" });
    expect((await saveReference("label", other)).status).toBe(404);
    expect((await saveReference("person@example.org")).status).toBe(400);
    const added = await saveReference("customer_1");
    expect(added.status, await added.clone().text()).toBe(200);
    expect((await saveReference("stale")).status).toBe(409);
    const bind = (externalId: string, key: string) =>
      request("earn/deposit", "POST", { ...depositBody("10"), externalId }, key);
    const db = getDb(env);
    await db.execute(
      "UPDATE organization_members SET role = 'viewer' WHERE organization_id=? AND user_id=?",
      [tenant.org.id, tenant.user.id]
    );
    expect((await saveReference("no_access")).status).toBe(403);
    await db.execute(
      "UPDATE organization_members SET role = 'admin' WHERE organization_id=? AND user_id=?",
      [tenant.org.id, tenant.user.id]
    );
    expect((await bind("customer_1", "repeat")).status).toBe(202);
    expect((await bind("api_1", "conflict")).status).toBe(409);
    const history = (await (await dashboard()).json()).data.summary.customerHistory;
    expect(history.references[owner]).toBe("customer_1");
    const ledger = await (await dashboard("transactions?scope=customers&module=earn")).json();
    expect(ledger.data.transactions[0].activityWallet.externalId).toBe("customer_1");
    const rows = await (await dashboard("operations?scope=customers&status=movement")).json();
    expect(Object.values(rows.data.ownerWallets)).toEqual([
      { address: owner, externalId: "customer_1" },
    ]);
    expect(
      await getDb(env).queryMany(
        "SELECT action FROM audit_logs WHERE resource_type='earn_customer_reference' AND resource_id=? ORDER BY ledger_sequence",
        [owner]
      )
    ).toEqual([{ action: "create" }]);
  });

  it("prevents the dashboard from replacing a deposit ID", async () => {
    await externalDeposit(false);
    await observe();
    expect(
      (await request("earn/deposit", "POST", { ...depositBody("10"), externalId: "api_1" }, "bind"))
        .status
    ).toBe(202);
    expect((await saveReference("replacement")).status).toBe(409);
    expect((await (await dashboard()).json()).data.summary.customerHistory.references[owner]).toBe(
      "api_1"
    );
  });

  it("binds an optional opaque reference without changing the operation or accepting reassignment", async () => {
    const body = { ...depositBody("10"), externalId: "customer_12345" };
    const deposit = (key: string, externalId: string) =>
      request("earn/deposit", "POST", { ...body, externalId }, key);
    expect((await deposit("invalid", "name@example.com")).status).toBe(400);
    expect(
      (
        await request(
          "earn/deposit",
          "POST",
          { ...body, source: { walletId: "custody" } },
          "wallet"
        )
      ).status
    ).toBe(400);
    const first = await deposit("first", body.externalId);
    expect(first.status).toBe(202);
    expect(await first.text()).not.toContain(body.externalId);
    const owners = await (await dashboard("operations?scope=customers")).json();
    expect(Object.values(owners.data.ownerWallets)).toEqual([
      { address: owner, externalId: body.externalId },
    ]);
    expect((await deposit("first", "other")).status).toBe(422);
    expect((await deposit("second", body.externalId)).status).toBe(202);
    mocks.build.mockClear();
    expect((await deposit("third", "other")).status).toBe(409);
    expect(mocks.build).not.toHaveBeenCalled();
    expect(await getDb(env).queryMany("SELECT id FROM earn_wallet_transactions")).toHaveLength(2);
    expect((await request("earn/deposit", "POST", depositBody("10"), "fourth")).status).toBe(202);
    expect(
      await getDb(env).queryMany("SELECT owner_address,external_id FROM earn_customer_references")
    ).toEqual([{ owner_address: owner, external_id: body.externalId }]);
    expect(await getDb(env).queryMany("SELECT id FROM operations")).toHaveLength(3);
  });

  it("pages wallet movements past newer unsigned preparations without hiding them from API owners", async () => {
    const { operation } = await externalDeposit(false);
    await observe();
    expect((await request("earn/deposit", "POST", depositBody("12"), "second")).status).toBe(202);
    const path = `operations?ownerAddress=${owner}&limit=1`;
    expect(await (await dashboard(`${path}&includeLegacy=true`)).json()).toMatchObject({
      data: { operations: [{ id: operation.id }], legacyMovements: [], nextCursor: null },
    });
    expect(await (await request(path)).json()).toMatchObject({
      data: { operations: [{ status: "prepared" }], nextCursor: expect.any(String) },
    });
  });

  it("counts the whole prepared route once, even unsigned, only in this project's Customers summary", async () => {
    const operation = await prepare();
    await prepare();
    expect((await request("earn/deposit", "POST", depositBody("100"), "another")).status).toBe(202);
    expect(await routes()).toEqual([
      { owner_address: owner, strategy_id: strategyId, status: "pending" },
    ]);
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: 0 } },
    });
    await refresh();
    expect(mocks.readPositions).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      owner,
      providerReferences: [VAULT],
    });
    expect((await request(customers)).status).toBe(400);
    expect((await dashboard(`${customers}&ownerAddress=${owner}`)).status).toBe(400);
    expect((await dashboard("earn/positions?includeCustomerRoutes=true")).status).toBe(400);
    expect(await (await request(summaryQuery)).json()).toMatchObject({
      data: { summary: { positionCount: 0 } },
    });
    const other = await seedEarnAuthzTenant(env, "customer_other", { environment: "sandbox" });
    expect(await (await dashboard(customers, other)).json()).toMatchObject({
      data: { summary: { positionCount: 0 } },
    });
    expect(mocks.readPositions).toHaveBeenCalledOnce();
    const response = await dashboard();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        positions: [],
        hasMore: false,
        nextCursor: null,
        summary: {
          positionCount: 1,
          walletCount: 1,
          costBasisCoverage: "unknown",
          totalsByStrategy: [
            {
              providerReference: VAULT,
              ownerAddresses: [owner],
              positions: [
                {
                  ownerAddress: owner,
                  createdAt: null,
                  discovered: true,
                  tokenValue: "1100",
                },
              ],
            },
          ],
          totalsByToken: [{ tokenValue: "1100", earned: null, costBasis: null }],
        },
      },
    });
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    expect((await readOperation(await request(`operations/${operation.id}`))).status).toBe(
      "prepared"
    );
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("keeps a reordered mint live and counts only the replaced instrument as unavailable", async () => {
    await prepare();
    await refresh();
    const db = getDb(env);
    await db.execute("UPDATE earn_strategies SET share_mint = ? WHERE id = ?", [VAULT, strategyId]);
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: 1, unavailablePositionCount: 1 } },
    });
    expect(mocks.readPositions).toHaveBeenCalledOnce();

    // Two funded watches can have the same owner and strategy after a sync.
    expect((await request("earn/deposit", "POST", depositBody("10"), "new-share")).status).toBe(
      202
    );
    await db.execute("UPDATE earn_customer_routes SET status = 'active' WHERE share_mint = ?", [
      VAULT,
    ]);
    await db.execute(
      "UPDATE earn_strategies SET share_mint = ?, deposit_mints = ?::jsonb WHERE id = ?",
      [SHARE, JSON.stringify([VAULT, TOKEN]), strategyId]
    );
    const result = await dashboard();
    expect(result.status, await result.clone().text()).toBe(200);
    const { summary } = earnPositionsResponseSchema.parse(await result.json()).data;
    expect(summary).toMatchObject({
      positionCount: 2,
      unavailablePositionCount: 1,
      walletCount: 1,
      totalsByToken: [{ tokenMint: TOKEN, unavailablePositionCount: 1 }],
    });
    expect(summary?.totalsByToken[0]).not.toHaveProperty("tokenValue");
    const positions = summary?.totalsByStrategy[0]?.positions;
    expect(positions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ shareMint: SHARE, tokenValue: "1100" }),
        expect.objectContaining({ shareMint: VAULT, createdAt: null, discovered: true }),
      ])
    );
    expect(new Set(positions?.map(({ id }) => id)).size).toBe(2);
    expect(mocks.readPositions).toHaveBeenCalledTimes(2);
  });

  it("handles a late deposit, an external partial exit, unreadable balances and a full exit", async () => {
    await prepare();
    await refresh(90);
    expect(await routes()).toEqual([expect.objectContaining({ status: "active" })]);
    balance = "0";
    await refresh(100);
    // Keep the watch through the original blockhash but show the live zero.
    expect(await routes()).toEqual([expect.objectContaining({ status: "active" })]);
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: 0 } },
    });
    balance = "5";
    await refresh();
    balance = "2";
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { totalsByToken: [{ tokenValue: "2" }] } },
    });
    balance = "0";
    slot = 149;
    await expect(refresh()).rejects.toThrow("Could not read");
    mocks.readPositions.mockResolvedValueOnce([]);
    await expect(refresh()).rejects.toThrow("Could not read");
    expect(await routes()).toEqual([expect.objectContaining({ status: "active" })]);
    mocks.readPositions.mockRejectedValueOnce(new Error("provider unavailable"));
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: 1, unavailablePositionCount: 1 } },
    });
    slot = 150;
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status: "archived" })]);
    expect(await (await dashboard()).json()).toMatchObject({
      data: {
        summary: {
          walletCount: 0,
          customerHistory: {
            positions: [
              {
                ownerAddress: owner,
                tracked: false,
                deposits: null,
                withdrawals: null,
                earned: null,
              },
            ],
          },
        },
      },
    });
    balance = "500";
    mocks.readPositions.mockClear();
    await refresh();
    expect(mocks.readPositions).not.toHaveBeenCalled();
    await prepare(); // Replaying the same idempotency key cannot restart the retired watch.
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { walletCount: 0 } },
    });
    expect(await routes()).toEqual([expect.objectContaining({ status: "archived" })]);
    expect((await request("earn/deposit", "POST", depositBody("10"), "restart")).status).toBe(202);
    expect(await routes()).toEqual([expect.objectContaining({ status: "pending" })]);
    await refresh();
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { totalsByToken: [{ tokenValue: "500" }] } },
    });
  });

  it.each([true, false])(
    "keeps a prepared route visible after cron hands it to a withdrawal-only claim (observed_holding=%s)",
    async (observed) => {
      await prepare();
      await refresh();
      const position = await getDb(env).transaction((tx) =>
        claimDiscoveredStrategyPosition(
          {
            organizationId: tenant.org.id,
            projectId: tenant.project.id,
            environment: "sandbox",
            provider: "kamino",
            strategyId,
            strategyReference: VAULT,
            tokenMint: TOKEN,
            shareMint: SHARE,
            label: "Test strategy",
            source: { ownerAddress: owner },
          },
          tx
        )
      );
      await refresh();
      expect(await routes()).toEqual([expect.objectContaining({ status: "archived" })]);
      expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 0 });
      // Simulate a handoff before migration 0321. Old archived watches start with no observation flag.
      const db = getDb(env);
      if (!observed) {
        await db.execute(
          "UPDATE earn_customer_routes SET observed_holding=false WHERE owner_address=?",
          [owner]
        );
      }
      expect((await saveReference("legacy_owner")).status).toBe(200);
      mocks.readPositions.mockClear();
      expect(await (await dashboard()).json()).toMatchObject({
        data: {
          positions: [{ id: position.id }],
          summary: {
            customerHistory: { positions: [{ id: position.id, tracked: true, earned: null }] },
            positionCount: 1,
            totalsByToken: [{ tokenValue: "1100", costBasis: null }],
          },
        },
      });
      expect(mocks.readPositions).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        owner,
        providerReferences: [VAULT],
      });
      // A withdrawal records the payout, never the outside deposit that funded it.
      await db.execute(
        `INSERT INTO earn_movements
           (id,organization_id,project_id,environment,provider,execution_model,direction,position_id,
            status,confirmed_at,settled_at,denomination,amount_requested,amount_settled,
            token_amount_settled,owner_address,vault_address,signature,signed_transaction,
            last_valid_block_height,request_id,idempotency_fingerprint,created_at,updated_at)
         SELECT 'external-exit', organization_id, project_id, environment, provider, kind,
            'withdrawal',id,'finalized',sdp_iso_now(),sdp_iso_now(),share_mint,'100','100',
            '105.25',owner_address,vault_address,'exit-signature','AQ==','100','exit','exit',
            '2020-01-01 00:00:00',sdp_iso_now()
         FROM earn_positions WHERE id = ?`,
        [position.id]
      );
      await db.execute("UPDATE earn_positions SET closed_at=sdp_iso_now() WHERE id=?", [
        position.id,
      ]);
      balance = "0";
      expect(await (await dashboard()).json()).toMatchObject({
        data: {
          summary: {
            walletCount: 0,
            customerHistory: {
              references: { [owner]: "legacy_owner" },
              positions: [
                {
                  id: position.id,
                  ownerAddress: owner,
                  deposits: null,
                  withdrawals: "105.25",
                  earned: null,
                  pending: false,
                  firstActivity: "2020-01-01T00:00:00.000Z",
                },
              ],
            },
          },
        },
      });
    }
  );

  it("reads every customer's route in one batched provider read, in the refresh and the summary", async () => {
    await prepare();
    const second = TEST_SOLANA_ADDRESSES.wallet1;
    await getDb(env).execute(
      `INSERT INTO earn_customer_routes
         (build_id, organization_id, project_id, environment, owner_address, strategy_id,
          provider, vault_address, token_mint, share_mint, last_valid_block_height)
       SELECT build_id || '_second', organization_id, project_id, environment, ?, strategy_id,
          provider, vault_address, token_mint, share_mint, last_valid_block_height
       FROM earn_customer_routes`,
      [second]
    );
    const readForOwners = vi.fn(
      async (_ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) => {
        const read = prepareRpcRead({ method: "getMultipleAccounts", params: [[], {}] });
        observeRpcRead(read, { result: { context: { slot } } });
        return {
          snapshots: input.holdings.map(({ owner: holder, providerReference }) => ({
            owner: holder,
            providerReference,
            tokenMint: TOKEN,
            shareMint: SHARE,
            cluster: "devnet" as const,
            shares: balance,
            withdrawableShares: balance,
            tokenValue: balance,
          })),
          failures: [],
        };
      }
    );
    const client: Partial<EarnVaultOwnerBatchProvider> = {
      buildVaultDeposit: vi.fn(),
      readVaultPositions: mocks.readPositions,
      readVaultPositionsForOwners: readForOwners,
      sponsoredPrograms: () => [],
    };
    vi.mocked(executionRegistry.resolveVaultDirectClient, { partial: true }).mockReturnValue(
      client
    );
    const holdings = expect.arrayContaining([
      { owner, providerReference: VAULT },
      { owner: second, providerReference: VAULT },
    ]);

    await refresh();
    expect(readForOwners).toHaveBeenCalledExactlyOnceWith(expect.anything(), { holdings });
    expect(await routes()).toEqual(
      expect.arrayContaining([
        { owner_address: owner, strategy_id: strategyId, status: "active" },
        { owner_address: second, strategy_id: strategyId, status: "active" },
      ])
    );

    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { walletCount: 2, totalsByToken: [{ tokenValue: "2200" }] } },
    });
    expect(readForOwners).toHaveBeenCalledTimes(2);
    expect(readForOwners).toHaveBeenLastCalledWith(expect.anything(), { holdings });
    expect(mocks.readPositions).not.toHaveBeenCalled();
  });

  it("lets /submit take over the same balance without double counting or another broadcast", async () => {
    const operation = await prepare();
    await refresh(90);
    const response = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "submit"
    );
    expect(response.status, await response.clone().text()).toBe(202);
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 1 });
    const other = await seedEarnAuthzTenant(env, "legacy_other", { environment: "sandbox" });
    const path = `operations?includeLegacy=true&ownerAddress=${owner}`;
    expect((await dashboard("operations?includeLegacy=true")).status).toBe(400);
    expect((await dashboard(`${path}&status=active`)).status).toBe(400);
    expect(await (await dashboard(path)).json()).toMatchObject({
      data: { operations: [{ id: operation.id }], legacyMovements: [], nextCursor: null },
    });
    expect(await (await dashboard(path, other)).json()).toMatchObject({
      data: { operations: [], legacyMovements: [], nextCursor: null },
    });
    await refresh();
    expect(await routes()).toHaveLength(1);
    mocks.readPositions.mockClear();
    expect(await (await dashboard()).json()).toMatchObject({
      data: {
        positions: [{ id: expect.stringMatching(/^earn_position_/) }],
        summary: { positionCount: 1, walletCount: 1, totalsByToken: [{ tokenValue: "1100" }] },
      },
    });
    expect(mocks.readPositions).toHaveBeenCalledOnce();
    const finalizedAt = new Date().toISOString();
    await getDb(env).execute(
      "UPDATE earn_movements SET status = 'finalized', confirmed_at = ?, chain_finalized_at = ?, settled_at = ? WHERE owner_address = ?",
      [finalizedAt, finalizedAt, finalizedAt, owner]
    );
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status: "archived" })]);
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: 1 } },
    });
    expect(mocks.broadcast).toHaveBeenCalledOnce();
  });

  it("keeps checking after blockhash expiry, then finds a balance within 24 hours", async () => {
    await prepare();
    balance = "0";
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status: "pending" })]);
    await getDb(env).execute(
      "UPDATE earn_customer_routes SET prepared_at = now() - interval '23 hours'"
    );
    balance = "5";
    await refresh();
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { totalsByToken: [{ tokenValue: "5" }] } },
    });
    expect(clusterRpc.calls.filter(({ method }) => method === "getEpochInfo")).toHaveLength(2);
    expect(mocks.readPositions).toHaveBeenCalledTimes(3);
  });

  it("retires a funded route on a full exit without another 24-hour window", async () => {
    await prepare();
    await refresh(90);
    balance = "0";
    await refresh(100);
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status: "archived" })]);
  });

  it.each([
    ["0", "archived"],
    ["5", "active"],
  ])("retries the final 24-hour check and maps balance %s to %s", async (amount, status) => {
    await prepare();
    const db = getDb(env);
    balance = "0";
    await db.execute(
      "UPDATE earn_customer_routes SET prepared_at = now() - interval '23 hours 55 minutes'"
    );
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status: "pending" })]);

    await db.execute("UPDATE earn_customer_routes SET prepared_at = now() - interval '24 hours'");
    await prepare(); // Replaying the same request cannot extend the window.
    mocks.readPositions.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(refresh()).rejects.toThrow("Could not read");
    expect(await routes()).toEqual([expect.objectContaining({ status: "pending" })]);

    balance = amount;
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status })]);
    if (status === "archived") {
      expect((await saveReference("never_funded")).status).toBe(404);
      expect((await (await dashboard()).json()).data.summary.customerHistory.positions).toEqual([]);
    }
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: status === "active" ? 1 : 0 } },
    });
  });

  it("skips inactive tenants and checks preview access for each project", async () => {
    await prepare();
    const db = getDb(env);
    const other = await seedEarnAuthzTenant(env, "customer_preview", { environment: "sandbox" });
    const allow = (id: string) =>
      db.execute("UPDATE organizations SET settings = ? WHERE id = ?", [
        JSON.stringify({ previewModules: ["earn"] }),
        id,
      ]);
    await allow(other.org.id);
    expect(await claimCustomerRoutes(db, "sandbox", true)).toEqual([]);
    await allow(tenant.org.id);
    await db.execute("UPDATE projects SET status = 'archived' WHERE id = ?", [tenant.project.id]);
    expect(await claimCustomerRoutes(db, "sandbox", true)).toEqual([]);
    await db.execute("UPDATE projects SET status = 'active' WHERE id = ?", [tenant.project.id]);
    expect(await claimCustomerRoutes(db, "sandbox", true)).toHaveLength(1);
    await db.execute("UPDATE organizations SET status = 'deleted' WHERE id = ?", [tenant.org.id]);
    await refresh();
    expect(mocks.readPositions).not.toHaveBeenCalled();
  });

  it("keeps a retired provider visible as unavailable without polling it", async () => {
    await prepare();
    await refresh();
    await getDb(env).execute("UPDATE earn_customer_routes SET provider = 'retired'");
    await getDb(env).execute("UPDATE earn_strategies SET provider = 'retired' WHERE id = ?", [
      strategyId,
    ]);
    vi.mocked(executionRegistry.resolveVaultDirectClient).mockRestore();
    mocks.readPositions.mockClear();
    await refresh();
    expect(await (await dashboard()).json()).toMatchObject({
      data: { summary: { positionCount: 1, unavailablePositionCount: 1 } },
    });
    expect(mocks.readPositions).not.toHaveBeenCalled();
    expect(clusterRpc.calls.filter(({ method }) => method === "getEpochInfo")).toHaveLength(1);
  });

  it("prioritizes new preparations over a full backlog and backs off funded watches", async () => {
    await prepare();
    const db = getDb(env);
    await db.execute(
      `INSERT INTO earn_customer_routes
         (build_id, organization_id, project_id, environment, owner_address, strategy_id,
          provider, vault_address, token_mint, share_mint, last_valid_block_height, status, next_check_at)
       SELECT 'older-' || n, organization_id, project_id, environment, 'owner-' || n, strategy_id,
              provider, vault_address, token_mint, share_mint, last_valid_block_height, 'active', now() - interval '1 hour'
         FROM earn_customer_routes CROSS JOIN generate_series(1, 128) n`
    );
    const batch = await claimCustomerRoutes(db, "sandbox", false);
    expect(batch).toHaveLength(128);
    expect(batch.some((route) => route.owner_address === owner)).toBe(true);
    expect(
      await db.queryOne(
        `SELECT count(*)::int AS deferred FROM earn_customer_routes
        WHERE next_check_at > now() + interval '14 minutes' AND status = 'active'`
      )
    ).toEqual({ deferred: 127 });
    expect(await claimCustomerRoutes(db, "sandbox", false)).toHaveLength(1);
  });

  it("fences an old observation when a new preparation renews the route", async () => {
    await prepare();
    const db = getDb(env);
    expect(await claimCustomerRoutes(db, "production", false)).toEqual([]);
    const [claim] = await claimCustomerRoutes(db, "sandbox", false);
    if (!claim) throw new Error("Missing customer route");
    expect(await claimCustomerRoutes(db, "sandbox", false)).toEqual([]);
    await db.execute("UPDATE earn_customer_routes SET prepared_at = now() - interval '25 hours'");
    expect((await request("earn/deposit", "POST", depositBody("10"), "renew")).status).toBe(202);
    await reconcileCustomerRoutes(db, [{ ...claim, held: true, expired: true }]);
    expect(await routes()).toEqual([expect.objectContaining({ status: "pending" })]);
    balance = "0";
    await refresh();
    expect(await routes()).toEqual([expect.objectContaining({ status: "pending" })]);
    expect(mocks.readPositions).toHaveBeenCalledOnce();
  });
});

async function expectField(response: Response, path: string, reason: string) {
  expect(response.status, await response.clone().text()).toBe(400);
  const { error } = await response.json();
  expect(error).toMatchObject({
    code: "BAD_REQUEST",
    details: { errors: [{ path, reason, message: expect.any(String) }] },
  });
  expect(error.message).not.toMatch(/\n|send SOL/i);
}

describe("Earn request validation", () => {
  async function expectNoPreparation() {
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.withdrawBuild).not.toHaveBeenCalled();
    expect(
      await getDb(env).queryOne(
        `SELECT (SELECT count(*)::int FROM operations) AS operations,
              (SELECT count(*)::int FROM earn_wallet_transactions) AS builds,
              (SELECT count(*)::int FROM idempotency_keys) AS claims`
      )
    ).toEqual({ operations: 0, builds: 0, claims: 0 });
  }

  it.each(["0".repeat(44), "1".repeat(33)])(
    "rejects malformed base58 or a wrong decoded size in both owner filters (%#)",
    async (value) => {
      for (const path of ["earn/positions", "operations"]) {
        await expectField(
          await request(`${path}?ownerAddress=${value}`),
          "ownerAddress",
          "invalid_address"
        );
      }
    }
  );

  it("rejects repeated owner filters instead of silently taking the first address", async () => {
    for (const path of ["earn/positions", "operations"]) {
      await expectField(
        await request(`${path}?ownerAddress=${owner}&ownerAddress=invalid`),
        "ownerAddress",
        "invalid_type"
      );
    }
  });

  it("returns empty lists for a valid off-curve owner but refuses it as a signer", async () => {
    const [pda] = await getProgramDerivedAddress({
      programAddress: MEMO_PROGRAM_ADDRESS,
      seeds: ["earn"],
    });
    for (const [path, key] of [
      ["earn/positions", "positions"],
      ["operations", "operations"],
    ] as const) {
      const response = await request(`${path}?ownerAddress=${pda}`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ data: { [key]: [], nextCursor: null } });
    }

    const source = { ownerAddress: pda };
    for (const fees of [{ feePayer: owner }, { sponsorFees: true }]) {
      const body = { ...depositBody("10"), source, ...fees };
      await expectField(
        await request("earn/deposit", "POST", body, "pda-owner"),
        "source.ownerAddress",
        "invalid_signing_address"
      );
    }
    const positionId = encodeDiscoveredEarnPositionLocator({ strategyId, source });
    await expectField(
      await request("earn/withdraw", "POST", { positionId, amount: { kind: "all" } }, "pda-exit"),
      "positionId",
      "invalid_signing_address"
    );
    await expectField(
      await request("earn/deposit", "POST", { ...depositBody("10"), feePayer: pda }, "pda-payer"),
      "feePayer",
      "invalid_signing_address"
    );
    await expectNoPreparation();
  });

  it.each([
    ["0".repeat(44), "invalid_address"],
    ["1".repeat(32), "invalid_signing_address"],
    [CONFIG_PROGRAM_ADDRESS, "invalid_signing_address"],
    [STAKE_PROGRAM_ADDRESS, "invalid_signing_address"],
    [TOKEN, "invalid_signing_address"],
  ])(
    "rejects unusable deposit sources before building or recording anything (%#)",
    async (ownerAddress, reason) => {
      const body = { ...depositBody("10"), source: { ownerAddress } };
      await expectField(
        await request("earn/deposit", "POST", body, "bad-source"),
        "source.ownerAddress",
        reason
      );
      await expectNoPreparation();
    }
  );

  it("keeps a real signer's fee shortfall distinct from invalid signing addresses", async () => {
    const failure = describeVaultSimulationError("InsufficientFundsForFee", {
      kind: "wallet-pays",
    });
    mocks.build.mockRejectedValueOnce(
      new AppError("BAD_REQUEST", failure.message, { simulation: failure.raw })
    );
    const response = await request("earn/deposit", "POST", depositBody("10"), "short-sol");
    expect(response.status).toBe(400);
    expect(mocks.build).toHaveBeenCalledOnce();
    const { error } = await response.json();
    expect(error.message).toContain("enough SOL");
    expect(error.details).toEqual({ simulation: failure.raw });
  });

  it.each(["ownerAddress", "walletId"])("locates a wrong type in source.%s", async (field) => {
    const body = { ...depositBody("10"), source: { [field]: 123 } };
    await expectField(
      await request("earn/deposit", "POST", body, "invalid-source-type"),
      `source.${field}`,
      "invalid_type"
    );
    await expectNoPreparation();
  });

  it("reports all invalid inputs without making callers parse the summary", async () => {
    const response = await request("earn/discovery?page=0&pageSize=101");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        message: expect.not.stringContaining("\n"),
        details: {
          errors: [
            { path: "page", reason: "too_small" },
            { path: "pageSize", reason: "too_big" },
          ],
        },
      },
    });
  });

  it("explains malformed amounts without returning the validation pattern", async () => {
    const response = await request("earn/deposit", "POST", depositBody("1e6"), "bad-amount");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        message: "Invalid amount.value. Use a decimal amount such as 10.5",
        details: { errors: [{ path: "amount.value", reason: "invalid_format" }] },
      },
    });
  });

  it("uses the same field errors for discovery, positions, operations and nested amounts", async () => {
    await expectField(await request("earn/discovery?minApy=2&maxApy=1"), "minApy", "invalid_value");
    await expectField(
      await request("earn/discovery?depositMint=invalid"),
      "depositMint",
      "invalid_address"
    );
    await expectField(await request("earn/positions?discover=true"), "discover", "invalid_value");
    await expectField(await request("operations?limit=101"), "limit", "too_big");
    await expectField(
      await request("operations?unexpected=true"),
      "unexpected",
      "unrecognized_key"
    );
    await expectField(
      await request("earn/deposit", "POST", depositBody("0"), "zero"),
      "amount.value",
      "invalid_value"
    );
    await expectField(
      await request(
        "earn/withdraw",
        "POST",
        {
          positionId: "position",
          amount: { kind: "shares", value: "0" },
        },
        "zero-shares"
      ),
      "amount.value",
      "invalid_value"
    );
    await expectNoPreparation();
  });
});

async function seedOwnerPosition() {
  mocks.withdrawalEnabled = true;
  const positionId = generateEarnPositionId();
  await getDb(env).execute(
    `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
         kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
         VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
    [positionId, tenant.org.id, tenant.project.id, owner, VAULT, SHARE, TOKEN]
  );
  return positionId;
}

describe("embedded Earn sponsorship", () => {
  async function configureSponsor() {
    const sponsor = await generateKeyPair();
    const payer = await getAddressFromPublicKey(sponsor.publicKey);
    requestEnv = {
      ...env,
      EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
      KORA_DEVNET_URL: "https://kora-devnet.mock.invalid",
    };
    const getFeePayer = vi.fn(async () => payer);
    const signAsFeePayer = vi.fn(async (bytes: Uint8Array) => {
      const tx = await partiallySignTransaction([sponsor], getTransactionDecoder().decode(bytes));
      return Uint8Array.from(getTransactionEncoder().encode(tx));
    });
    vi.spyOn(sponsorshipService, "createSponsorshipFeePayment").mockReturnValue({
      providerId: "kora",
      getFeePayer,
      signAsFeePayer,
      getSponsorshipConfiguration: vi.fn(),
      prepareOwnedSubmission: vi.fn(),
    });
    ({ unsigned, signed } = await transaction("embedded", undefined, payer));
    return { signAsFeePayer, getFeePayer, payer, sponsor };
  }

  async function setupSponsor(withdraw = false) {
    const payment = await configureSponsor();
    const body = withdraw
      ? { positionId: await seedOwnerPosition(), amount: { kind: "shares", value: "10" } }
      : depositBody("10");
    const prepared = await request(
      withdraw ? "earn/withdraw" : "earn/deposit",
      "POST",
      { ...body, sponsorFees: true },
      "prepare-sponsored"
    );
    expect(prepared.status, await prepared.clone().text()).toBe(202);
    const op = await readOperation(prepared);
    expect(op.nextAction).toMatchObject({ type: "sign_transaction", transaction: unsigned });
    expect(op.terms.fees).toMatchObject([{ kind: "network_sponsored" }]);
    expect(op.intent.sponsorFees).toBe(true);
    expect(
      await getDb(env).queryOne(
        "SELECT jsonb_exists(intent, 'sponsorFees') AS leaked, sponsor_fees FROM operations WHERE id = ?",
        [op.id]
      )
    ).toEqual({ leaked: false, sponsor_fees: true });
    const submit = (bytes = signed, key = "submit-sponsored") =>
      request(`operations/${op.id}/submit`, "POST", action(op, bytes), key);
    const advance = () =>
      runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          reconcileOperations(requestEnv)
        )
      );
    return { op, submit, advance, ...payment };
  }

  it.each(["global", "organization", "project"] as const)(
    "refuses preparation before requesting a signature when the %s budget is disabled",
    async (scopeType) => {
      const { getFeePayer, signAsFeePayer } = await configureSponsor();
      requestEnv.SDP_DEPLOYMENT_MODE = "managed";
      const scopeIds = { global: null, organization: tenant.org.id, project: tenant.project.id };
      await new SponsorshipBudgetRepository(getDb(env)).upsertPolicy({
        network: "devnet",
        scopeType,
        scopeId: scopeIds[scopeType],
        enabled: false,
        perTransactionLamports: 10000,
        hourlyLamports: 20000,
        dailyLamports: 30000,
        operator: "test",
        reason: "pause sponsorship",
      });
      const response = await request(
        "earn/deposit",
        "POST",
        { ...depositBody("10"), sponsorFees: true },
        "disabled"
      );
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.text()).toContain("sponsorship is disabled");
      expect(mocks.build).not.toHaveBeenCalled();
      expect(getFeePayer).not.toHaveBeenCalled();
      expect(signAsFeePayer).not.toHaveBeenCalled();
    }
  );

  it("ends the operation on a definitive budget disable after acceptance", async () => {
    const { op, submit, advance, signAsFeePayer } = await setupSponsor();
    expect((await submit()).status).toBe(202);
    signAsFeePayer.mockRejectedValueOnce(new SponsorshipDisabledError());
    await advance();
    await advance();
    expect(await readOperation(await request(`operations/${op.id}`))).toMatchObject({
      status: "failed",
      error: {
        code: "SIGNING_REJECTED",
        message: expect.stringContaining("sponsorship is disabled"),
      },
    });
    expect(signAsFeePayer).toHaveBeenCalledOnce();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each(["deposit", "withdraw"])(
    "co-signs the owner's exact %s once, in the worker",
    async (kind) => {
      const { op, submit, advance, signAsFeePayer } = await setupSponsor(kind === "withdraw");
      const accepted = await submit();
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      expect(signAsFeePayer).not.toHaveBeenCalled();
      const attempt = () =>
        getDb(env).queryOne(
          `SELECT auth.stage, auth.owner_signed_transaction, a.signature, a.signed_transaction
           FROM operation_attempts a JOIN operation_attempt_owner_signatures auth ON auth.attempt_id = a.id
           WHERE a.operation_id = ?`,
          [op.id]
        );
      expect(await attempt()).toMatchObject({
        stage: "owner_signed",
        owner_signed_transaction: signed,
        signature: null,
        signed_transaction: null,
      });
      await advance();
      expect(signAsFeePayer).toHaveBeenCalledOnce();
      expect(await attempt()).toMatchObject({
        stage: "sponsored",
        owner_signed_transaction: signed,
        signature: expect.any(String),
        signed_transaction: expect.any(String),
      });
      expect(mocks.broadcast).toHaveBeenCalledOnce();
      expect((await submit()).status).toBe(202);
      expect(signAsFeePayer).toHaveBeenCalledOnce();
    }
  );

  it("refuses altered messages, missing signatures and filled sponsor slots before acceptance", async () => {
    const { submit, payer, sponsor, signAsFeePayer } = await setupSponsor();
    const complete = await partiallySignTransaction(
      [sponsor],
      getTransactionDecoder().decode(Buffer.from(signed, "base64"))
    );
    const badSignature = Buffer.from(signed, "base64");
    badSignature[65] ^= 1;
    const invalid = [
      unsigned,
      badSignature.toString("base64"),
      (await transaction("embedded", VAULT, payer)).signed,
      (await transaction("different", undefined, payer)).signed,
      Buffer.from(getTransactionEncoder().encode(complete)).toString("base64"),
    ];
    await expectField(
      await submit("AQID", "undecodable-sponsored"),
      "signedTransaction",
      "invalid_format"
    );
    for (const [index, bytes] of invalid.entries()) {
      const refused = await submit(bytes, `invalid-sponsored-${index}`);
      await expectField(refused, "signedTransaction", "invalid_value");
    }
    expect(signAsFeePayer).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each(["expired", "rotated", "disabled"])(
    "stops an %s sponsorship before signing",
    async (reason) => {
      const { op, submit, advance, signAsFeePayer, getFeePayer } = await setupSponsor();
      expect((await submit()).status).toBe(202);
      if (reason === "expired")
        vi.mocked(observationRpc.createOperationObservationRpc).mockReturnValue({
          confirmedHeight: async () => 101n,
          hasSignature: async () => false,
          unsentVerdict: async () => "pending",
        });
      if (reason === "rotated") getFeePayer.mockResolvedValue(address(VAULT));
      if (reason === "disabled") requestEnv.EARN_VAULT_FEE_SPONSORSHIP_ENABLED = "false";
      await advance();
      expect(await readOperation(await request(`operations/${op.id}`))).toMatchObject({
        status: "failed",
        error: { code: reason === "expired" ? "TRANSACTION_EXPIRED" : "SIGNING_REJECTED" },
      });
      expect(signAsFeePayer).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();
    }
  );

  it("withholds sponsorship when cancellation is recorded alongside acceptance", async () => {
    const { op, submit, advance, signAsFeePayer } = await setupSponsor();
    expect((await submit()).status).toBe(202);
    // The HTTP API refuses a fresh cancellation after acceptance. Exercise
    // the worker recovery state when a cancellation has already been recorded.
    await getDb(env).execute(
      "UPDATE operations SET cancel_requested_at = sdp_iso_now() WHERE id = ?",
      [op.id]
    );
    await advance();
    expect((await readOperation(await request(`operations/${op.id}`))).status).toBe("cancelled");
    expect(signAsFeePayer).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("keeps an explicit opt-out readable by previous API and dashboard versions", async () => {
    const response = await request(
      "earn/deposit",
      "POST",
      { ...depositBody("10"), sponsorFees: false },
      "opt-out"
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const op = await readOperation(response);
    expect(op.intent).not.toHaveProperty("sponsorFees");
    expect(
      await getDb(env).queryOne("SELECT intent, sponsor_fees FROM operations WHERE id = ?", [op.id])
    ).toEqual({ intent: { kind: "earn.deposit", ...depositBody("10") }, sponsor_fees: null });
  });

  it("keeps the owner as payer when an eligible app omits sponsorFees", async () => {
    requestEnv = {
      ...env,
      EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
      KORA_DEVNET_URL: "https://kora-devnet.mock.invalid",
    };
    const sponsor = vi.spyOn(sponsorshipService, "createSponsorshipFeePayment");
    const response = await request("earn/deposit", "POST", depositBody("10"), "owner-pays");
    expect(response.status, await response.clone().text()).toBe(202);
    const op = await readOperation(response);
    expect(op.intent).not.toHaveProperty("sponsorFees");
    expect(sponsor).not.toHaveBeenCalled();
  });

  it("rejects disabled sponsorship, partner payers and custody overrides", async () => {
    requestEnv = { ...env, EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "false" };
    const walletId = await seedOperationCustodyWallet("embedded");
    for (const [index, extra] of [{}, { feePayer: VAULT }, { source: { walletId } }].entries()) {
      const response = await request(
        "earn/deposit",
        "POST",
        { ...depositBody("10"), sponsorFees: true, ...extra },
        `unsupported-${index}`
      );
      expect(response.status, await response.clone().text()).toBe(400);
      if ("feePayer" in extra || "source" in extra) {
        expect(await response.json()).toMatchObject({
          error: { details: { errors: [{ path: "sponsorFees", reason: "invalid_value" }] } },
        });
      }
    }
    expect(mocks.build).not.toHaveBeenCalled();
  });
});

describe("Earn core operation HTTP flow", () => {
  it("refuses an eligibility read for a wallet outside the API key's binding", async () => {
    const walletId = await seedOperationCustodyWallet("eligibility_unbound");
    await getDb(env).execute("UPDATE api_keys SET wallet_scope = 'selected' WHERE id = ?", [
      apiKey.id,
    ]);
    const check = vi.spyOn(depositEligibility, "readVaultDepositEligibility");
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`
    );
    expect(response.status, await response.clone().text()).toBe(403);
    expect(check).not.toHaveBeenCalled();
  });

  it("preserves RPC_UNAVAILABLE and Retry-After on eligibility reads", async () => {
    const walletId = await seedOperationCustodyWallet("eligibility_rpc");
    vi.spyOn(depositEligibility, "readVaultDepositEligibility").mockRejectedValueOnce(
      new RpcUnavailableError("upstream_unavailable", "RPC unavailable", { cluster: "devnet" })
    );
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(await response.json()).toMatchObject({
      error: { code: "RPC_UNAVAILABLE", details: { reason: "upstream_unavailable" } },
    });
  });
  it("reads wallet deposit eligibility without preparing, signing or broadcasting", async () => {
    const walletId = await seedOperationCustodyWallet("eligibility");
    const check = vi
      .spyOn(depositEligibility, "readVaultDepositEligibility")
      .mockResolvedValue({ eligible: false, reason: "Unavailable for this wallet and fund" });
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      data: { eligible: false, reason: "Unavailable for this wallet and fund" },
    });
    expect(check).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ environment: "sandbox" }),
      { providerReference: VAULT, owner }
    );
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("checks requested swap mints only for an eligible dashboard wallet", async () => {
    await seedAdmittedMainnetStrategy();
    const walletId = await seedOperationCustodyWallet("swap_routes", "production");
    const usdt = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
    const pyusd = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
    const path = `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}&swapMints=${usdt},${pyusd}`;
    const check = vi
      .spyOn(swapRoutes, "checkDepositSwapRoutes")
      .mockResolvedValue({ swapMints: [usdt], unavailable: [pyusd] });
    const verdict = vi
      .spyOn(depositEligibility, "readVaultDepositEligibility")
      .mockResolvedValue({ eligible: true });
    const dashboard = () =>
      app.request(
        `/v1/${path}`,
        { headers: clerkHeaders(tenant.token, tenant.project.id) },
        requestEnv
      );
    const response = await dashboard();
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).data).toEqual({
      eligible: true,
      swapMints: [usdt],
      unverifiedSwapMints: [pyusd],
    });
    expect(check).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        depositMint: TOKEN,
        execution: { mode: "sync" },
        requested: [usdt, pyusd],
      })
    );
    expect((await (await request(path)).json()).data).toEqual({ eligible: true });
    verdict.mockResolvedValue({ eligible: false });
    expect((await (await dashboard()).json()).data).toEqual({ eligible: false });
    expect(check).toHaveBeenCalledOnce();
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it("shows a verified freeze only to the dashboard session for the custody wallet", async () => {
    const walletId = await seedOperationCustodyWallet("frozen_fund");
    const path = `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`;
    const reason = EARN_DEPOSIT_INELIGIBLE_MESSAGE;
    vi.spyOn(depositEligibility, "readVaultDepositEligibility").mockResolvedValue({
      eligible: false,
      reason,
      restriction: "fund_frozen",
    });
    const dashboard = await app.request(
      `/v1/${path}`,
      { headers: clerkHeaders(tenant.token, tenant.project.id) },
      requestEnv
    );
    expect(dashboard.status, await dashboard.clone().text()).toBe(200);
    expect(dashboard.headers.get("Cache-Control")).toBe("no-store");
    expect(await dashboard.json()).toMatchObject({
      data: { eligible: false, reason, restriction: "fund_frozen" },
    });
    const partner = await request(path);
    expect(partner.status).toBe(200);
    expect((await partner.json()).data).toEqual({ eligible: false, reason });
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it("allows a same-key retry after a deposit eligibility conflict clears", async () => {
    mocks.build.mockRejectedValueOnce(depositEligibility.depositIneligible("wisdomtree", owner));
    const refused = await request("earn/deposit", "POST", depositBody("10"), "blocked-fund");
    expect(refused.status, await refused.clone().text()).toBe(409);
    const body = await refused.json();
    expect(body.error.code).toBe("CONFLICT");
    expect(body.error.message).toBe(EARN_DEPOSIT_INELIGIBLE_MESSAGE);
    expect(body.error.details).toEqual({
      provider: "wisdomtree",
      owner,
      reason: "deposit_ineligible",
    });
    const retry = await request("earn/deposit", "POST", depositBody("10"), "blocked-fund");
    expect(retry.status, await retry.clone().text()).toBe(202);
    expect(mocks.build).toHaveBeenCalledTimes(2);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("keeps the original custody preparation when refresh finds an ineligible wallet", async () => {
    const walletId = await seedOperationCustodyWallet("blocked_refresh");
    const deposit = await readOperation(
      await request(
        "earn/deposit",
        "POST",
        { strategyId, source: { walletId }, amount: { mint: TOKEN, value: "10" } },
        "initial-custody-deposit"
      )
    );
    const refresh = () =>
      request(
        `operations/${deposit.id}/refresh`,
        "POST",
        { actionId: deposit.actionId, version: deposit.version },
        "blocked-refresh"
      );
    mocks.build.mockRejectedValueOnce(depositEligibility.depositIneligible("wisdomtree", owner));
    const refused = await refresh();
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "deposit_ineligible" } },
    });
    const retry = await refresh();
    expect(retry.status, await retry.clone().text()).toBe(202);
    expect(await readOperation(retry)).toMatchObject({ version: deposit.version + 1 });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("does not inspect another project's wallet for eligibility", async () => {
    const other = await seedEarnAuthzTenant(env, "eligibility_other", { environment: "sandbox" });
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: other.org.id,
      projectId: other.project.id,
      provider: "privy",
      id: "cwlt_other_eligibility",
      walletId: "privy_other_eligibility",
      publicKey: owner,
    });
    const check = vi.spyOn(depositEligibility, "readVaultDepositEligibility");
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=cwlt_other_eligibility`
    );
    expect(response.status).toBe(404);
    expect(check).not.toHaveBeenCalled();
  });

  it("requires earn.read before revealing wallet eligibility", async () => {
    const key = await seedEarnApiKey(env, tenant, {
      id: "eligibility_no_read",
      grants: ["wallets.read"],
      environment: "sandbox",
    });
    const check = vi.spyOn(depositEligibility, "readVaultDepositEligibility");
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=missing`,
      "GET",
      undefined,
      undefined,
      key
    );
    expect(response.status).toBe(403);
    expect(check).not.toHaveBeenCalled();
  });

  it("fails the eligibility read closed on an upstream outage", async () => {
    const walletId = await seedOperationCustodyWallet("eligibility_outage");
    vi.spyOn(depositEligibility, "readVaultDepositEligibility").mockRejectedValue(
      new AppError("SERVICE_UNAVAILABLE", "Eligibility unavailable")
    );
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`
    );
    expect(response.status).toBe(503);
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("refuses a wallet the runtime cannot execute before calling the issuer", async () => {
    const walletId = await seedOperationCustodyWallet("eligibility_disabled_provider");
    // The wallet lookup still returns the active row after its custody
    // provider was disabled; the shared runtime check is what keeps this read
    // from approving a wallet that preparation immediately rejects.
    await setOrganizationProviderOverrides(getDb(env), tenant.org.id, {
      custody: { privy: false },
    });
    const check = vi.spyOn(depositEligibility, "readVaultDepositEligibility");
    const response = await request(
      `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`
    );
    expect(response.status, await response.clone().text()).toBe(400);
    expect(check).not.toHaveBeenCalled();
  });

  it("meters eligibility separately from position reads before querying the provider", async () => {
    const start = Math.floor(Date.now() / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    vi.spyOn(Date, "now").mockReturnValue(start + 30_000);
    const walletId = await seedOperationCustodyWallet("eligibility_quota");
    const check = vi
      .spyOn(depositEligibility, "readVaultDepositEligibility")
      .mockResolvedValue({ eligible: true });
    const path = `earn/deposit-eligibility?strategyId=${strategyId}&walletId=${walletId}`;
    await seedRateLimit(
      env,
      `metered:earn-deposit-eligibility:org:${tenant.org.id}:key:${apiKey.id}`,
      29
    );

    const last = await request(path);
    expect(last.status, await last.clone().text()).toBe(200);
    expect(last.headers.get("X-RateLimit-Limit")).toBe("30");
    expect(last.headers.get("X-RateLimit-Remaining")).toBe("0");
    const response = await request(path);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(check).toHaveBeenCalledTimes(1);

    const positions = await request("earn/positions");
    expect(positions.status, await positions.clone().text()).toBe(200);
    expect(positions.headers.get("X-RateLimit-Limit")).toBe("30");
    expect(positions.headers.get("X-RateLimit-Remaining")).toBe("29");
  });

  it("hides under-$10M mainnet vaults and refuses new deposits while retaining withdrawals", async () => {
    const reference = await seedMainnetTvl(9_999_999.99);
    vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
    vi.mocked(admission.assertVaultDepositAdmissible).mockRestore();
    vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
    const discovery = await request("earn/discovery?provider=kamino");
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({ data: { strategies: [], total: 0 } });
    const catalogueResponse = await request(
      "earn/discovery?provider=kamino&includeCatalogueOnly=true"
    );
    expect(catalogueResponse.status).toBe(200);
    expect(await catalogueResponse.json()).toMatchObject({
      data: {
        total: 1,
        strategies: [
          {
            id: strategyId,
            capabilities: { deposit: false, depositUnavailableReason: "catalogue_only" },
          },
        ],
      },
    });
    const refused = await request("earn/deposit", "POST", depositBody("10"), "small-vault-deposit");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { reason: "catalogue_only" } },
    });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();

    await expectHoldingCanWithdraw(reference);
  });

  async function expectHoldingCanWithdraw(reference: string) {
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
      kind, owner_address, strategy_id, strategy_reference, vault_address, share_mint,
      token_mint, label, activated_at)
      VALUES (?, ?, ?, 'production', 'kamino', 'vault_direct', ?, ?, ?, ?, ?, ?, 'Existing holding', sdp_iso_now())`,
      [
        positionId,
        tenant.org.id,
        tenant.project.id,
        owner,
        strategyId,
        reference,
        reference,
        SHARE,
        TOKEN,
      ]
    );
    mocks.withdrawalEnabled = true;
    const withdrawal = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "10" } },
      "existing-holding-withdrawal"
    );
    expect(withdrawal.status, await withdrawal.clone().text()).toBe(202);
    expect(mocks.withdrawBuild).toHaveBeenCalledOnce();
  }

  it("hides a paused strategy until the operator resumes deposits", async () => {
    const reference = await seedAdmittedMainnetStrategy();
    await changeStrategyPause("pause");
    const path = "earn/discovery?provider=kamino&includeCatalogueOnly=true";
    const hidden = await request(path);
    expect(await hidden.json()).toMatchObject({ data: { strategies: [], total: 0 } });
    const refused = await request("earn/deposit", "POST", depositBody("10"), "during-pause");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { strategyId, status: "paused" } },
    });
    expect(mocks.build).not.toHaveBeenCalled();

    await expectHoldingCanWithdraw(reference);
    await changeStrategyPause("resume");
    const visible = await request(path);
    expect(await visible.json()).toMatchObject({
      data: { strategies: [{ id: strategyId, capabilities: { deposit: true } }], total: 1 },
    });
    await prepare();
    expect(mocks.build).toHaveBeenCalledOnce();
  });

  const depositStops = [
    {
      change: "a TVL drop",
      apply: () => updateMainnetTvl(9_999_999.99),
      details: { reason: "catalogue_only", catalogueReason: "low_tvl" },
    },
    {
      change: "an operator pause",
      apply: () => changeStrategyPause("pause"),
      details: { status: "paused" },
    },
  ];

  it.each(depositStops)("refuses submit after $change", async ({ apply, details }) => {
    await seedAdmittedMainnetStrategy();
    const operation = await prepare();
    await apply();
    const refused = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "submit-after-stop"
    );
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details },
    });
    expect(
      await getDb(env).queryOne<{ attempts: number }>(
        "SELECT count(*)::int AS attempts FROM operation_attempts WHERE operation_id=?",
        [operation.id]
      )
    ).toEqual({ attempts: 0 });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each(depositStops)("stops worker broadcast after $change", async ({ apply }) => {
    await seedAdmittedMainnetStrategy();
    const operation = await prepare();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "accepted-before-stop"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    await apply();
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "production" }, () =>
        reconcileOperations(env)
      )
    );
    // Exposed owner-signed bytes can still land outside SDP. Refuse sending,
    // retain the original attempt and observe it until nonexecution is proven.
    expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
      status: "awaiting_signature",
      nextAction: { type: "wait" },
      error: { code: "DEPOSIT_REFUSED" },
    });
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("refuses a deposit when a slow catalogue write lands after a below-floor metrics write", async () => {
    await seedMainnetTvl(10_000_000);
    await interleaveLateCatalogueAboveFloor();
    vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
    vi.mocked(admission.assertVaultDepositAdmissible).mockRestore();
    const refused = await request("earn/deposit", "POST", depositBody("10"), "late-catalogue");
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { details: { reason: "catalogue_only", catalogueReason: "low_tvl" } },
    });
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it("refuses submit when a slow catalogue write lands after a below-floor metrics write", async () => {
    await seedMainnetTvl(10_000_000);
    const operation = await prepare();
    await interleaveLateCatalogueAboveFloor();
    vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
    vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
    const refused = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "late-catalogue-submit"
    );
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { details: { reason: "catalogue_only", catalogueReason: "low_tvl" } },
    });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("refuses worker broadcast when a slow catalogue write lands after a below-floor metrics write", async () => {
    await seedMainnetTvl(10_000_000);
    const operation = await prepare();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "accepted-before-late-catalogue"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    await interleaveLateCatalogueAboveFloor();
    vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
    vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "production" }, () =>
        reconcileOperations(env)
      )
    );
    expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
      error: { code: "DEPOSIT_REFUSED" },
    });
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("refuses a deposit on figures its source stopped refreshing", async () => {
    await seedMainnetTvl(50_000_000);
    await getDb(env).execute(
      "UPDATE earn_strategies SET metrics_observed_at = now() - interval '1 hour' WHERE id = ?",
      [strategyId]
    );
    vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
    vi.mocked(admission.assertVaultDepositAdmissible).mockRestore();
    const discovery = await request("earn/discovery?provider=kamino");
    expect(await discovery.json()).toMatchObject({ data: { strategies: [], total: 0 } });
    const refused = await request("earn/deposit", "POST", depositBody("10"), "stale-figures");
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { details: { reason: "catalogue_only", catalogueReason: "stale_tvl" } },
    });
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it("hides Ondo and refuses deposits while a disabled, delisted holding can still withdraw", async () => {
    await seedOperationScope("production");
    expect(earnShelf.isEarnProviderOnShelf("ondo")).toBe(false);
    // Exercise the real shared policy; only provider transaction I/O stays stubbed.
    vi.mocked(catalogue.isStrategyRowOnShelf).mockRestore();
    vi.mocked(admission.assertVaultDepositAdmissible).mockRestore();
    vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
    const usdy = wellKnownMint("USDY", "mainnet-beta");
    if (usdy === undefined) throw new Error("Expected the mainnet USDY deployment");
    const strategy = await createPostgresEarnRepository(getDb(env)).upsertStrategy({
      observedAt: new Date().toISOString(),
      provider: "ondo",
      providerReference: usdy,
      name: "Ondo USDY",
      sourceKind: "rwa",
      underlyingSource: null,
      depositMints: [TOKEN],
      shareMint: usdy,
      apyType: "variable",
      currentApy: "0.04",
      liquidityTerm: "instant",
      redemptionDelayDays: null,
      riskMetadata: {},
      status: "active",
      hostCluster: "mainnet-beta",
      environment: "production",
    });
    if (strategy === null) throw new Error("Expected the indexed Ondo strategy");
    await getDb(env).execute("UPDATE organizations SET settings = ? WHERE id = ?", [
      JSON.stringify({
        enableProductionProject: true,
        providerOverrides: { earn: { ondo: false } },
      }),
      tenant.org.id,
    ]);
    const discovery = await request("earn/discovery?provider=ondo");
    expect(discovery.status, await discovery.clone().text()).toBe(200);
    expect(await discovery.json()).toMatchObject({ data: { strategies: [], total: 0 } });
    const deposit = await request(
      "earn/deposit",
      "POST",
      {
        strategyId: strategy.id,
        source: { ownerAddress: owner },
        amount: { mint: TOKEN, value: "10" },
      },
      "hidden-ondo-deposit"
    );
    expect(deposit.status, await deposit.clone().text()).toBe(400);
    expect(await deposit.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { reason: "catalogue_only" } },
    });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();

    await getDb(env).execute("UPDATE earn_strategies SET status = 'deprecated' WHERE id = ?", [
      strategy.id,
    ]);
    await getDb(env).execute("UPDATE organizations SET settings = ? WHERE id = ?", [
      JSON.stringify({
        enableProductionProject: false,
        providerOverrides: { earn: { ondo: false } },
      }),
      tenant.org.id,
    ]);
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, owner_address, strategy_id, strategy_reference, vault_address, share_mint,
       token_mint, label, activated_at)
       VALUES (?, ?, ?, 'production', 'ondo', 'vault_direct', ?, ?, ?, ?, ?, ?,
       'Existing USDY holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, owner, strategy.id, usdy, usdy, usdy, TOKEN]
    );
    mocks.withdrawalEnabled = true;
    const withdrawal = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "10" } },
      "hidden-ondo-withdrawal"
    );
    expect(withdrawal.status, await withdrawal.clone().text()).toBe(202);
    const operation = await readOperation(withdrawal);
    expect(operation.nextAction).toMatchObject({ type: "sign_transaction", transaction: unsigned });
    expect(mocks.withdrawBuild).toHaveBeenCalledExactlyOnceWith(
      env,
      expect.objectContaining({
        provider: "ondo",
        positionId,
        ownerAddress: owner,
        vaultAddress: usdy,
      })
    );
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "submit-hidden-ondo-withdrawal"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "production" }, () =>
        reconcileOperations(env)
      )
    );
    expect((await readOperation(await request(`operations/${operation.id}`))).status).toBe(
      "submitted"
    );
    expect(mocks.broadcast).toHaveBeenCalledOnce();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(await getDb(env).queryMany("SELECT provider, direction FROM earn_movements")).toEqual([
      { provider: "ondo", direction: "withdrawal" },
    ]);
  });

  it("refuses to submit a deposit whose strategy left the shelf, before any attempt", async () => {
    const operation = await prepare();
    vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
    vi.mocked(catalogue.isStrategyRowOnShelf).mockReturnValue(false);
    const refused = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "off-shelf-submit"
    );
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { reason: "catalogue_only" } },
    });
    expect(
      await getDb(env).queryOne<{ attempts: number }>(
        "SELECT count(*)::int AS attempts FROM operation_attempts WHERE operation_id=?",
        [operation.id]
      )
    ).toEqual({ attempts: 0 });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("refuses a queued deposit after its provider is hidden without broadcasting exposed bytes", async () => {
    const operation = await prepare();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "queued-before-hide"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    expect((await readOperation(accepted)).status).toBe("queued");
    expect(mocks.broadcast).not.toHaveBeenCalled();
    // The fixture vault stays on the shelf, so the provider gate alone refuses
    // in the real shared admission the worker re-checks before signing.
    vi.mocked(admission.assertRecordedStrategyDepositAdmitted).mockRestore();
    vi.spyOn(earnShelf, "isEarnProviderOnShelf").mockReturnValue(false);
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
      status: "awaiting_signature",
      error: { code: "DEPOSIT_REFUSED" },
    });
    expect(
      await getDb(env).queryOne<{ observation_only: boolean; signed_transaction: string }>(
        "SELECT observation_only, signed_transaction FROM operation_attempts WHERE operation_id=?",
        [operation.id]
      )
    ).toEqual({ observation_only: true, signed_transaction: signed });
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(await unfinishedCounts()).toEqual({ movements: 0, positions: 0 });
  });

  it.each(["true", "false"])(
    "blocks production deposit submissions and refreshes after entitlement loss with sandbox access %s",
    async (sandboxAllowed) => {
      requestEnv = { ...env, SDP_ALLOW_SANDBOX_PROJECTS: sandboxAllowed };
      await seedOperationScope("production");
      const walletId = await seedOperationCustodyWallet("production_entitlement", "production");
      mocks.withdrawalEnabled = true;
      mocks.transactionHandle.mockResolvedValue({ kind: "signer" });
      const rawSigner = await createSignerFromKeyPair(keyPair);
      const providerSign = vi.fn(rawSigner.signTransactions);
      // Keep the actual custody admission wrapper and live database decision;
      // only the provider's signing port uses the generated test key.
      mocks.sign.mockImplementation(
        async (
          { organizationId, projectId, custodyWalletId }: CustodyWalletRef,
          movement: MovementId
        ) => {
          const scope = { organizationId, projectId };
          const subject = { custodyWalletId };
          return keychainTestSigner(
            { address: rawSigner.address, signTransactions: providerSign },
            "privy",
            admissionCheck(
              async () =>
                decideMovement(
                  movement,
                  await readMoneyAdmissionFacts(requestEnv, scope, movement, subject),
                  subject
                ),
              { ...scope, ...subject, movement, provider: "privy", credential: null }
            )
          );
        }
      );
      const depositBody = {
        strategyId,
        source: { walletId },
        amount: { mint: TOKEN, value: "10" },
      };
      const prepared = await request("earn/deposit", "POST", depositBody, "production-deposit");
      expect(prepared.status, await prepared.clone().text()).toBe(202);
      const deposit = await readOperation(prepared);
      const accepted = await request(
        `operations/${deposit.id}/submit`,
        "POST",
        { actionId: deposit.actionId, version: deposit.version },
        "queue-production-deposit"
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      expect((await readOperation(accepted)).status).toBe("queued");
      const cancellable = await readOperation(
        await request("earn/deposit", "POST", depositBody, "cancel-production-deposit")
      );
      await getDb(env).execute("UPDATE organizations SET settings = ? WHERE id = ?", [
        JSON.stringify({ enableProductionProject: false }),
        tenant.org.id,
      ]);

      const refused = await request("earn/deposit", "POST", depositBody, "production-after-loss");
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: { message: "Production is not enabled for this organization" },
      });
      const buildsBeforeRefusal = mocks.build.mock.calls.length;
      for (const route of ["submit", "refresh"]) {
        const response = await request(
          `operations/${cancellable.id}/${route}`,
          "POST",
          { actionId: cancellable.actionId, version: cancellable.version },
          `${route}-after-production-loss`
        );
        expect(response.status, await response.clone().text()).toBe(403);
        expect(await response.json()).toMatchObject({
          error: { message: "Production is not enabled for this organization" },
        });
      }
      expect(mocks.build).toHaveBeenCalledTimes(buildsBeforeRefusal);
      expect(
        await getDb(env).queryOne(
          "SELECT count(*)::int AS count FROM operation_attempts WHERE operation_id = ?",
          [cancellable.id]
        )
      ).toEqual({ count: 0 });
      expect((await request("operations")).status).toBe(200);
      expect((await readOperation(await request(`operations/${deposit.id}`))).status).toBe(
        "queued"
      );
      const cancelled = await request(
        `operations/${cancellable.id}/cancel`,
        "POST",
        {},
        "cancel-after-production-loss"
      );
      expect(cancelled.status, await cancelled.clone().text()).toBe(200);
      expect((await readOperation(cancelled)).status).toBe("cancelled");

      const positionId = generateEarnPositionId();
      await getDb(env).execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
      kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
      VALUES (?, ?, ?, 'production', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Existing holding', sdp_iso_now())`,
        [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
      );
      const exitResponse = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "10" } },
        "exit-after-production-loss"
      );
      expect(exitResponse.status, await exitResponse.clone().text()).toBe(202);
      const exit = await readOperation(exitResponse);
      const exitAccepted = await request(
        `operations/${exit.id}/submit`,
        "POST",
        { actionId: exit.actionId, version: exit.version },
        "queue-exit-after-production-loss"
      );
      expect(exitAccepted.status, await exitAccepted.clone().text()).toBe(202);
      expect(providerSign).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();

      await expect(
        runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
          runInClusterScope({ projectId: null, environment: "production" }, () =>
            reconcileOperations(requestEnv)
          )
        )
      ).resolves.toBeUndefined();
      expect(await readOperation(await request(`operations/${deposit.id}`))).toMatchObject({
        status: "failed",
        error: { code: "SIGNING_REJECTED" },
      });
      expect(
        await getDb(env).queryOne(
          "SELECT signed_transaction, dispatch_started_at, observation_only FROM operation_attempts WHERE operation_id = ?",
          [deposit.id]
        )
      ).toEqual({ signed_transaction: null, dispatch_started_at: null, observation_only: true });
      expect((await readOperation(await request(`operations/${exit.id}`))).status).toBe(
        "submitted"
      );
      expect(providerSign).toHaveBeenCalledTimes(1);
      expect(mocks.broadcast).toHaveBeenCalledTimes(1);
      expect(
        await getDb(env).queryMany("SELECT direction FROM earn_movements WHERE project_id = ?", [
          tenant.project.id,
        ])
      ).toEqual([{ direction: "withdrawal" }]);
    }
  );

  it("shares the deposit quota with refreshes while withdrawal selection remains available", async () => {
    const start = Math.floor(Date.now() / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    const now = vi.spyOn(Date, "now").mockReturnValue(start + 30_000);
    await seedRateLimit(
      env,
      `metered:earn-provider-read:org:${tenant.org.id}:key:${apiKey.id}`,
      59
    );
    const walletId = await seedOperationCustodyWallet("refresh_quota");
    const deposit = await readOperation(
      await request(
        "earn/deposit",
        "POST",
        { strategyId, source: { walletId }, amount: { mint: TOKEN, value: "10" } },
        "prepare-metered-refresh"
      )
    );
    const response = await request(
      `operations/${deposit.id}/refresh`,
      "POST",
      { actionId: deposit.actionId, version: deposit.version },
      "metered-deposit-refresh"
    );
    expect(response.status, await response.clone().text()).toBe(429);
    expect(response.headers.get("X-RateLimit-Limit")).toBe("60");
    expect(response.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(mocks.build).toHaveBeenCalledTimes(1);

    mocks.withdrawalChoices = true;
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
         kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
         VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Existing holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    const withdrawal = await readOperation(
      await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "1" } },
        "prepare-exit-during-quota"
      )
    );
    expect(withdrawal.nextAction?.type).toBe("submit");
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(1);
    const switched = await request(
      `operations/${withdrawal.id}/refresh`,
      "POST",
      { actionId: withdrawal.actionId, version: withdrawal.version, optionId: "direct" },
      "switch-exit-during-quota"
    );
    expect(switched.status, await switched.clone().text()).toBe(202);
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(2);
    now.mockReturnValue(start + RATE_LIMIT_WINDOW_MS + 30_000);
    clusterRpc.answer("getFeeForMessage", { context: { slot: 41 }, value: 5_021 });
    const retry = await request(
      `operations/${deposit.id}/refresh`,
      "POST",
      { actionId: deposit.actionId, version: deposit.version },
      "metered-deposit-refresh"
    );
    expect(retry.status, await retry.clone().text()).toBe(202);
    expect(retry.headers.get("X-RateLimit-Limit")).toBe("60");
    expect(retry.headers.get("X-RateLimit-Remaining")).toBe("29");
    expect(await readOperation(retry)).toMatchObject({
      version: deposit.version + 1,
      terms: {
        fees: [{ kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005021" }],
      },
    });
    expect(mocks.build).toHaveBeenCalledTimes(2);
  });

  describe("cancelling a withdrawal its provider holds", () => {
    const PRIME = "3b8X44fLF9ooXaUm3hhSgjpmVs6rZZ3pPoGnGahc3Uu7";
    const WYLDS = "8fr7WGTVFszfyNWRMXj6fRjZZAnDwmXwEpCrtzmUkdih";

    beforeEach(() => {
      mocks.withdrawalEnabled = true;
      mocks.withdrawalChoices = true;
      mocks.queuedBuild.mockResolvedValue({
        id: "held_build",
        unsignedTransaction: unsigned,
        lastValidBlockHeight: "100",
        feeMode: "wallet",
        build: { quoted_assets: "9.8", token_mint: TOKEN },
      });
      // The builder's stored row, with this suite's bytes in place of a provider's.
      mocks.cancelBuild.mockImplementation(
        (
          binding: Env,
          input: Parameters<typeof queuedWithdraw.buildWalletQueuedWithdrawalCancel>[1]
        ) => {
          const { actor, request: held } = input;
          return createPostgresEarnVaultWithdrawalRequestsRepository(
            getDb(binding)
          ).createWalletTransaction({
            id: generateEarnWalletWithdrawalRequestTransactionId(),
            organizationId: actor.organizationId,
            projectId: actor.projectId,
            environment: "sandbox",
            provider: held.provider,
            positionId: held.position_id,
            custodyWalletId: held.custody_wallet_id,
            action: "cancel",
            mechanism: held.mechanism,
            ownerAddress: held.owner_address,
            vaultAddress: held.vault_address,
            tokenMint: held.token_mint,
            shareMint: held.share_mint,
            requestAddress: held.request_address,
            unsignedTransaction: unsigned,
            lastValidBlockHeight: "100",
            operationOnly: true,
            ...(held.mechanism === "solver_queue"
              ? { withdrawalRequestId: held.id }
              : {
                  shareDecimals: held.share_decimals,
                  assetDecimals: held.asset_decimals,
                  intermediateMint: held.intermediate_mint,
                  releaseAmount: "9",
                  releaseCreationSignature: held.creation_signature ?? undefined,
                  releaseCreatedAt: "2026-11-30T00:00:00.000Z",
                }),
          });
        }
      );
    });

    /** A withdrawal that landed with its provider, and the operation that asked for it. */
    async function seedHeldWithdrawal(
      mechanism: EarnVaultWithdrawalMechanism,
      {
        custody = true,
        status = EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS[mechanism],
      }: { custody?: boolean; status?: EarnVaultWithdrawalRequestStatus } = {}
    ) {
      const redemption = mechanism === "operator_redemption";
      const provider = redemption ? "hastra" : "kamino";
      const [vault, share] = redemption ? [PRIME, PRIME] : [VAULT, SHARE];
      const walletId = custody ? await seedOperationCustodyWallet("held_withdrawal") : null;
      const positionId = generateEarnPositionId();
      const requestId = generateEarnVaultWithdrawalRequestId();
      const db = getDb(env);
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
         kind, custody_wallet_id, owner_address, vault_address, share_mint, token_mint, label,
         activated_at)
         VALUES (?, ?, ?, 'sandbox', ?, 'vault_direct', ?, ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
        [
          positionId,
          tenant.org.id,
          tenant.project.id,
          provider,
          walletId,
          walletId ? null : owner,
          vault,
          share,
          TOKEN,
        ]
      );
      const prepared = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "10" }, route: "solver_queue" },
        "held-withdrawal"
      );
      expect(prepared.status, await prepared.clone().text()).toBe(202);
      const { id: operationId } = await readOperation(prepared);
      await db.execute(
        `INSERT INTO earn_vault_withdrawal_requests (
         id, organization_id, project_id, environment, provider, position_id,
         custody_wallet_id, owner_address, vault_address, token_mint, share_mint,
         request_address, status, mechanism, shares, quoted_assets, share_decimals,
         asset_decimals, intermediate_mint, intermediate_amount, discount_bps, nonce,
         creation_timestamp, maturity_timestamp, deadline_timestamp, provider_state_observed,
         client_request_id, idempotency_fingerprint, creation_signature)
         VALUES (?, ?, ?, 'sandbox', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '9', 6, 6, ?, ?, ?, ?, ?, ?,
                 ?, TRUE, 'held', 'held-fingerprint', 'held-signature')`,
        [
          requestId,
          tenant.org.id,
          tenant.project.id,
          provider,
          positionId,
          walletId,
          owner,
          vault,
          TOKEN,
          share,
          VAULT,
          status,
          mechanism,
          ...(redemption
            ? ["0", WYLDS, "9", null, null, null, null, null]
            : ["10", null, null, 25, 7, 1_700_000_000, 1_700_000_060, 1_700_000_120]),
        ]
      );
      await holdWithdrawal(operationId, requestId);
      mocks.choiceReads.mockClear();
      return { operationId, positionId, requestId, walletId };
    }

    /** The provider holds what the operation asked for. */
    const holdWithdrawal = (operationId: string, requestId: string) =>
      getDb(env).execute(
        `UPDATE operations SET status = 'settling', resource_ref = ?::jsonb,
           next_action = ?::jsonb WHERE id = ?`,
        [
          JSON.stringify({ kind: "earn.withdrawal_request", id: requestId }),
          JSON.stringify({ type: "wait", reason: "Waiting for provider settlement" }),
          operationId,
        ]
      );

    const cancel = (operationId: string, key: string, body: object = {}, authKey = apiKey) =>
      request(`operations/${operationId}/cancel`, "POST", body, key, authKey);

    const readHeld = async (operationId: string) =>
      readOperation(await request(`operations/${operationId}`));

    it.each([
      ["solver_queue", "owner"],
      ["solver_queue", "custody"],
      ["operator_redemption", "owner"],
      ["operator_redemption", "custody"],
    ] as const)(
      "reviews and queues one transaction that takes back a %s held for a %s source",
      async (mechanism, source) => {
        const custody = source === "custody";
        const { operationId, positionId, requestId, walletId } = await seedHeldWithdrawal(
          mechanism,
          { custody }
        );
        expect(await readHeld(operationId)).toMatchObject({
          status: "settling",
          canCancel: true,
          cancelRequestedAt: null,
        });
        const storedRequests = () =>
          getDb(env).queryMany("SELECT * FROM earn_vault_withdrawal_requests ORDER BY id");
        const requestsBefore = await storedRequests();

        const response = await cancel(operationId, "cancel-held");
        expect(response.status, await response.clone().text()).toBe(202);
        const reviewed = await readOperation(response);
        const shares = { mint: SHARE, value: "10" };
        const [id, returned, description] =
          mechanism === "solver_queue"
            ? [
                `recover_expired_escrow:${requestId}`,
                shares,
                "Cancel the expired withdrawal of 10 shares. The shares return to the wallet and nothing is paid out.",
              ]
            : [
                "release_current_redemption",
                null,
                "Cancel the pending redemption of 9 wYLDS created at 2026-11-30T00:00:00.000Z. The wYLDS stays in the wallet and no USDC is paid.",
              ];
        expect(reviewed.id).not.toBe(operationId);
        expect(reviewed).toMatchObject({
          intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
          nextAction: { type: custody ? "submit" : "sign_transaction" },
          terms: {
            description,
            inputAmount: returned,
            estimate: returned,
            minimum: returned,
            selectedOptionId: id,
            options: [{ id, label: "Cancel withdrawal" }],
            // A custody caller reviews the transaction itself, as for any other preparation.
            ...(custody && { transactionSummary: { walletId, feePayer: owner } }),
          },
        });
        expect(mocks.cancelBuild).toHaveBeenCalledTimes(1);
        const built = mocks.cancelBuild.mock.calls[0]?.[1];
        expect(built).toMatchObject({
          actor: { organizationId: tenant.org.id, projectId: tenant.project.id },
          position: { id: positionId, ownerAddress: owner },
          request: { id: requestId },
        });
        expect(built.custodyWalletId).toBe(walletId ?? undefined);
        // The request itself says what comes back, so no balance is read and no exit is quoted.
        expect(mocks.readPositions).not.toHaveBeenCalled();
        expect(mocks.choiceReads).not.toHaveBeenCalled();

        const body = custody
          ? { actionId: reviewed.actionId, version: reviewed.version }
          : action(reviewed);
        const otherKey = await seedEarnApiKey(env, tenant, {
          id: "another-cancel-principal",
          grants: ["earn.read", "earn.execute"],
          environment: "sandbox",
        });
        const wrongPrincipal = await request(
          `operations/${reviewed.id}/submit`,
          "POST",
          body,
          "submit-cancel-other-principal",
          otherKey
        );
        expect(wrongPrincipal.status, await wrongPrincipal.clone().text()).toBe(409);
        const submitted = await request(
          `operations/${reviewed.id}/submit`,
          "POST",
          body,
          "submit-cancel"
        );
        expect(submitted.status, await submitted.clone().text()).toBe(202);
        expect(await readOperation(submitted)).toMatchObject({
          status: "queued",
          result: null,
          canCancel: false,
        });
        // The accepted cancellation can't be revised, and the route itself moves nothing.
        for (const rejected of [
          await cancel(reviewed.id, "cancel-the-cancellation"),
          await request(
            `operations/${reviewed.id}/refresh`,
            "POST",
            { actionId: reviewed.actionId, version: reviewed.version },
            "refresh-the-cancellation"
          ),
        ]) {
          expect(rejected.status, await rejected.clone().text()).toBe(409);
          expect(await rejected.json()).toMatchObject({
            error: { details: { reason: "operation_already_submitted" } },
          });
        }
        expect(await storedRequests()).toEqual(requestsBefore);
        expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 0 });
        expect(mocks.sign).not.toHaveBeenCalled();
        expect(mocks.transactionHandle).not.toHaveBeenCalled();
        expect(mocks.broadcast).not.toHaveBeenCalled();
      }
    );

    it.each(["solver_queue", "operator_redemption"] as const)(
      "reports an accepted %s cancellation on the withdrawal and refuses a second",
      async (mechanism) => {
        const { operationId } = await seedHeldWithdrawal(mechanism);
        const reviewed = await readOperation(await cancel(operationId, "first-cancel"));
        // Reviewing one asks for nothing yet.
        expect(await readHeld(operationId)).toMatchObject({
          canCancel: true,
          cancelRequestedAt: null,
        });
        const submitted = await request(
          `operations/${reviewed.id}/submit`,
          "POST",
          { actionId: reviewed.actionId, version: reviewed.version },
          "submit-first-cancel"
        );
        expect(submitted.status, await submitted.clone().text()).toBe(202);
        expect(await readHeld(operationId)).toMatchObject({
          status: "settling",
          canCancel: false,
          cancelRequestedAt: expect.any(String),
        });
        const second = await cancel(operationId, "second-cancel");
        expect(second.status, await second.clone().text()).toBe(409);
        expect(mocks.cancelBuild).toHaveBeenCalledTimes(1);
      }
    );

    it.each([true, false])(
      "recovers only an owner cancellation with the finalized signature (match %s)",
      async (matches) => {
        const { operationId, requestId } = await seedHeldWithdrawal("solver_queue", {
          custody: false,
        });
        const reviewed = await readOperation(await cancel(operationId, "cancel-outside-sdp"));
        const signature = getSignatureFromTransaction(
          getTransactionDecoder().decode(Buffer.from(signed, "base64"))
        );
        await getDb(env).execute(
          "UPDATE earn_vault_withdrawal_requests SET status = 'cancelled', closing_signature = ?, cancelled_at = sdp_iso_now() WHERE id = ?",
          [matches ? signature : "different-close", requestId]
        );
        const response = await request(
          `operations/${reviewed.id}/submit`,
          "POST",
          action(reviewed),
          "submit-finalized"
        );
        expect(response.status, await response.clone().text()).toBe(matches ? 202 : 409);
        if (matches) {
          await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
            runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
              reconcileOperations(env)
            )
          );
          expect(await readHeld(reviewed.id)).toMatchObject({ status: "completed" });
        } else {
          expect(await response.json()).toMatchObject({
            error: { details: { reason: "operation_not_cancellable" } },
          });
          expect(await readHeld(reviewed.id)).toMatchObject({ status: "prepared" });
        }
        expect(mocks.sign).not.toHaveBeenCalled();
        expect(mocks.broadcast).not.toHaveBeenCalled();
      }
    );

    it("requires old tabs to reload before an unnamed full withdrawal", async () => {
      const { positionId } = await seedHeldWithdrawal("solver_queue");
      mocks.readPositions.mockResolvedValue([
        {
          owner,
          providerReference: VAULT,
          tokenMint: TOKEN,
          shareMint: SHARE,
          cluster: "devnet",
          shares: "5",
          withdrawableShares: "5",
          tokenValue: "5",
        },
      ]);
      const prepare = (features: string) =>
        app.request(
          "/v1/earn/withdraw",
          {
            method: "POST",
            headers: {
              ...clerkHeaders(tenant.token, tenant.project.id),
              "Content-Type": "application/json",
              "Idempotency-Key": `tab-${features}`,
              "sdp-operation-features": features,
            },
            body: JSON.stringify({ positionId, amount: { kind: "all" } }),
          },
          requestEnv
        );
      const old = await prepare("payout-terms");
      expect(old.status, await old.clone().text()).toBe(409);
      expect(await old.json()).toMatchObject({
        error: { message: expect.stringContaining("Reload") },
      });
      expect(mocks.withdrawBuild).not.toHaveBeenCalled();
      expect(mocks.readPositions).not.toHaveBeenCalled();
      const current = await prepare("withdrawal-cancellation");
      expect(current.status, await current.clone().text()).toBe(202);
      expect(mocks.withdrawBuild).toHaveBeenCalledOnce();
    });

    it("maps a stored route choice to a readable action on an API key retry", async () => {
      const { positionId } = await seedHeldWithdrawal("solver_queue");
      await getDb(env).execute(
        `UPDATE idempotency_keys SET response_body = jsonb_set(response_body::jsonb,
           '{data,operation,nextAction}', '{"type":"select_option"}'::jsonb)::text
         WHERE idempotency_key = 'held-withdrawal'`
      );
      const replay = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "10" }, route: "solver_queue" },
        "held-withdrawal"
      );
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      expect((await readOperation(replay)).nextAction).toEqual({ type: "refresh" });
      expect(mocks.queuedBuild).toHaveBeenCalledOnce();
    });

    it("accepts just one of two open solver cancellations before signing", async () => {
      const { operationId } = await seedHeldWithdrawal("solver_queue");
      mocks.transactionHandle.mockResolvedValue({ kind: "signer" });
      const signer = await createSignerFromKeyPair(keyPair);
      const signTransactions = vi.fn(signer.signTransactions);
      mocks.sign.mockImplementation(() =>
        keychainTestSigner({ address: signer.address, signTransactions }, "privy", async () => {})
      );
      const first = await readOperation(await cancel(operationId, "review-a"));
      const second = await readOperation(await cancel(operationId, "review-b"));
      const submit = (review: Operation) =>
        request(
          `operations/${review.id}/submit`,
          "POST",
          { actionId: review.actionId, version: review.version },
          `submit-${review.id}`
        );
      const responses = await Promise.all([submit(first), submit(second)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
      const refused = responses.find(({ status }) => status === 409);
      expect(await refused?.json()).toMatchObject({
        error: { details: { reason: "operation_not_cancellable" } },
      });
      const accepted = responses[0]?.status === 202 ? first : second;
      expect((await submit(accepted)).status).toBe(202);
      const acceptedAt = (await readHeld(operationId)).cancelRequestedAt;
      expect(acceptedAt).toEqual(expect.any(String));
      expect(await readHeld(operationId)).toMatchObject({ canCancel: false });
      const attempts = await getDb(env).queryMany(
        "SELECT operation_id FROM operation_attempts WHERE operation_id IN (?, ?) AND execution_requested_at IS NOT NULL",
        [first.id, second.id]
      );
      expect(attempts).toEqual([{ operation_id: accepted.id }]);
      expect(mocks.sign).not.toHaveBeenCalled();
      await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          reconcileOperations(env)
        )
      );
      expect(signTransactions).toHaveBeenCalledOnce();
      expect(mocks.broadcast).toHaveBeenCalledOnce();
      expect((await readHeld(operationId)).cancelRequestedAt).toBe(acceptedAt);
    });

    it("dismisses a retired recovery choice without accepting a transaction", async () => {
      const { operationId } = await seedHeldWithdrawal("solver_queue");
      const choice = await readOperation(await cancel(operationId, "legacy-choice"));
      const { selectedOptionId: _, ...terms } = choice.terms;
      await getDb(env).execute(
        `UPDATE operations SET next_action = '{"type":"select_option"}'::jsonb,
          build_ref = '{"kind":"earn.withdrawal_options","id":"choices"}'::jsonb,
          terms = ?::jsonb WHERE id = ?`,
        [JSON.stringify({ ...terms, expiresAt: null }), choice.id]
      );
      expect(await readHeld(choice.id)).toMatchObject({
        canCancel: true,
        nextAction: { type: "refresh" },
      });
      const dismissed = await cancel(choice.id, "dismiss-choice");
      expect(dismissed.status, await dismissed.clone().text()).toBe(200);
      expect(await readOperation(dismissed)).toMatchObject({
        status: "cancelled",
        nextAction: null,
      });
      expect(await readHeld(operationId)).toMatchObject({ canCancel: true, status: "settling" });
      expect(mocks.sign).not.toHaveBeenCalled();
    });

    it("replays a cancel as it was answered, however far the withdrawal got since", async () => {
      const { operationId, requestId } = await seedHeldWithdrawal("operator_redemption");
      const manager = await seedEarnApiKey(env, tenant, {
        id: "cancel-manager",
        grants: ["earn.read", "earn.manage"],
        environment: "sandbox",
      });
      // Asked for before anything was sent, when stopping it takes no transaction.
      await getDb(env).execute(
        "UPDATE operations SET status = 'prepared', resource_ref = NULL, next_action = ?::jsonb WHERE id = ?",
        [JSON.stringify({ type: "submit" }), operationId]
      );
      const first = await cancel(operationId, "cancel-in-time", {}, manager);
      expect(first.status, await first.clone().text()).toBe(200);
      await holdWithdrawal(operationId, requestId);
      const replayed = await cancel(operationId, "cancel-in-time", {}, manager);
      expect(replayed.status, await replayed.clone().text()).toBe(200);
      expect(replayed.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await replayed.json()).toEqual(await first.json());
      const now = await cancel(operationId, "cancel-now", {}, manager);
      expect(now.status, await now.clone().text()).toBe(403);
      expect(mocks.cancelBuild).not.toHaveBeenCalled();
    });

    it("refuses while only the provider can end it, before building anything", async () => {
      const { operationId } = await seedHeldWithdrawal("solver_queue", { status: "pending" });
      expect((await readHeld(operationId)).canCancel).toBe(false);
      const refused = await cancel(operationId, "cancel-too-early");
      expect(refused.status, await refused.clone().text()).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: {
          message: "This withdrawal can't be cancelled now. SDP keeps tracking its outcome.",
          details: { reason: "operation_not_cancellable" },
        },
      });
      expect(mocks.cancelBuild).not.toHaveBeenCalled();
    });

    it("needs both grants, and hides another tenant's withdrawal", async () => {
      const { operationId } = await seedHeldWithdrawal("operator_redemption");
      for (const missing of ["earn.execute", "earn.manage"] as const) {
        const limited = await seedEarnApiKey(env, tenant, {
          id: `cancel-without-${missing}`,
          grants: (["earn.read", "earn.execute", "earn.manage"] as const).filter(
            (grant) => grant !== missing
          ),
          environment: "sandbox",
        });
        const refused = await cancel(operationId, `cancel-without-${missing}`, {}, limited);
        expect(refused.status, await refused.clone().text()).toBe(403);
      }
      const stranger = await seedEarnApiKey(
        env,
        await seedEarnAuthzTenant(env, "cancel_stranger", { environment: "sandbox" }),
        {
          id: "cancel-stranger",
          grants: ["earn.read", "earn.execute", "earn.manage"],
          environment: "sandbox",
        }
      );
      const hidden = await cancel(operationId, "cancel-as-stranger", {}, stranger);
      expect(hidden.status, await hidden.clone().text()).toBe(404);
      expect(mocks.cancelBuild).not.toHaveBeenCalled();
    });

    it("answers a retried key with the same cancellation, even after the withdrawal ended", async () => {
      const { operationId, positionId, requestId } =
        await seedHeldWithdrawal("operator_redemption");
      // The key that asked for the withdrawal already names that operation.
      const reused = await cancel(operationId, "held-withdrawal");
      expect(reused.status, await reused.clone().text()).toBe(422);
      const first = await readOperation(await cancel(operationId, "retried-cancel"));
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_requests SET status = 'cancelled', cancelled_at = sdp_iso_now(), closing_signature = 'cancelled' WHERE id = ?",
        [requestId]
      );
      await getDb(env).execute("UPDATE earn_positions SET closed_at = sdp_iso_now() WHERE id = ?", [
        positionId,
      ]);
      // Within the key's 24 hours, and past them from the cancellation's own row.
      for (const expired of [false, true]) {
        if (expired) await expireIdempotencyKey("retried-cancel");
        const replayed = await cancel(operationId, "retried-cancel");
        expect(replayed.status, await replayed.clone().text()).toBe(202);
        expect(replayed.headers.get("Idempotent-Replayed")).toBe("true");
        expect((await readOperation(replayed)).id).toBe(first.id);
      }
      expect(mocks.cancelBuild).toHaveBeenCalledTimes(1);
    });

    it.each(["solver_queue", "operator_redemption"] as const)(
      "refreshes a %s cancellation into the same cancellation",
      async (mechanism) => {
        const { operationId, requestId } = await seedHeldWithdrawal(mechanism);
        const reviewed = await readOperation(await cancel(operationId, "cancel-then-refresh"));
        const response = await request(
          `operations/${reviewed.id}/refresh`,
          "POST",
          { actionId: reviewed.actionId, version: reviewed.version },
          "refresh-cancel"
        );
        expect(response.status, await response.clone().text()).toBe(202);
        const refreshed = await readOperation(response);
        expect(refreshed).toMatchObject({ id: reviewed.id, version: reviewed.version + 1 });
        expect(refreshed.terms.selectedOptionId).toBe(reviewed.terms.selectedOptionId);
        expect(mocks.cancelBuild.mock.calls.map(([, input]) => input.request.id)).toEqual([
          requestId,
          requestId,
        ]);
        expect(mocks.choiceReads).not.toHaveBeenCalled();
      }
    );

    it("never refreshes a cancellation into the wallet's next redemption", async () => {
      const { operationId, requestId } = await seedHeldWithdrawal("operator_redemption");
      const reviewed = await readOperation(await cancel(operationId, "cancel-then-replaced"));
      const db = getDb(env);
      // The operator paid the reviewed one, and the wallet has asked for another since.
      await db.execute(
        "UPDATE earn_vault_withdrawal_requests SET status = 'fulfilled', fulfilled_at = sdp_iso_now(), closing_signature = 'paid' WHERE id = ?",
        [requestId]
      );
      const columns = `organization_id, project_id, environment, provider, position_id,
        custody_wallet_id, owner_address, vault_address, token_mint, share_mint, request_address,
        mechanism, shares, quoted_assets, share_decimals, asset_decimals, intermediate_mint,
        intermediate_amount, provider_state_observed, client_request_id, idempotency_fingerprint`;
      await db.execute(
        `INSERT INTO earn_vault_withdrawal_requests (id, status, creation_signature, ${columns})
         SELECT ?, 'pending', 'next-signature', ${columns.replace("client_request_id", "'next'")}
           FROM earn_vault_withdrawal_requests WHERE id = ?`,
        [generateEarnVaultWithdrawalRequestId(), requestId]
      );
      const refused = await request(
        `operations/${reviewed.id}/refresh`,
        "POST",
        { actionId: reviewed.actionId, version: reviewed.version },
        "refresh-replaced-cancel"
      );
      expect(refused.status, await refused.clone().text()).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: { details: { reason: "operation_not_cancellable" } },
      });
      expect(mocks.cancelBuild).toHaveBeenCalledTimes(1);
    });

    it("lets an owner name who pays for the cancellation, and nothing else", async () => {
      const { operationId } = await seedHeldWithdrawal("operator_redemption", { custody: false });
      const source = await cancel(operationId, "cancel-with-source", { source: {} });
      expect(source.status, await source.clone().text()).toBe(400);
      const response = await cancel(operationId, "cancel-with-payer", { feePayer: VAULT });
      expect(response.status, await response.clone().text()).toBe(202);
      expect((await readOperation(response)).intent).toMatchObject({ feePayer: VAULT });
      expect(mocks.cancelBuild.mock.calls[0]?.[1]).toMatchObject({ feePayer: VAULT });
    });

    it("keeps a custody wallet's configured payer", async () => {
      const { operationId } = await seedHeldWithdrawal("operator_redemption");
      const response = await cancel(operationId, "cancel-with-custody-payer", { feePayer: VAULT });
      expect(response.status, await response.clone().text()).toBe(400);
      expect(mocks.cancelBuild).not.toHaveBeenCalled();
    });
  });

  async function fireblocksDepositBody() {
    const walletId = "cwlt_provider_execution";
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      provider: "fireblocks",
      id: walletId,
      walletId: "fb_7",
      publicKey: owner,
    });
    return { strategyId, source: { walletId }, amount: { mint: TOKEN, value: "10" } };
  }

  it("keeps the vault fee without pricing the custodian's network fee", async () => {
    const operation = await readOperation(
      await request("earn/deposit", "POST", await fireblocksDepositBody(), "async-fees")
    );
    expect(operation).toMatchObject({
      nextAction: { type: "submit" },
      terms: { fees: null, providerFee: { mint: TOKEN, value: "0.000004" } },
    });
    expect(operation.terms.transactionSummary).toEqual({
      walletId: "cwlt_provider_execution",
      network: "devnet",
      feePayer: owner,
      feeKind: "network_wallet",
      providerChanges: "unknown",
      lastValidBlockHeight: null,
      instructions: [
        {
          programAddress: MEMO_PROGRAM_ADDRESS,
          name: "Memo",
          dataLength: 25,
          dataSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          accounts: [],
        },
      ],
    });
    expect(operation.nextAction).toEqual({ type: "submit" });
    expect(JSON.stringify(operation)).not.toContain(unsigned);
    expect(mocks.build.mock.calls[0]?.[1].fee?.kind).toBe("provider-executed");
    expect(clusterRpc.calls.filter(({ method }) => method === "getFeeForMessage")).toHaveLength(0);
  });

  it("keeps the prepared owner transaction when the network fee is unavailable", async () => {
    clusterRpc.answer("getFeeForMessage", { context: { slot: 40 }, value: null });

    const operation = await prepare();

    expect(operation).toMatchObject({
      status: "prepared",
      version: 1,
      terms: { fees: null },
      nextAction: { type: "sign_transaction", transaction: unsigned, lastValidBlockHeight: "100" },
    });
    expect(await readOperation(await request(`operations/${operation.id}`))).toEqual(operation);
    expect(clusterRpc.calls.filter(({ method }) => method === "getFeeForMessage")).toHaveLength(1);
  });

  it("prepares and submits with only an API key and owner signature, without registering a wallet", async () => {
    const operation = await prepare();
    expect(operation.status).toBe("prepared");
    expect(operation.terms.transactionSummary).toBeUndefined();
    expect(operation.nextAction).toMatchObject({ type: "sign_transaction", transaction: unsigned });
    expect(operation.terms.fees).toEqual([
      { kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005001" },
    ]);
    const replay = await request(
      "earn/deposit",
      "POST",
      { strategyId, source: { ownerAddress: owner }, amount: { mint: TOKEN, value: "10" } },
      "prepare-one"
    );
    expect((await readOperation(replay)).id).toBe(operation.id);
    expect(mocks.build).toHaveBeenCalledTimes(1);
    expect(clusterRpc.calls.filter(({ method }) => method === "getFeeForMessage")).toEqual([
      { cluster: "devnet", method: "getFeeForMessage" },
    ]);
    expect(mocks.build.mock.calls[0]?.[1]?.swap).toBeUndefined();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "execute-one"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    expect(await readOperation(accepted)).toMatchObject({
      status: "queued",
      result: null,
      nextAction: { type: "wait" },
    });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(await unfinishedCounts()).toEqual({ movements: 0, positions: 0 });
    const stored = await getDb(env).queryOne<{
      signed_transaction: string;
      execution_requested_at: string | null;
    }>(
      "SELECT signed_transaction, execution_requested_at FROM operation_attempts WHERE operation_id = ?",
      [operation.id]
    );
    expect(stored?.signed_transaction).toBe(signed);
    expect(stored?.execution_requested_at).toBeTypeOf("string");
    const acceptedAudit = await getDb(env).queryOne<{ metadata: string; api_key_id: string }>(
      "SELECT metadata, api_key_id FROM audit_logs WHERE action = 'submit' AND resource_type = 'earn_operation' AND resource_id = ?",
      [operation.id]
    );
    expect(acceptedAudit?.api_key_id).toBe(apiKey.id);
    expect(JSON.parse(acceptedAudit?.metadata ?? "null")).toMatchObject({
      executionStage: "accepted",
      operationStatus: "queued",
      settlementObserved: false,
      sideEffectsPerformedByRequest: false,
      actionId: operation.actionId,
      version: operation.version,
    });
    const detail = await request(`operations/${operation.id}`);
    expect((await readOperation(detail)).status).toBe("queued");
    expect(mocks.broadcast).not.toHaveBeenCalled();

    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    const progressed = await readOperation(await request(`operations/${operation.id}`));
    expect(progressed.status).toBe("submitted");
    expect(progressed.resourceRef?.kind).toBe("earn.movement");
    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(await unfinishedCounts()).toEqual({ movements: 1, positions: 1 });
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS wallets FROM custody_wallets")
    ).toEqual({ wallets: 0 });
  });

  it.each(invalidTokenAmounts)(
    "rejects an invalid direct deposit amount before exposure arithmetic: %s",
    async (value, message) => {
      const response = await request("earn/deposit", "POST", depositBody(value), "invalid-deposit");
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST", message } });
      expect(mocks.build).not.toHaveBeenCalled();
    }
  );

  it("refuses a Sandbox funding swap before building a transaction", async () => {
    const amount = { mint: WELL_KNOWN_TOKENS.USDG.mints.devnet.address, value: "10" };
    const response = await request(
      "earn/deposit",
      "POST",
      { strategyId, source: { ownerAddress: owner }, amount },
      "sandbox-swap-deposit"
    );
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { reason: "swap_requires_mainnet" } },
    });
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it.each(["ownerAddress", "walletId"] as const)(
    "persists the reviewed Mainnet swap amounts for one action with %s",
    async (sourceType) => {
      await seedMainnetTvl(10_000_000);
      requestEnv = {
        ...env,
        EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
        EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: "true",
        EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: "true",
        EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: String(sourceType === "ownerAddress"),
        KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
      };
      const source =
        sourceType === "walletId"
          ? { walletId: await seedOperationCustodyWallet("swap", "production") }
          : { ownerAddress: owner };
      const amount = { mint: WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address, value: "10" };
      const response = await request(
        "earn/deposit",
        "POST",
        { strategyId, source, amount },
        "automatic-swap-deposit"
      );
      expect(response.status, await response.clone().text()).toBe(202);
      const operation = await readOperation(response);
      expect(
        await getDb(env).queryMany(
          "SELECT owner_address, environment, token_mint FROM earn_customer_routes"
        )
      ).toEqual(
        sourceType === "walletId"
          ? []
          : [{ owner_address: owner, environment: "production", token_mint: TOKEN }]
      );
      expect(operation).toMatchObject({
        kind: "earn.deposit",
        status: "prepared",
        version: 1,
        intent: { amount },
        terms: {
          inputAmount: amount,
          providerFee: { mint: TOKEN, value: "0.000004" },
          swap: {
            quotedOutput: { mint: TOKEN, value: "9.99" },
            depositAmount: { mint: TOKEN, value: "9.98" },
          },
        },
        nextAction:
          sourceType === "walletId"
            ? { type: "submit" }
            : { type: "sign_transaction", transaction: unsigned },
        buildRef: { kind: "earn.strategy_transaction" },
      });
      const read = await readOperation(await request(`operations/${operation.id}`));
      expect(read.terms).toEqual(operation.terms);
      expect(mocks.build).toHaveBeenCalledOnce();
      expect(mocks.build).toHaveBeenCalledWith(
        requestEnv,
        expect.objectContaining({
          tokenMint: TOKEN,
          swap: { sourceTokenMint: amount.mint, slippageBps: 2 },
        })
      );
      expect(mocks.build.mock.calls[0]?.[1].fee).toEqual(
        sourceType === "walletId" ? { kind: "wallet-pays" } : undefined
      );
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.transactionHandle).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();
    }
  );

  it("stops a sponsored custody swap when the project sponsor is unavailable", async () => {
    await seedMainnetTvl(10_000_000);
    requestEnv = {
      ...env,
      EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
      EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: "true",
      KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
    };
    const walletId = await seedOperationCustodyWallet("swap", "production");
    const sponsor = vi
      .spyOn(sponsorshipService, "createSponsorshipFeePayment")
      .mockImplementation(() => {
        throw new AppError("SERVICE_UNAVAILABLE", "Sponsor unavailable");
      });
    const response = await request(
      "earn/deposit",
      "POST",
      {
        strategyId,
        source: { walletId },
        amount: { mint: WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address, value: "10" },
      },
      "sponsored-swap-deposit"
    );
    expect(response.status, await response.clone().text()).toBe(503);
    expect(sponsor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: { type: "wallet", id: walletId } }),
      "earn.deposit",
      { custodyWalletId: walletId },
      null
    );
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("replays a prepared deposit at the limit and refuses new deposits before building", async () => {
    vi.spyOn(partnerDepositLimits, "resolveEarnPartnerDepositLimit").mockReturnValue({
      mode: "enforce",
      windowSeconds: 3600,
      hardLimit: "10",
    });
    const operation = await prepare();
    const body = {
      strategyId,
      source: { ownerAddress: owner },
      amount: { mint: TOKEN, value: "10" },
    };
    const refused = await request("earn/deposit", "POST", body, "prepare-at-limit");
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "PARTNER_DEPOSIT_LIMIT" } });

    await expireIdempotencyKey("prepare-one");
    const replay = await request("earn/deposit", "POST", body, "prepare-one");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await readOperation(replay)).toEqual(operation);
    expect(mocks.build).toHaveBeenCalledOnce();

    await getDb(env).execute("UPDATE operations SET created_at = ? WHERE id = ?", [
      new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      operation.id,
    ]);
    const retried = await request("earn/deposit", "POST", body, "prepare-at-limit");
    expect(retried.status, await retried.clone().text()).toBe(202);
    expect(mocks.build).toHaveBeenCalledTimes(2);
  });

  describe("withdrawal payout swaps", () => {
    const amount = { kind: "shares", value: "10" } as const;

    it("refuses a payout swap off mainnet before planning or building", async () => {
      const positionId = await seedOwnerPosition();
      const response = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount, payoutMint: WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address },
        "payout-devnet"
      );
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {
          details: {
            reason: "payout_swap_unavailable",
            cause: "unsupported",
            depositTokenMint: TOKEN,
          },
        },
      });
      expect(mocks.withdrawBuild).not.toHaveBeenCalled();
    });

    it("refuses a payout tolerance without a payout token", async () => {
      const positionId = await seedOwnerPosition();
      const response = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount, payoutSlippageBps: 5 },
        "payout-tolerance-alone"
      );
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { message: "payoutSlippageBps requires payoutMint" },
      });
      expect(mocks.withdrawBuild).not.toHaveBeenCalled();
    });

    it("treats the deposit token as a payout as a plain withdrawal", async () => {
      const positionId = await seedOwnerPosition();
      const response = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount, payoutMint: TOKEN },
        "payout-deposit-token"
      );
      expect(response.status, await response.clone().text()).toBe(202);
      const operation = await readOperation(response);
      expect(operation.terms.payout).toBeUndefined();
      expect(mocks.withdrawBuild).toHaveBeenCalledOnce();
      expect(mocks.withdrawBuild.mock.calls[0]?.[1]?.payoutSwap).toBeUndefined();
    });

    it("reads each finalized deposit's funding token through its operation, by key", async () => {
      const operation = await prepare();
      await request(`operations/${operation.id}/submit`, "POST", action(operation), "execute-fund");
      await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          reconcileOperations(env)
        )
      );
      const progressed = await readOperation(await request(`operations/${operation.id}`));
      const movementId = progressed.resourceRef?.id ?? "";
      const movements = createPostgresEarnMovementsRepository(getDb(env));
      const movement = await movements.getMovementById({
        organizationId: tenant.org.id,
        movementId,
      });
      if (movement === null) throw new Error("The deposit recorded no movement");
      const untouched = generateEarnPositionId();
      const read = (limitPerPosition = 50) =>
        createOperationsRepository(getDb(env)).readDepositFundingMintsByPosition({
          organizationId: tenant.org.id,
          environment: "sandbox",
          positionIds: [movement.position_id, untouched],
          limitPerPosition,
        });
      // Only finalized deposits count: one still under way says nothing yet, and a position
      // with no deposits still answers, empty.
      expect(await read()).toEqual(
        new Map([
          [movement.position_id, []],
          [untouched, []],
        ])
      );
      await movements.advanceVaultMovement({
        movementId,
        organizationId: tenant.org.id,
        toStatus: "finalized",
        confirmedAt: new Date().toISOString(),
        settledAt: new Date().toISOString(),
      });
      expect((await read()).get(movement.position_id)).toEqual([TOKEN]);
      // An older deposit no operation records: newest first, and each position stops at its
      // own limit, so one long history never crowds out another position on the page.
      await getDb(env).execute(
        `INSERT INTO earn_movements
         SELECT (jsonb_populate_record(NULL::earn_movements, to_jsonb(m) || jsonb_build_object(
           'id', ?::text, 'request_id', ?::text, 'signature', ?::text, 'idempotency_key', ?::text,
           'created_at', '2020-01-01T00:00:00.000Z'))).*
           FROM earn_movements m WHERE m.id = ?`,
        [
          `${movementId}-older`,
          `${movementId}-older`,
          `${movementId}-older`,
          `${movementId}-older`,
          movementId,
        ]
      );
      expect((await read()).get(movement.position_id)).toEqual([TOKEN, null]);
      expect((await read(1)).get(movement.position_id)).toEqual([TOKEN]);
      expect((await read(1)).get(untouched)).toEqual([]);
    });
  });

  it("withdraws an owner-address position while the partner deposit limit is full", async () => {
    const resolveLimit = vi.spyOn(partnerDepositLimits, "resolveEarnPartnerDepositLimit");
    resolveLimit.mockReturnValue({ mode: "enforce", windowSeconds: 3600, hardLimit: "10" });
    await prepare();
    expect(resolveLimit).toHaveBeenCalledWith(tenant.project.id, TOKEN);
    resolveLimit.mockClear();

    mocks.withdrawalEnabled = true;
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, owner, VAULT, SHARE, TOKEN]
    );
    const response = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "10" } },
      "owner-withdrawal"
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const operation = await readOperation(response);
    expect(operation.nextAction).toMatchObject({ type: "sign_transaction", transaction: unsigned });
    expect(mocks.withdrawBuild).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ positionId, ownerAddress: owner, allowedTransactionVersion: 0 })
    );
    expect(mocks.withdrawBuild.mock.calls[0]?.[1]).not.toHaveProperty("custodyWalletId");
    const unsignedSubmission = await request(
      `operations/${operation.id}/submit`,
      "POST",
      { actionId: operation.actionId, version: operation.version },
      "owner-signature-required"
    );
    expect(unsignedSubmission.status).toBe(400);
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "submit-owner-withdrawal"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    expect((await readOperation(accepted)).status).toBe("queued");
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    expect((await readOperation(await request(`operations/${operation.id}`))).status).toBe(
      "submitted"
    );
    expect(mocks.broadcast).toHaveBeenCalledOnce();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(resolveLimit).not.toHaveBeenCalled();
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS wallets FROM custody_wallets")
    ).toEqual({ wallets: 0 });
  });

  async function seedTokenPosition(tokenMint: string) {
    mocks.withdrawalEnabled = true;
    vi.spyOn(strategyMint, "strategyShareDecimals").mockResolvedValue(6);
    mocks.readPositions.mockResolvedValue([
      {
        providerReference: VAULT,
        owner,
        tokenMint,
        shareMint: SHARE,
        cluster: "devnet",
        shares: "10",
        tokenValue: "30",
      },
    ]);
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, owner, VAULT, SHARE, tokenMint]
    );
    return positionId;
  }

  it.each(invalidTokenAmounts)(
    "rejects unsupported token withdrawal amounts before reading the position on chain: %s",
    async (value, message) => {
      const positionId = await seedTokenPosition(TOKEN);
      const response = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "token", mint: TOKEN, value } },
        "unsupported-token-withdrawal"
      );
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST", message } });
      expect(mocks.readPositions).not.toHaveBeenCalled();
      expect(mocks.choiceReads).not.toHaveBeenCalled();
      expect(mocks.withdrawBuild).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();
    }
  );

  it("refuses a withdrawal above the live position before quoting a route", async () => {
    const positionId = await seedTokenPosition(TOKEN);
    const response = await request(
      "earn/withdraw",
      "POST",
      {
        positionId,
        amount: { kind: "token", mint: TOKEN, value: "30.000001" },
      },
      "oversized-token-withdrawal"
    );
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { reason: "withdrawal_limit_exceeded" } },
    });
    expect(mocks.choiceReads).not.toHaveBeenCalled();
    expect(mocks.withdrawBuild).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each([TOKEN, VAULT])("sizes a token exit from live shares for mint %s", async (mint) => {
    const positionId = await seedTokenPosition(mint);
    const response = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "token", mint, value: "1.0000000" } },
      "valid-token-withdrawal"
    );
    expect(response.status, await response.clone().text()).toBe(202);
    expect((await readOperation(response)).terms.inputAmount).toEqual({
      mint: SHARE,
      value: "0.333333",
    });
  });

  it("keeps an explicit zero provider fee when reading back a prepared withdrawal", async () => {
    const positionId = await seedTokenPosition(TOKEN);
    mocks.quoteWithdrawal.mockResolvedValueOnce({
      assetsOut: "9.9",
      assetDecimals: 6,
      providerFee: "0",
      blockingIssues: [],
    });
    const response = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "all" } },
      "zero-provider-fee"
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const prepared = await readOperation(response);
    const fee = { mint: TOKEN, value: "0" };
    expect(prepared.terms.providerFee).toEqual(fee);
    const reread = await readOperation(await request(`operations/${prepared.id}`));
    expect(reread.terms.providerFee).toEqual(fee);
  });

  it("reports an unreadable withdrawal balance as a retryable provider outage", async () => {
    const positionId = await seedTokenPosition(TOKEN);
    mocks.readPositions.mockRejectedValueOnce(
      Object.assign(new Error("provider diagnostics"), { code: "VAULT_UNREADABLE" })
    );
    const response = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "all" } },
      "unreadable-withdrawal"
    );
    expect(response.status, await response.clone().text()).toBe(503);
    expect(await response.json()).toMatchObject({
      error: {
        code: "PROVIDER_UNAVAILABLE",
        message: "Earn provider is temporarily unavailable. Try again.",
      },
    });
    expect(mocks.choiceReads).not.toHaveBeenCalled();
    expect(mocks.withdrawBuild).not.toHaveBeenCalled();
  });

  async function seedQuotedCustodyWithdrawal() {
    mocks.withdrawalEnabled = true;
    mocks.quoteWithdrawal.mockResolvedValue({
      assetsOut: "9.9",
      providerFee: "0.001",
      minimumRemainingShares: "0.000936",
      assetDecimals: 6,
      blockingIssues: [],
    });
    const walletId = await seedOperationCustodyWallet("core_operation_existing");
    const positionId = generateEarnPositionId();
    // Legacy rows have the original vault identity and no canonical strategy id.
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
      kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
      VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Existing holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    return { positionId, walletId };
  }

  describe("dashboard operation quotes", () => {
    // The previous web proxy forwards the response unchanged to a strict reader.
    const previousOperation = operationSchema.extend({
      terms: operationTermsSchema.omit({
        providerFee: true,
        minimumRemainingShares: true,
        transactionSummary: true,
      }),
    });
    const previousResponse = operationResponseSchema.extend({ operation: previousOperation });
    const previousPage = operationsPageSchema.extend({ operations: previousOperation.array() });
    const quote = {
      providerFee: { mint: TOKEN, value: "0.001" },
      minimumRemainingShares: { mint: SHARE, value: "0.000936" },
    };

    async function dashboard(path: string, write?: { key: string; body: Record<string, unknown> }) {
      const headers = clerkHeaders(tenant.token, tenant.project.id);
      if (write) headers["Idempotency-Key"] = write.key;
      const response = await app.request(
        `/v1/${path}`,
        { method: write ? "POST" : "GET", headers, body: JSON.stringify(write?.body) },
        requestEnv
      );
      expect(response.ok, await response.clone().text()).toBe(true);
      const body: unknown = await response.clone().json();
      expect(body).not.toHaveProperty("meta.quoteDetails");
      const data = path.startsWith("operations?") ? previousPage : previousResponse;
      z.object({ data }).parse(body);
      return response;
    }

    it("keeps the previous dashboard readable on deposit and replay without losing the API quote", async () => {
      const write = { key: "dashboard-deposit", body: await fireblocksDepositBody() };
      const prepared = await readOperation(await dashboard("earn/deposit", write));
      const api = await readOperation(await request(`operations/${prepared.id}`));
      expect(api).toEqual({
        ...prepared,
        terms: {
          ...prepared.terms,
          providerFee: { mint: TOKEN, value: "0.000004" },
          transactionSummary: expect.objectContaining({ feePayer: owner }),
        },
      });
      const replay = await dashboard("earn/deposit", write);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await readOperation(replay)).toEqual(prepared);
      expect(mocks.build).toHaveBeenCalledOnce();
    });

    it("protects old tabs on withdrawal, detail, history and domain replay", async () => {
      const { positionId } = await seedQuotedCustodyWithdrawal();
      const write = {
        key: "dashboard-prepare",
        body: { positionId, amount: { kind: "shares", value: "10" } },
      };
      const prepared = await readOperation(await dashboard("earn/withdraw", write));
      expect(prepared.terms.estimate).toEqual({ mint: TOKEN, value: "9.9" });
      const quoted = {
        ...prepared,
        terms: {
          ...prepared.terms,
          ...quote,
          transactionSummary: expect.objectContaining({ feePayer: owner }),
        },
      };
      expect(await readOperation(await request(`operations/${prepared.id}`))).toEqual(quoted);
      const apiPage = await request(`operations?operationIds=${prepared.id}`);
      expect(
        z.object({ data: operationsPageSchema }).parse(await apiPage.json()).data.operations
      ).toEqual([quoted]);
      const detail = await dashboard(`operations/${prepared.id}`);
      expect(detail.headers.get("Vary")?.toLowerCase()).toContain("sdp-operation-features");
      expect(await readOperation(detail)).toEqual(prepared);
      const page = await dashboard(`operations?operationIds=${prepared.id}`);
      expect(
        z.object({ data: operationsPageSchema }).parse(await page.json()).data.operations
      ).toEqual([prepared]);
      await expireIdempotencyKey(write.key);
      const recovered = await dashboard("earn/withdraw", write);
      expect(recovered.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await readOperation(recovered)).toEqual(prepared);
      expect(mocks.withdrawBuild).toHaveBeenCalledOnce();
    });

    it.each(["submit", "cancel"])(
      "keeps the original terms through refresh, %s and retries",
      async (action) => {
        const { positionId } = await seedQuotedCustodyWithdrawal();
        async function mutate(path: string, key: string, body: Record<string, unknown>) {
          const write = { key, body };
          const current = await readOperation(await dashboard(path, write));
          // A previous API revision can replay the stored answer verbatim after rollback.
          const stored = z
            .object({ response_body: z.string() })
            .parse(
              await getDb(env).queryOne(
                "SELECT response_body FROM idempotency_keys WHERE idempotency_key = ?",
                [key]
              )
            );
          const snapshot = z
            .object({ data: previousResponse })
            .parse(JSON.parse(stored.response_body));
          expect(snapshot.data.operation).toEqual(current);
          const replay = await dashboard(path, write);
          expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
          expect(await readOperation(replay)).toEqual(current);
          return current;
        }

        const prepared = await mutate("earn/withdraw", "prepare", {
          positionId,
          amount: { kind: "shares", value: "10" },
        });
        const path = `operations/${prepared.id}`;
        const refreshed = await mutate(`${path}/refresh`, "refresh", {
          actionId: prepared.actionId,
          version: prepared.version,
        });
        const reviewed = { actionId: refreshed.actionId, version: refreshed.version };
        await mutate(`${path}/${action}`, action, action === "submit" ? reviewed : {});
        expect(mocks.withdrawBuild).toHaveBeenCalledTimes(2);
      }
    );
  });

  it.each(["actionId", "version"])(
    "hides a review left behind by an older refresh writer (stale %s)",
    async (key) => {
      const prepared = await readOperation(
        await request("earn/deposit", "POST", await fireblocksDepositBody(), "old-writer")
      );
      expect(prepared.terms.transactionSummary).toBeDefined();
      const change =
        key === "actionId" ? "action_id = 'opa_replaced'" : "action_version = action_version + 1";
      await getDb(env).execute(`UPDATE operations SET ${change} WHERE id = ?`, [prepared.id]);
      const current = await readOperation(await request(`operations/${prepared.id}`));
      expect(current.terms.transactionSummary).toBeUndefined();
    }
  );

  it("binds custody instructions to the refreshed action and protects the review after a scope change", async () => {
    const { positionId, walletId } = await seedQuotedCustodyWithdrawal();
    const body = { positionId, amount: { kind: "shares", value: "10" } };
    const prepareExit = () => request("earn/withdraw", "POST", body, "review-exit");
    const original = await readOperation(await prepareExit());
    const path = `operations/${original.id}`;
    const list = `operations?operationIds=${original.id}`;
    expect(original.terms.transactionSummary).toMatchObject({
      walletId,
      network: "devnet",
      feePayer: owner,
      feeKind: "network_wallet",
      lastValidBlockHeight: "100",
      providerChanges: "none",
    });
    unsigned = (await transaction("new withdrawal")).unsigned;
    const previous = { actionId: original.actionId, version: original.version };
    const refreshed = await readOperation(
      await request(`${path}/refresh`, "POST", previous, "review-refresh")
    );
    expect(refreshed.version).toBe(original.version + 1);
    expect(refreshed.actionId).not.toBe(original.actionId);
    expect(refreshed.terms.transactionSummary?.instructions[0]?.dataLength).toBe(14);
    expect(refreshed.terms.transactionSummary?.instructions[0]?.dataSha256).not.toBe(
      original.terms.transactionSummary?.instructions[0]?.dataSha256
    );
    expect((await readOperation(await request(path))).terms).toEqual(refreshed.terms);
    expect((await readOperation(await prepareExit())).terms).toEqual(original.terms);
    expect((await request(`${path}/submit`, "POST", previous, "stale-submit")).status).toBe(409);

    await getDb(env).execute("UPDATE api_keys SET wallet_scope = 'selected' WHERE id = ?", [
      apiKey.id,
    ]);
    expect((await prepareExit()).status).toBe(403);
    expect((await readOperation(await request(path))).terms.transactionSummary).toBeUndefined();
    const page = z.object({ data: operationsPageSchema }).parse(await (await request(list)).json());
    expect(page.data.operations).toHaveLength(1);
    expect(page.data.operations[0]?.terms.transactionSummary).toBeUndefined();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("prepares an existing legacy custody position withdrawal and queues it without any inline signer", async () => {
    const { positionId, walletId } = await seedQuotedCustodyWithdrawal();
    const prepared = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "10" } },
      "legacy-exit"
    );
    expect(prepared.status, await prepared.clone().text()).toBe(202);
    const operation = await readOperation(prepared);
    expect(operation).toMatchObject({
      kind: "earn.withdraw",
      status: "prepared",
      nextAction: { type: "submit" },
      intent: { positionId },
      terms: {
        estimate: { mint: TOKEN, value: "9.9" },
        providerFee: { mint: TOKEN, value: "0.001" },
        minimumRemainingShares: { mint: SHARE, value: "0.000936" },
        fees: [{ kind: OPERATION_NETWORK_FEE_KIND.wallet, mint: SOL_MINT, value: "0.000005001" }],
      },
    });
    expect(mocks.quoteWithdrawal).toHaveBeenCalledTimes(1);
    expect(mocks.withdrawBuild).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        positionId,
        custodyWalletId: walletId,
        ownerAddress: owner,
        shares: "10",
        // Privy signs v1, so a build too large for v0 may fall back to it.
        allowedTransactionVersion: 1,
      })
    );
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      {
        actionId: operation.actionId,
        version: operation.version,
      },
      "execute-legacy-exit"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    expect(await readOperation(accepted)).toMatchObject({ status: "queued", result: null });
    expect(await unfinishedCounts()).toEqual({ positions: 1, movements: 0 });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("prepares the route a withdrawal names, and answers a closed one with its reason", async () => {
    mocks.withdrawalEnabled = true;
    mocks.withdrawalChoices = true;
    const walletId = await seedOperationCustodyWallet("named_route");
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    mocks.queuedBuild.mockResolvedValue({
      id: "named_queue_build",
      unsignedTransaction: unsigned,
      lastValidBlockHeight: "100",
      feeMode: "wallet",
      build: { quoted_assets: "9.8", token_mint: TOKEN },
    });
    const amount = { kind: "shares", value: "10" };
    const queued = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount, route: "solver_queue" },
      "prepare-named-queue"
    );
    expect(queued.status, await queued.clone().text()).toBe(202);
    const operation = await readOperation(queued);
    expect(operation).toMatchObject({
      intent: { route: "solver_queue" },
      nextAction: { type: "submit" },
      terms: {
        selectedOptionId: "solver_queue",
        transactionSummary: { walletId, feePayer: owner, providerChanges: "none" },
        options: [{ id: "solver_queue" }, { id: "direct" }],
      },
    });
    expect(mocks.queuedBuild).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ scale: QUEUED_SCALE })
    );
    expect(mocks.withdrawBuild).not.toHaveBeenCalled();

    const unknown = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount, route: "recover_expired_escrow" },
      "prepare-named-recovery"
    );
    expect(unknown.status, await unknown.clone().text()).toBe(400);

    mocks.directWithdrawalAvailable = false;
    const closedRoute = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount, route: "direct" },
      "prepare-named-closed"
    );
    expect(closedRoute.status, await closedRoute.clone().text()).toBe(400);
    expect(await closedRoute.json()).toMatchObject({
      error: { message: "The vault isn't taking instant withdrawals" },
    });
    expect(mocks.withdrawBuild).not.toHaveBeenCalled();
  });

  it("reads the stored solver request state and dates from both operation routes", async () => {
    mocks.withdrawalEnabled = true;
    mocks.withdrawalChoices = true;
    const walletId = await seedOperationCustodyWallet("queue_read");
    const positionId = generateEarnPositionId();
    const requestId = "earn_vault_withdrawal_request_queue_read";
    const db = getDb(env);
    await db.execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    mocks.queuedBuild.mockResolvedValue({
      id: "queue_read_build",
      unsignedTransaction: unsigned,
      lastValidBlockHeight: "100",
      feeMode: "wallet",
      build: { quoted_assets: "9.9", token_mint: TOKEN },
    });
    const prepared = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "10" }, route: "solver_queue" },
      "prepare-queue-read"
    );
    expect(prepared.status, await prepared.clone().text()).toBe(202);
    const operation = await readOperation(prepared);
    expect(operation.terms.options[0]?.estimatedSeconds).toBe(600);

    // The durable request exists before the solver has an observed payment window.
    await db.execute(
      `INSERT INTO earn_vault_withdrawal_requests (
       id, organization_id, project_id, environment, provider, position_id,
       custody_wallet_id, owner_address, vault_address, token_mint, share_mint,
       request_address, status, shares, quoted_assets, share_decimals, asset_decimals,
       discount_bps, provider_state_observed, maturity_timestamp, deadline_timestamp,
       client_request_id, idempotency_fingerprint, creation_signature)
       VALUES (?, ?, ?, 'sandbox', 'kamino', ?, ?, ?, ?, ?, ?, ?, 'creating',
               '10', '9.9', 6, 6, 25, FALSE, 1700000060, 1700000120,
               'queue-read', 'queue-read-fingerprint', 'creation-signature')`,
      [
        requestId,
        tenant.org.id,
        tenant.project.id,
        positionId,
        walletId,
        owner,
        VAULT,
        TOKEN,
        SHARE,
        VAULT,
      ]
    );
    const resourceRef = { kind: "earn.withdrawal_request", id: requestId };
    await db.execute(
      `UPDATE operations SET status = 'submitted', resource_ref = ?::jsonb,
         next_action = ?::jsonb WHERE id = ?`,
      [
        JSON.stringify(resourceRef),
        JSON.stringify({ type: "wait", reason: "Waiting for transaction confirmation" }),
        operation.id,
      ]
    );

    async function expectQueueRead(
      status: Operation["status"],
      withdrawalRequest: OperationWithdrawalRequest,
      settlementOutcome: NonNullable<Operation["result"]>["settlementOutcome"] = null
    ) {
      const [detail, list] = await Promise.all([
        request(`operations/${operation.id}`),
        request(`operations?operationIds=${operation.id}`),
      ]);
      expect(detail.status, await detail.clone().text()).toBe(200);
      expect(list.status, await list.clone().text()).toBe(200);
      const read = await readOperation(detail);
      expect(read).toMatchObject({
        status,
        resourceRef,
        result: { withdrawalRequest, settledAmount: null, settlementOutcome },
      });
      expect(read.terms.estimate).toEqual({ mint: TOKEN, value: "9.9" });
      expect(read.result?.requestAmount).toEqual(
        status === "submitted" ? undefined : { mint: TOKEN, value: "9.8" }
      );
      const page = z.object({ data: operationsPageSchema }).parse(await list.json());
      expect(page.data.operations).toEqual([read]);
    }

    await expectQueueRead("submitted", {
      status: "creating",
      paymentCanStartAt: null,
      sharesRecoverableAfter: null,
    });
    const repository = createPostgresEarnVaultWithdrawalRequestsRepository(db);
    const scope = { organizationId: tenant.org.id, withdrawalRequestId: requestId };
    const dates = {
      paymentCanStartAt: "2025-01-02T00:00:00.000Z",
      sharesRecoverableAfter: "2025-01-05T00:00:00.000Z",
    };
    for (const status of EARN_LIVE_VAULT_WITHDRAWAL_REQUEST_STATUSES) {
      await repository.advanceRequest({
        ...scope,
        toStatus: status,
        nonce: "7",
        creationTimestamp: "1735689600",
        quotedAssets: "9.8",
        maturityTimestamp: "1735776000",
        deadlineTimestamp: "1736035200",
      });
      await expectQueueRead("settling", { status, ...dates });
    }
    await repository.advanceRequest({ ...scope, toStatus: "closed_or_unknown" });
    await expectQueueRead("settling", { status: "closed_or_unknown", ...dates });
    await repository.advanceRequest({
      ...scope,
      toStatus: "cancelled",
      closingSignature: "cancelled-signature",
    });
    await expectQueueRead("cancelled", { status: "cancelled", ...dates }, "cancelled");
  });

  it("refreshes a withdrawal whose stored route only a later revision declares", async () => {
    mocks.withdrawalEnabled = true;
    mocks.withdrawalChoices = true;
    const walletId = await seedOperationCustodyWallet("stored_route");
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    const operation = await readOperation(
      await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "10" } },
        "stored-route-prepare"
      )
    );
    expect(operation.terms.selectedOptionId).toBe("direct");
    // A revision that adds a route stores it; this one, still serving, must read and refresh it.
    await storeLaterRevisionIntent(operation.id, { route: "issuer_redemption" });
    const refreshed = await request(
      `operations/${operation.id}/refresh`,
      "POST",
      { actionId: operation.actionId, version: operation.version },
      "stored-route-refresh"
    );
    expect(refreshed.status, await refreshed.clone().text()).toBe(202);
    expect(await readOperation(refreshed)).toMatchObject({
      intent: { route: "issuer_redemption" },
      terms: { selectedOptionId: "direct" },
    });
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(2);
  });

  it("never lets an owner who holds the instant transaction switch routes on refresh", async () => {
    mocks.withdrawalEnabled = true;
    mocks.withdrawalChoices = true;
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, owner, VAULT, SHARE, TOKEN]
    );
    const operation = await readOperation(
      await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "10" } },
        "owner-instant"
      )
    );
    expect(operation.nextAction).toMatchObject({ type: "sign_transaction", transaction: unsigned });
    expect(operation.terms.options.map((option) => option.id)).toEqual(["direct", "solver_queue"]);
    const before = await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [
      operation.id,
    ]);
    // The owner may already have signed and sent the instant bytes; SDP can't take them back.
    const switched = await request(
      `operations/${operation.id}/refresh`,
      "POST",
      { actionId: operation.actionId, version: operation.version, optionId: "solver_queue" },
      "owner-switch-to-queue"
    );
    expect(switched.status, await switched.clone().text()).toBe(409);
    expect(await switched.json()).toMatchObject({
      error: { details: { reason: "wallet_transaction_outcome_unknown" } },
    });
    expect(mocks.queuedBuild).not.toHaveBeenCalled();
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(1);
    expect(
      await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [operation.id])
    ).toEqual(before);
  });

  it("names the other open routes only when the instant route's vault comes up short", async () => {
    mocks.withdrawalEnabled = true;
    mocks.withdrawalChoices = true;
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, owner, VAULT, SHARE, TOKEN]
    );
    mocks.readPositions.mockResolvedValue([
      {
        providerReference: VAULT,
        owner,
        tokenMint: TOKEN,
        shareMint: SHARE,
        cluster: "devnet",
        shares: "10",
      },
    ]);
    const balanceWords =
      "Vault withdrawal simulation failed: a token account does not hold enough tokens for this transaction.";
    const shortfall = () =>
      new vaultWallet.WithdrawalTokenShortfall(balanceWords, { simulation: "InsufficientFunds" });
    // All reads the owner's shares live, so a shortfall left is the vault's.
    for (const [tag, body] of [
      ["pick", { positionId, amount: { kind: "all" } }],
      ["named", { positionId, amount: { kind: "all" }, route: "direct" }],
    ] as const) {
      mocks.withdrawBuild.mockRejectedValueOnce(shortfall());
      const refused = await request("earn/withdraw", "POST", body, `prepare-short-${tag}`);
      expect(refused.status, await refused.clone().text()).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: {
          message:
            "The instant route can't pay this withdrawal right now: a token account in the transaction holds too few tokens.",
          details: {
            reason: "withdrawal_route_unavailable",
            route: "direct",
            routes: ["solver_queue"],
            simulation: "InsufficientFunds",
          },
        },
      });
    }
    expect(mocks.queuedBuild).not.toHaveBeenCalled();

    // Shares nobody read may be more than the owner holds: that keeps the balance error, as
    // does any other refusal.
    for (const [tag, refusal] of [
      ["shares", shortfall()],
      [
        "slippage",
        new AppError("BAD_REQUEST", "Raise the slippage", { reason: "slippage_exceeded" }),
      ],
      ["unrelated", new AppError("BAD_REQUEST", "Withdrawal simulation failed")],
    ] as const) {
      mocks.withdrawBuild.mockRejectedValueOnce(refusal);
      const answered = await request(
        "earn/withdraw",
        "POST",
        { positionId, amount: { kind: "shares", value: "10" } },
        `prepare-${tag}`
      );
      expect(answered.status).toBe(400);
      const { error } = await answered.json();
      expect(error.message).toBe(refusal.message);
      expect(error.details?.routes).toBeUndefined();
    }
  });

  it("prepares the instant route, switches routes on refresh, and never changes authority", async () => {
    mocks.withdrawalEnabled = true;
    mocks.withdrawalChoices = true;
    const walletId = await seedOperationCustodyWallet("withdrawal_choices");
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, custody_wallet_id, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, walletId, VAULT, SHARE, TOKEN]
    );
    mocks.queuedBuild.mockResolvedValue({
      id: "queued_build",
      unsignedTransaction: unsigned,
      lastValidBlockHeight: "100",
      feeMode: "wallet",
      build: { quoted_assets: "9.8", token_mint: TOKEN },
    });
    const initial = await request(
      "earn/withdraw",
      "POST",
      { positionId, amount: { kind: "shares", value: "10" } },
      "prepare-withdrawal-choices"
    );
    expect(initial.status, await initial.clone().text()).toBe(202);
    const operation = await readOperation(initial);
    // SDP takes the instant exit itself and lists the queue beside it.
    expect(operation.nextAction).toEqual({ type: "submit" });
    expect(operation.terms.selectedOptionId).toBe("direct");
    expect(operation.terms.options.map((option) => option.id)).toEqual(["direct", "solver_queue"]);
    expect(operation.terms.options.map((option) => option.settlement)).toEqual([
      "instant",
      "delayed",
    ]);
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(1);
    expect(mocks.queuedBuild).not.toHaveBeenCalled();
    const reviewed = { actionId: operation.actionId, version: operation.version };
    const refreshPath = `operations/${operation.id}/refresh`;
    for (const [tag, body, status] of [
      ["unknown", { ...reviewed, optionId: "unknown" }, 400],
      ["stale", { ...reviewed, version: reviewed.version + 1, optionId: "solver_queue" }, 409],
    ] as const) {
      const response = await request(refreshPath, "POST", body, `choice-${tag}`);
      expect(response.status, await response.clone().text()).toBe(status);
    }
    const otherKey = await seedEarnApiKey(env, tenant, {
      id: "other-choice-principal",
      grants: ["earn.read", "earn.execute"],
      environment: "sandbox",
    });
    const otherPrincipal = await request(
      refreshPath,
      "POST",
      { ...reviewed, optionId: "solver_queue" },
      "choice-other-principal",
      otherKey
    );
    expect(otherPrincipal.status, await otherPrincipal.clone().text()).toBe(409);
    expect(mocks.queuedBuild).not.toHaveBeenCalled();

    const queued = await request(
      refreshPath,
      "POST",
      { ...reviewed, optionId: "solver_queue" },
      "switch-to-queue"
    );
    expect(queued.status, await queued.clone().text()).toBe(202);
    const switched = await readOperation(queued);
    expect(switched).toMatchObject({
      id: operation.id,
      version: operation.version + 1,
      status: "prepared",
      intent: operation.intent,
      nextAction: { type: "submit" },
      terms: { selectedOptionId: "solver_queue", estimate: { mint: TOKEN, value: "9.8" } },
      buildRef: { kind: "earn.queued_transaction", id: "queued_build" },
    });
    expect(operation.terms.providerFee).toEqual({ mint: TOKEN, value: "0.001" });
    expect(switched.terms.providerFee).toBeUndefined();
    expect(switched.terms.minimumRemainingShares).toEqual({ mint: SHARE, value: "1" });
    expect(switched.terms.options).toMatchObject([
      { id: "solver_queue", amount: { mint: TOKEN, value: "9.8" } },
      { id: "direct", amount: { mint: TOKEN, value: "9.9" } },
    ]);
    expect(mocks.queuedBuild).toHaveBeenCalledTimes(1);

    const selected = await request(
      refreshPath,
      "POST",
      { actionId: switched.actionId, version: switched.version, optionId: "direct" },
      "select-direct"
    );
    expect(selected.status, await selected.clone().text()).toBe(202);
    const prepared = await readOperation(selected);
    expect(prepared).toMatchObject({
      id: operation.id,
      version: switched.version + 1,
      status: "prepared",
      intent: operation.intent,
      nextAction: { type: "submit" },
      terms: { selectedOptionId: "direct", options: [{ id: "direct" }, { id: "solver_queue" }] },
    });
    expect(prepared.actionId).not.toBe(switched.actionId);
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(2);
    const replay = await request(
      refreshPath,
      "POST",
      { actionId: switched.actionId, version: switched.version, optionId: "direct" },
      "select-direct"
    );
    expect((await readOperation(replay)).actionId).toBe(prepared.actionId);
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(2);

    const refreshedResponse = await request(
      refreshPath,
      "POST",
      { actionId: prepared.actionId, version: prepared.version },
      "refresh-selected-direct"
    );
    expect(refreshedResponse.status, await refreshedResponse.clone().text()).toBe(202);
    const refreshed = await readOperation(refreshedResponse);
    expect(refreshed.nextAction).toEqual({ type: "submit" });
    expect(refreshed.terms.selectedOptionId).toBe("direct");
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(3);
    // The reviewed route stays put: a closed instant exit never becomes the queue on refresh.
    mocks.directWithdrawalAvailable = false;
    const unavailable = await request(
      refreshPath,
      "POST",
      { actionId: refreshed.actionId, version: refreshed.version },
      "no-route-fallback"
    );
    expect(unavailable.status, await unavailable.clone().text()).toBe(400);
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(3);
    expect(mocks.queuedBuild).toHaveBeenCalledTimes(1);
    expect(
      await getDb(env).queryOne(
        `SELECT (SELECT count(*)::int FROM operation_attempts WHERE operation_id = ?) AS attempts,
         (SELECT count(*)::int FROM audit_logs WHERE resource_type = 'earn_operation'
           AND resource_id = ? AND action = 'submit') AS submissions`,
        [operation.id, operation.id]
      )
    ).toEqual({ attempts: 0, submissions: 0 });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
    const accepted = await request(
      `operations/${refreshed.id}/submit`,
      "POST",
      { actionId: refreshed.actionId, version: refreshed.version },
      "submit-selected-withdrawal"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const snapshot = await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [
      operation.id,
    ]);
    const cached = await request(
      refreshPath,
      "POST",
      { actionId: switched.actionId, version: switched.version, optionId: "direct" },
      "select-direct"
    );
    expect(cached.status, await cached.clone().text()).toBe(202);
    expect(cached.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await readOperation(cached)).actionId).toBe(prepared.actionId);
    const current = await readOperation(await request(`operations/${operation.id}`));
    expect(current).toMatchObject({
      actionId: refreshed.actionId,
      status: "queued",
      canCancel: false,
    });
    const refusedRefresh = await request(
      refreshPath,
      "POST",
      { actionId: refreshed.actionId, version: refreshed.version },
      "fresh-refresh-after-submit"
    );
    expect(refusedRefresh.status, await refusedRefresh.clone().text()).toBe(409);
    expect(await refusedRefresh.json()).toMatchObject({
      error: { details: { reason: "operation_already_submitted" } },
    });
    expect(
      await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [operation.id])
    ).toEqual(snapshot);
    expect(mocks.withdrawBuild).toHaveBeenCalledTimes(3);
    expect(
      await getDb(env).queryOne(
        "SELECT count(*)::int AS attempts FROM operation_attempts WHERE operation_id = ?",
        [operation.id]
      )
    ).toEqual({ attempts: 1 });
  });

  it("leaves failed signing outcomes terminal while fresh accepted work advances", async () => {
    const walletId = await seedOperationCustodyWallet("refused_operation");
    const refusedResponse = await request(
      "earn/deposit",
      "POST",
      { strategyId, source: { walletId }, amount: { mint: TOKEN, value: "10" } },
      "prepare-refused"
    );
    expect(refusedResponse.status, await refusedResponse.clone().text()).toBe(202);
    const refused = await readOperation(refusedResponse);
    const acceptedRefusal = await request(
      `operations/${refused.id}/submit`,
      "POST",
      { actionId: refused.actionId, version: refused.version },
      "refused-accepted"
    );
    expect(acceptedRefusal.status, await acceptedRefusal.clone().text()).toBe(202);
    await getDb(env).execute(
      `UPDATE operations SET status = 'failed', next_action = NULL,
      resource_ref = ?::jsonb, error = ?::jsonb, updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`,
      [
        JSON.stringify({ kind: "custody.proposal_not_sent", id: "resolved-refusal" }),
        JSON.stringify({
          code: "SIGNING_REJECTED",
          message: "Proposal was not dispatched; review again",
        }),
        refused.id,
      ]
    );
    const before = await getDb(env).queryOne<{ fence: number }>(
      "SELECT fence FROM operations WHERE id = ?",
      [refused.id]
    );
    const freshResponse = await request(
      "earn/deposit",
      "POST",
      {
        strategyId,
        source: { ownerAddress: owner },
        amount: { mint: TOKEN, value: "10" },
      },
      "prepare-after-refusal"
    );
    expect(freshResponse.status, await freshResponse.clone().text()).toBe(202);
    const fresh = await readOperation(freshResponse);
    expect(
      (
        await request(
          `operations/${fresh.id}/submit`,
          "POST",
          action(fresh),
          "execute-after-refusal"
        )
      ).status
    ).toBe(202);
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    expect((await readOperation(await request(`operations/${fresh.id}`))).status).toBe("submitted");
    expect((await readOperation(await request(`operations/${refused.id}`))).status).toBe("failed");
    expect(
      await getDb(env).queryOne("SELECT fence FROM operations WHERE id = ?", [refused.id])
    ).toEqual(before);
    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
  });

  describe("unsent and refused submissions in the real operation store", () => {
    const reconcile = () =>
      runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
        runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          reconcileOperations(env)
        )
      );
    const stored = (id: string) =>
      getDb(env).queryOne<{ status: string; fence: number }>(
        "SELECT status, fence FROM operations WHERE id = ?",
        [id]
      );
    function proveUnsent(verdict: "expired" | "pending") {
      const unsentVerdict = vi
        .fn<observationRpc.OperationObservationRpc["unsentVerdict"]>()
        .mockResolvedValue(verdict);
      vi.spyOn(observationRpc, "createOperationObservationRpc").mockReturnValue({
        confirmedHeight: async () => 50n,
        hasSignature: async () => false,
        unsentVerdict,
      });
      return unsentVerdict;
    }
    async function acceptOwnerDeposit(key: string) {
      const operation = await prepare();
      const accepted = await request(
        `operations/${operation.id}/submit`,
        "POST",
        action(operation),
        key
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      return operation;
    }

    it("fails revoked owner bytes once history proves they expired unsent, and keeps them failed", async () => {
      const operation = await acceptOwnerDeposit("execute-then-revoke");
      await getDb(env).execute("UPDATE api_keys SET grants = '{earn.read}' WHERE id = ?", [
        apiKey.id,
      ]);
      const unsentVerdict = proveUnsent("expired");
      await reconcile();
      expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
        status: "failed",
        nextAction: null,
        resourceRef: null,
        error: { code: "TRANSACTION_EXPIRED" },
      });
      const ended = await stored(operation.id);
      await reconcile();
      expect(await stored(operation.id)).toEqual(ended);
      expect(unsentVerdict).toHaveBeenCalledTimes(1);
      expect(mocks.broadcast).not.toHaveBeenCalled();
      expect(await unfinishedCounts()).toEqual({ movements: 0, positions: 0 });
    });

    it("keeps revoked owner bytes waiting while they can still land", async () => {
      const operation = await acceptOwnerDeposit("execute-then-revoke-pending");
      await getDb(env).execute("UPDATE api_keys SET grants = '{earn.read}' WHERE id = ?", [
        apiKey.id,
      ]);
      proveUnsent("pending");
      await reconcile();
      expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
        status: "awaiting_signature",
        nextAction: { type: "wait" },
        error: null,
      });
      expect(mocks.broadcast).not.toHaveBeenCalled();
    });

    it("fails bytes whose cancellation was recorded beside an accepted submit once they provably never landed", async () => {
      const operation = await acceptOwnerDeposit("execute-then-cancel");
      await getDb(env).execute(
        "UPDATE operations SET cancel_requested_at = sdp_iso_now() WHERE id = ?",
        [operation.id]
      );
      proveUnsent("expired");
      await reconcile();
      expect(await readOperation(await request(`operations/${operation.id}`))).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "TRANSACTION_EXPIRED" },
      });
      expect(mocks.broadcast).not.toHaveBeenCalled();
    });

    it("ends a custody deposit its wallet policy refused without asking the provider again", async () => {
      const walletId = await seedOperationCustodyWallet("policy_refused");
      mocks.transactionHandle.mockResolvedValue({ kind: "signer" });
      const rawSigner = await createSignerFromKeyPair(keyPair);
      const providerSign = vi.fn<typeof rawSigner.signTransactions>(async () => {
        throw new SigningError("Blocked by wallet policy", "POLICY_REFUSED");
      });
      mocks.sign.mockImplementation(
        async (
          { organizationId, projectId, custodyWalletId }: CustodyWalletRef,
          movement: MovementId
        ) => {
          const scope = { organizationId, projectId };
          const subject = { custodyWalletId };
          return keychainTestSigner(
            { address: rawSigner.address, signTransactions: providerSign },
            "privy",
            admissionCheck(
              async () =>
                decideMovement(
                  movement,
                  await readMoneyAdmissionFacts(requestEnv, scope, movement, subject),
                  subject
                ),
              { ...scope, ...subject, movement, provider: "privy", credential: null }
            )
          );
        }
      );
      const prepared = await request(
        "earn/deposit",
        "POST",
        { strategyId, source: { walletId }, amount: { mint: TOKEN, value: "10" } },
        "prepare-policy-refused"
      );
      expect(prepared.status, await prepared.clone().text()).toBe(202);
      const deposit = await readOperation(prepared);
      const accepted = await request(
        `operations/${deposit.id}/submit`,
        "POST",
        { actionId: deposit.actionId, version: deposit.version },
        "submit-policy-refused"
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      await reconcile();
      expect(await readOperation(await request(`operations/${deposit.id}`))).toMatchObject({
        status: "failed",
        nextAction: null,
        error: { code: "CUSTODY_POLICY_REFUSED" },
      });
      await reconcile();
      expect(providerSign).toHaveBeenCalledTimes(1);
      expect(mocks.broadcast).not.toHaveBeenCalled();
    });
  });

  it("fails closed when deposit audit admission cannot persist", async () => {
    const operation = await prepare();
    const audit = vi
      .spyOn(AuditService.prototype, "beginCriticalWithin")
      .mockRejectedValueOnce(new Error("audit ledger unavailable"));
    const rejected = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "audit-down"
    );
    expect(rejected.status, await rejected.clone().text()).toBe(500);
    expect(audit).toHaveBeenCalledTimes(1);
    const attempt = await getDb(env).queryOne<{
      signed_transaction: string | null;
      execution_requested_at: string | null;
      audit_intent_id: string | null;
    }>(
      "SELECT signed_transaction, execution_requested_at, audit_intent_id FROM operation_attempts WHERE operation_id = ?",
      [operation.id]
    );
    expect(attempt).toEqual({
      signed_transaction: null,
      execution_requested_at: null,
      audit_intent_id: null,
    });
    expect((await readOperation(await request(`operations/${operation.id}`))).status).toBe(
      "prepared"
    );
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
    audit.mockRestore();
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
    const retry = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "audit-recovered"
    );
    expect(retry.status, await retry.clone().text()).toBe(202);
    expect((await readOperation(retry)).status).toBe("queued");
  });

  it("replays accepted queued bytes after HTTP key loss without another attempt or audit", async () => {
    const operation = await prepare();
    const path = `operations/${operation.id}/submit`;
    const first = await request(path, "POST", action(operation), "accepted-first");
    expect(first.status, await first.clone().text()).toBe(202);
    const before = await getDb(env).queryOne(
      "SELECT id, signed_transaction, signature, execution_requested_at, audit_intent_id FROM operation_attempts WHERE operation_id = ?",
      [operation.id]
    );
    await expireIdempotencyKey("accepted-first");
    for (const key of ["accepted-first", "accepted-new-key"]) {
      const replay = await request(path, "POST", action(operation), key);
      expect(replay.status, await replay.clone().text()).toBe(202);
      expect(await readOperation(replay)).toMatchObject({ id: operation.id, status: "queued" });
    }
    const different = await transaction("different signed financial instruction");
    const refused = await request(
      path,
      "POST",
      action(operation, different.signed),
      "accepted-wrong-body"
    );
    expect(refused.status, await refused.clone().text()).toBe(400);
    expect(
      await getDb(env).queryOne(
        "SELECT id, signed_transaction, signature, execution_requested_at, audit_intent_id FROM operation_attempts WHERE operation_id = ?",
        [operation.id]
      )
    ).toEqual(before);
    expect(
      await getDb(env).queryOne(
        "SELECT count(*)::int AS count FROM operation_attempts WHERE operation_id = ?",
        [operation.id]
      )
    ).toEqual({ count: 1 });
    expect(
      await getDb(env).queryOne(
        "SELECT count(*)::int AS count FROM audit_logs WHERE action = 'submit' AND resource_type = 'earn_operation' AND resource_id = ?",
        [operation.id]
      )
    ).toEqual({ count: 1 });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(await unfinishedCounts()).toEqual({ positions: 0, movements: 0 });
  });

  it("replays the saved preparation, then recovers the current operation after key expiry", async () => {
    const operation = await prepare();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "execute-projected"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    const submitted = await readOperation(await request(`operations/${operation.id}`));
    expect(submitted.resourceRef?.kind).toBe("earn.movement");
    // The movement finalizes before the operation row catches up.
    const finalizedAt = new Date().toISOString();
    await getDb(env).execute(
      "UPDATE earn_movements SET status = 'finalized', confirmed_at = ?, chain_finalized_at = ?, settled_at = ? WHERE id = ?",
      [finalizedAt, finalizedAt, finalizedAt, submitted.resourceRef?.id]
    );
    const cached = await request("earn/deposit", "POST", depositBody("10"), "prepare-one");
    expect(cached.status).toBe(202);
    expect(cached.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await readOperation(cached)).toEqual(operation);

    await expireIdempotencyKey("prepare-one");
    const replay = await request("earn/deposit", "POST", depositBody("10"), "prepare-one");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const detail = await readOperation(await request(`operations/${operation.id}`));
    expect(detail.status).toBe("completed");
    expect(detail.result).not.toBeNull();
    expect(await readOperation(replay)).toEqual(detail);
    expect(mocks.build).toHaveBeenCalledTimes(1);
  });

  it("answers a same-key deposit past the key's retention from its row before quota, and refuses another body", async () => {
    const operation = await prepare();
    await expireIdempotencyKey("prepare-one");
    const quota = vi
      .spyOn(meteredQuota, "enforceMeteredQuota")
      .mockRejectedValue(new AppError("RATE_LIMITED", "Provider-read quota exceeded"));

    const replay = await request("earn/deposit", "POST", depositBody("10"), "prepare-one");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await readOperation(replay)).toEqual(operation);
    const changed = await request("earn/deposit", "POST", depositBody("11"), "prepare-one");
    expect(changed.status, await changed.clone().text()).toBe(422);
    expect(await changed.json()).toMatchObject({ error: { code: "IDEMPOTENCY_KEY_REUSED" } });
    expect(quota).not.toHaveBeenCalled();
    expect(mocks.build).toHaveBeenCalledOnce();
  });

  it("answers a same-key withdrawal past the key's retention from its row", async () => {
    mocks.withdrawalEnabled = true;
    const positionId = generateEarnPositionId();
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider,
       kind, owner_address, vault_address, share_mint, token_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'kamino', 'vault_direct', ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
      [positionId, tenant.org.id, tenant.project.id, owner, VAULT, SHARE, TOKEN]
    );
    const body = { positionId, amount: { kind: "shares", value: "10" } };
    const prepared = await request("earn/withdraw", "POST", body, "withdraw-one");
    expect(prepared.status, await prepared.clone().text()).toBe(202);
    const { id } = await readOperation(prepared);
    await expireIdempotencyKey("withdraw-one");

    const replay = await request("earn/withdraw", "POST", body, "withdraw-one");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await readOperation(replay)).toEqual(
      await readOperation(await request(`operations/${id}`))
    );
    expect(mocks.withdrawBuild).toHaveBeenCalledOnce();
  });

  it("answers a deposit-limit refusal from a same-key row committed concurrently", async () => {
    const resolveLimit = vi
      .spyOn(partnerDepositLimits, "resolveEarnPartnerDepositLimit")
      .mockReturnValue({ mode: "enforce", windowSeconds: 3600, hardLimit: "10" });
    const operation = await prepare();
    await expireIdempotencyKey("prepare-one");
    resolveLimit.mockClear();
    missReplayStepLookup();

    const replay = await request("earn/deposit", "POST", depositBody("10"), "prepare-one");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await readOperation(replay)).toEqual(operation);
    expect(resolveLimit).toHaveBeenCalled();
    expect(mocks.build).toHaveBeenCalledOnce();
  });

  it("answers a lost insert race from the same-key row that won it", async () => {
    const operation = await prepare();
    await expireIdempotencyKey("prepare-one");
    missReplayStepLookup();

    const replay = await request("earn/deposit", "POST", depositBody("10"), "prepare-one");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await readOperation(replay)).toEqual(operation);
    expect(mocks.build).toHaveBeenCalledTimes(2);
  });

  it("does not replace an exposed address transaction after expiry without outcome evidence", async () => {
    const operation = await prepare();
    await getDb(env).execute(
      `UPDATE operations SET terms = jsonb_set(terms, '{expiresAt}', '"2020-01-01T00:00:00.000Z"') WHERE id = ?`,
      [operation.id]
    );
    const before = await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [
      operation.id,
    ]);
    const response = await request(
      `operations/${operation.id}/refresh`,
      "POST",
      { actionId: operation.actionId, version: operation.version },
      "unsafe-address-refresh"
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { details: { reason: "wallet_transaction_outcome_unknown" } },
    });
    expect(mocks.build).toHaveBeenCalledTimes(1);
    expect(
      await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [operation.id])
    ).toEqual(before);
    expect(
      await getDb(env).queryOne(
        "SELECT count(*)::int AS count FROM operation_attempts WHERE operation_id = ?",
        [operation.id]
      )
    ).toEqual({ count: 0 });
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("refuses to revoke exposed owner bytes without recording cancellation intent", async () => {
    const operation = await prepare();
    expect(operation.canCancel).toBe(false);
    const before = await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [
      operation.id,
    ]);
    const response = await request(
      `operations/${operation.id}/cancel`,
      "POST",
      {},
      "cancel-exposed-owner"
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { details: { reason: "wallet_transaction_outcome_unknown" } },
    });
    expect(
      await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [operation.id])
    ).toEqual(before);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.transactionHandle).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each(["queued", "awaiting_signature", "submitted", "settling", "completed", "failed"])(
    "rejects fresh cancellation and refresh of accepted %s operations without changing anything",
    async (status) => {
      const walletId = await seedOperationCustodyWallet(`accepted_${status}`);
      const prepared = await readOperation(
        await request(
          "earn/deposit",
          "POST",
          { strategyId, source: { walletId }, amount: { mint: TOKEN, value: "10" } },
          "prepare-accepted-state"
        )
      );
      expect(prepared.canCancel).toBe(true);
      const accepted = await request(
        `operations/${prepared.id}/submit`,
        "POST",
        { actionId: prepared.actionId, version: prepared.version },
        "submit-accepted-state"
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      expect((await readOperation(accepted)).canCancel).toBe(false);
      await getDb(env).execute(
        "UPDATE operations SET status = ?, next_action = ?::jsonb WHERE id = ?",
        [
          status,
          status === "completed" || status === "failed"
            ? null
            : JSON.stringify({ type: "wait", reason: "Tracking the accepted transaction" }),
          prepared.id,
        ]
      );
      const before = await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [
        prepared.id,
      ]);
      const attempts = await getDb(env).queryMany(
        "SELECT * FROM operation_attempts WHERE operation_id = ?",
        [prepared.id]
      );
      for (const mutation of ["cancel", "refresh"]) {
        const response = await request(
          `operations/${prepared.id}/${mutation}`,
          "POST",
          mutation === "cancel" ? {} : { actionId: prepared.actionId, version: prepared.version },
          `refuse-${mutation}`
        );
        expect(response.status, await response.clone().text()).toBe(409);
        expect(await response.json()).toMatchObject({
          error: { details: { reason: "operation_already_submitted" } },
        });
      }
      expect(
        await getDb(env).queryOne("SELECT * FROM operations WHERE id = ?", [prepared.id])
      ).toEqual(before);
      expect(
        await getDb(env).queryMany("SELECT * FROM operation_attempts WHERE operation_id = ?", [
          prepared.id,
        ])
      ).toEqual(attempts);
      expect(mocks.build).toHaveBeenCalledOnce();
      expect(mocks.sign).not.toHaveBeenCalled();
      expect(mocks.transactionHandle).not.toHaveBeenCalled();
      expect(mocks.broadcast).not.toHaveBeenCalled();
    }
  );

  it("rejects a different signed message and stale action without queueing money work", async () => {
    const operation = await prepare();
    const forged = await transaction("different financial instructions");
    const rejected = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation, forged.signed),
      "forged-one"
    );
    expect(rejected.status, await rejected.clone().text()).toBe(400);
    const stale = await request(
      `operations/${operation.id}/submit`,
      "POST",
      { ...action(operation), version: operation.version + 1 },
      "stale-one"
    );
    expect(stale.status, await stale.clone().text()).toBe(409);
    const stored = await getDb(env).queryOne<{
      signed_transaction: string | null;
      execution_requested_at: string | null;
    }>(
      "SELECT signed_transaction, execution_requested_at FROM operation_attempts WHERE operation_id = ?",
      [operation.id]
    );
    expect(stored).toEqual({ signed_transaction: null, execution_requested_at: null });
    expect((await readOperation(await request(`operations/${operation.id}`))).status).toBe(
      "prepared"
    );
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("keeps address history owner-filtered and refuses another tenant's operation", async () => {
    const operation = await prepare();
    const unfiltered = await request("operations");
    expect(await unfiltered.json()).toMatchObject({ data: { operations: [] } });
    for (const scope of ["customers", "all"]) {
      expect((await request(`operations?scope=${scope}`)).status).toBe(400);
      const list = await app.request(
        `/v1/operations?scope=${scope}`,
        { headers: clerkHeaders(tenant.token, tenant.project.id) },
        requestEnv
      );
      expect(await list.json()).toMatchObject({
        data: {
          operations: [{ id: operation.id }],
          ownerWallets: { [operation.id]: { address: owner } },
        },
      });
    }
    const scoped = await request(`operations?ownerAddress=${owner}`);
    expect(await scoped.json()).toMatchObject({ data: { operations: [{ id: operation.id }] } });
    const active = await request(`operations?ownerAddress=${owner}&status=active&limit=1`);
    expect(active.status).toBe(200);
    expect(await active.json()).toMatchObject({
      data: { operations: [{ id: operation.id, status: "prepared" }], nextCursor: null },
    });
    const batch = await request(
      `operations?ownerAddress=${owner}&operationIds=${operation.id},missing`
    );
    expect(await batch.json()).toMatchObject({ data: { operations: [{ id: operation.id }] } });
    const hidden = await request(`operations?operationIds=${operation.id}`);
    expect(await hidden.json()).toMatchObject({ data: { operations: [] } });
    const omitted = await request(`operations?ownerAddress=${owner}&operationIds=missing`);
    expect(await omitted.json()).toMatchObject({ data: { operations: [] } });
    const other = await seedEarnAuthzTenant(env, "core_operation_other", {
      environment: "sandbox",
    });
    const otherKey = await seedEarnApiKey(env, other, {
      id: "core_operation_other",
      grants: ["earn.read", "earn.execute"],
      environment: "sandbox",
    });
    const foreignBatch = await request(
      `operations?ownerAddress=${owner}&operationIds=${operation.id}`,
      "GET",
      undefined,
      undefined,
      otherKey
    );
    expect(await foreignBatch.json()).toMatchObject({ data: { operations: [] } });
    expect(
      (await request(`operations/${operation.id}`, "GET", undefined, undefined, otherKey)).status
    ).toBe(404);
    expect(
      (
        await request(
          `operations/${operation.id}/submit`,
          "POST",
          action(operation),
          "other-one",
          otherKey
        )
      ).status
    ).toBe(404);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("finds the operation behind its Earn movement for its own tenant only", async () => {
    const operation = await prepare();
    const accepted = await request(
      `operations/${operation.id}/submit`,
      "POST",
      action(operation),
      "execute-movement"
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    await runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () => reconcileOperations(env))
    );
    const submitted = await readOperation(await request(`operations/${operation.id}`));
    expect(submitted.resourceRef?.kind).toBe("earn.movement");
    const movementId = encodeURIComponent(submitted.resourceRef?.id ?? "");
    const found = await request(`operations?ownerAddress=${owner}&movementId=${movementId}`);
    expect(await found.json()).toMatchObject({
      data: { operations: [{ id: operation.id }], nextCursor: null },
    });
    const missing = await request(`operations?ownerAddress=${owner}&movementId=movement_missing`);
    expect(await missing.json()).toMatchObject({ data: { operations: [] } });
    const other = await seedEarnAuthzTenant(env, "core_movement_other", {
      environment: "sandbox",
    });
    const otherKey = await seedEarnApiKey(env, other, {
      id: "core_movement_other",
      grants: ["earn.read"],
      environment: "sandbox",
    });
    const foreign = await request(
      `operations?ownerAddress=${owner}&movementId=${movementId}`,
      "GET",
      undefined,
      undefined,
      otherKey
    );
    expect(await foreign.json()).toMatchObject({ data: { operations: [] } });
  });

  it("lists a strategy's operations by strategyId", async () => {
    const operation = await prepare();
    const listed = async (id: string) =>
      (
        await request(`operations?ownerAddress=${owner}&strategyId=${encodeURIComponent(id)}`)
      ).json();
    expect(await listed(strategyId)).toMatchObject({
      data: { operations: [{ id: operation.id }], nextCursor: null },
    });
    expect(await listed("strategy_other")).toMatchObject({ data: { operations: [] } });
    expect((await request("operations?strategyId=")).status).toBe(400);
  });

  it.each(["", "a".repeat(1025)])("rejects an invalid movement ID (%#)", async (movementId) => {
    expect((await request(`operations?movementId=${encodeURIComponent(movementId)}`)).status).toBe(
      400
    );
  });

  it.each([
    "",
    "a,",
    ",a",
    Array.from({ length: 101 }, (_, i) => `op${i}`).join(","),
    "a".repeat(257),
  ])("rejects invalid operation batch IDs: %s", async (ids) => {
    expect((await request(`operations?operationIds=${encodeURIComponent(ids)}`)).status).toBe(400);
  });
});
