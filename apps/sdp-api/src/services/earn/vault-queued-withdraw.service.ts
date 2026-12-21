import { notImplemented } from "@sdp/earn/errors";
import type {
  EarnVaultParRedemptionQuote,
  EarnVaultParRedemptionRequestPlan,
  EarnVaultQueuedWithdrawalQuote,
  EarnVaultQueuedWithdrawalRequestLookup,
  EarnVaultQueuedWithdrawalRequestPlan,
  EarnVaultTransactionPlan,
} from "@sdp/earn/types";
import { TransactionSignatureMismatchError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { type FetchedTransaction, getTransaction } from "@sdp/rpc/solana";
import { compareDecimalAmounts } from "@sdp/solana/amount";
import type { SdpTransactionVersion } from "@sdp/solana/transaction-message";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { CustodyFinalizedContext } from "@sdp/types/custody-async-transactions";
import { address, type Signature } from "@solana/kit";
import { getDb } from "@/db/client";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import type { ClaimDiscoveredStrategyPositionInput } from "@/db/repositories/earn-movements.repository";
import {
  type CreateSignedQueuedWithdrawalRequestInput,
  createPostgresEarnVaultWithdrawalRequestsRepository,
  type EarnVaultWithdrawalMechanism,
  type EarnVaultWithdrawalRequestActionRow,
  type EarnVaultWithdrawalRequestRow,
  type EarnVaultWithdrawalRequestsRepository,
  type EarnWalletWithdrawalRequestTransactionRow,
  generateEarnVaultWithdrawalRequestActionId,
  generateEarnVaultWithdrawalRequestId,
  generateEarnWalletWithdrawalRequestTransactionId,
  QueuedWithdrawalLeaseConflictError,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { AppError, badRequest, conflict, internalError, notFound } from "@/lib/errors";
import {
  buildEarnVaultParRedemptionFingerprint,
  buildEarnVaultQueuedWithdrawalCancelFingerprint,
  buildEarnVaultQueuedWithdrawalFingerprint,
} from "@/lib/idempotency";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import { verifyEarnTransactionSubmission } from "./async-custody";
import { mustObserveCustodySignature } from "./async-custody-observation";
import {
  resolveVaultParRedemptionClient,
  resolveVaultQueuedWithdrawClient,
} from "./execution-registry";
import { earnRuntime } from "./runtime";
import {
  assertExpiredStrategyEscrow,
  assertStrategyRecoverySource,
} from "./strategy-withdrawal-recovery.service";
import { createVaultDeadline } from "./vault-deadline";
import {
  appendVaultRequestMemo,
  broadcastVaultTransaction,
  compileUnsignedVaultTransaction,
  simulateVaultPlan,
  type UnsignedVaultTransaction,
  VaultTransactionTooLargeError,
} from "./vault-execution.service";
import { readConfirmedBlockHeight } from "./vault-intent-execution.service";
import {
  currentRedemptionCycle,
  findClosingParEventInHistoryPage,
} from "./vault-queued-withdrawal-reconciliation.service";
import { rethrowVaultProviderFailure, withdrawalTooLargeRefusal } from "./vault-refusals";
import { rawSimulationDetails } from "./vault-simulation-error";
import { type VaultFeeMode, vaultRentPayer } from "./vault-sponsorship";

export interface QueuedWithdrawalPosition {
  id: string;
  provider: string;
  vaultAddress: string;
  tokenMint: string;
  shareMint: string;
  ownerAddress: string;
  custodyWalletId?: string | null;
}

/** The tenant behind a keyed request. Its project's cluster scope decides the environment. */
export interface QueuedWithdrawalActor {
  organizationId: string;
  projectId: string;
  userId?: string | null;
  apiKeyId?: string | null;
}

export interface QueuedWithdrawalTermsInput {
  shares: string;
  discountBps: number;
  deadlineSeconds: number;
  mechanism?: "solver_queue";
}

/**
 * A par request redeems position shares, or intermediate the owner already
 * holds (a cancelled request's wYLDS), never both.
 */
export type ParRedemptionTermsInput =
  | { mechanism: "operator_redemption"; shares: string; intermediateAmount?: undefined }
  | { mechanism: "operator_redemption"; intermediateAmount: string; shares?: undefined };

export type AsyncWithdrawalTermsInput = QueuedWithdrawalTermsInput | ParRedemptionTermsInput;

export interface QueuedWithdrawalMutationResult {
  request: EarnVaultWithdrawalRequestRow;
  action: EarnVaultWithdrawalRequestActionRow;
  replayed: boolean;
}

export interface WalletQueuedWithdrawalBuiltTransaction {
  lookupTables?: UnsignedVaultTransaction["lookupTables"];
  id: string;
  environment: SdpEnvironment;
  provider: string;
  custody_wallet_id?: string | null;
  fee_mode?: "wallet" | "partner" | "sponsored";
  operation_only?: boolean;
  strategy_id?: string | null;
  position_id: string | null;
  withdrawal_request_id: string | null;
  action: "request" | "cancel";
  mechanism: EarnVaultWithdrawalMechanism;
  owner_address: string;
  vault_address: string;
  token_mint: string;
  share_mint: string;
  request_address: string;
  shares: string | null;
  quoted_assets: string | null;
  share_decimals: number | null;
  asset_decimals: number | null;
  intermediate_mint: string | null;
  intermediate_amount: string | null;
  discount_bps: number | null;
  maturity_timestamp: string | null;
  deadline_timestamp: string | null;
  fee_payer: string | null;
  unsigned_transaction: string;
  last_valid_block_height: string;
}

export function assertQueuePlan(
  plan: EarnVaultQueuedWithdrawalRequestPlan,
  position: QueuedWithdrawalPosition,
  terms: QueuedWithdrawalTermsInput
): void {
  if (
    plan.assetIdentity.depositTokenMint !== position.tokenMint ||
    plan.assetIdentity.shareMint !== position.shareMint ||
    plan.expectedRequest.assetMint !== position.tokenMint
  ) {
    throw internalError("Queued withdrawal builder returned asset identity outside the position");
  }
  // The caller's approved intent is `terms`, not the provider's own quote:
  // an adapter that drifted the built quantity in both the quote and the plan
  // would otherwise pass a provider-to-provider comparison. Shares are
  // decimal strings, so the built quantity is compared to the caller's
  // requested quantity numerically.
  if (
    compareDecimalAmounts(plan.expectedRequest.shares, terms.shares) !== 0 ||
    plan.expectedRequest.discountBps !== terms.discountBps ||
    BigInt(plan.expectedRequest.deadlineTimestamp) -
      BigInt(plan.expectedRequest.maturityTimestamp) !==
      BigInt(terms.deadlineSeconds)
  ) {
    throw internalError("Queued withdrawal builder changed the caller's stable queue intent");
  }
}

interface NormalizedAsyncWithdrawalQuote {
  shares: string;
  shareDecimals: number;
  assets: string;
  assetDecimals: number;
  blockingIssues: EarnVaultQueuedWithdrawalQuote["blockingIssues"];
  intermediateMint: string | null;
  intermediateAmount: string | null;
}

interface NormalizedAsyncWithdrawalPlan extends EarnVaultTransactionPlan {
  requestAddress: string;
  expectedRequest: {
    shares: string;
    assets: string;
    intermediateMint: string | null;
    intermediateAmount: string | null;
    discountBps: number | null;
    maturityTimestamp: string | null;
    deadlineTimestamp: string | null;
  };
}

function asyncMechanism(terms: AsyncWithdrawalTermsInput): EarnVaultWithdrawalMechanism {
  return terms.mechanism === "operator_redemption" ? "operator_redemption" : "solver_queue";
}

function parSource(
  terms: ParRedemptionTermsInput
): { shares: string } | { intermediateAmount: string } {
  return terms.intermediateAmount === undefined
    ? { shares: terms.shares }
    : { intermediateAmount: terms.intermediateAmount };
}

/**
 * The terms a recorded par request was built from. Shares are validated
 * positive for the shares source, so a recorded zero means it redeemed held
 * intermediate instead.
 */
export function parTermsFromRecordedRequest(recorded: {
  shares: string;
  intermediate_amount: string;
}): ParRedemptionTermsInput {
  return compareDecimalAmounts(recorded.shares, "0") === 0
    ? { mechanism: "operator_redemption", intermediateAmount: recorded.intermediate_amount }
    : { mechanism: "operator_redemption", shares: recorded.shares };
}

function requestFingerprint(input: {
  environment: SdpEnvironment;
  provider: string;
  positionId: string;
  terms: AsyncWithdrawalTermsInput;
  transactionId?: string;
}): string {
  if (input.terms.mechanism === "operator_redemption") {
    return buildEarnVaultParRedemptionFingerprint({
      environment: input.environment,
      provider: input.provider,
      positionId: input.positionId,
      ...parSource(input.terms),
      ...(input.transactionId ? { transactionId: input.transactionId } : {}),
    });
  }
  return buildEarnVaultQueuedWithdrawalFingerprint({
    environment: input.environment,
    provider: input.provider,
    positionId: input.positionId,
    shares: input.terms.shares,
    discountBps: input.terms.discountBps,
    deadlineSeconds: input.terms.deadlineSeconds,
    ...(input.transactionId ? { transactionId: input.transactionId } : {}),
  });
}

function throwBlockingQuote(quote: {
  blockingIssues: readonly { code: string; message: string }[];
}): void {
  const issue = quote.blockingIssues[0];
  if (issue)
    throw badRequest(`Asynchronous withdrawal is not currently available: ${issue.message}`);
}

async function quoteAndBuildRequest(
  env: Env,
  input: {
    position: QueuedWithdrawalPosition;
    terms: AsyncWithdrawalTermsInput;
    rentPayer?: string;
  }
): Promise<{
  quote: NormalizedAsyncWithdrawalQuote;
  plan: NormalizedAsyncWithdrawalPlan;
  mechanism: EarnVaultWithdrawalMechanism;
}> {
  const deadline = createVaultDeadline();
  const runtime = earnRuntime(env);
  let quote: NormalizedAsyncWithdrawalQuote;
  let built: NormalizedAsyncWithdrawalPlan;
  const mechanism = asyncMechanism(input.terms);
  try {
    if (input.terms.mechanism === "operator_redemption") {
      const client = resolveVaultParRedemptionClient(env, input.position.provider, deadline);
      if (!client) throw notImplemented(input.position.provider, "par redemptions");
      const source = parSource(input.terms);
      const parQuote: EarnVaultParRedemptionQuote = await client.quoteParRedemption(runtime, {
        providerReference: input.position.vaultAddress,
        ...source,
      });
      throwBlockingQuote(parQuote);
      const parPlan: EarnVaultParRedemptionRequestPlan = await client.buildParRedemptionRequest(
        runtime,
        {
          providerReference: input.position.vaultAddress,
          owner: input.position.ownerAddress,
          ...source,
          // Same sponsorship hand-off as the queued-withdrawal branch below:
          // the provider charges what it can to the sponsor and pre-funds the
          // owner for the rents its program hardcodes.
          ...(input.rentPayer === undefined ? {} : { rentPayer: input.rentPayer }),
        }
      );
      // The caller's intent is the source amount, compared numerically: the
      // shares to burn, or the held intermediate to redeem with no shares.
      const intentHeld =
        "shares" in source
          ? compareDecimalAmounts(parPlan.expectedRequest.shares, source.shares) === 0
          : compareDecimalAmounts(parPlan.expectedRequest.shares, "0") === 0 &&
            compareDecimalAmounts(
              parPlan.expectedRequest.intermediateAmount,
              source.intermediateAmount
            ) === 0;
      if (
        parPlan.assetIdentity.depositTokenMint !== input.position.tokenMint ||
        parPlan.assetIdentity.shareMint !== input.position.shareMint ||
        parPlan.expectedRequest.assetMint !== input.position.tokenMint ||
        !intentHeld
      ) {
        throw internalError(
          "Par-redemption builder changed the position asset identity or the requested amount"
        );
      }
      quote = {
        shares: parQuote.shares,
        shareDecimals: parQuote.shareDecimals,
        assets: parQuote.assets,
        assetDecimals: parQuote.assetDecimals,
        blockingIssues: parQuote.blockingIssues,
        intermediateMint: parQuote.intermediateMint,
        intermediateAmount: parQuote.intermediateAmount,
      };
      built = {
        ...parPlan,
        expectedRequest: {
          shares: parPlan.expectedRequest.shares,
          assets: parPlan.expectedRequest.assets,
          intermediateMint: parPlan.expectedRequest.intermediateMint,
          intermediateAmount: parPlan.expectedRequest.intermediateAmount,
          discountBps: null,
          maturityTimestamp: null,
          deadlineTimestamp: null,
        },
      };
    } else {
      const client = resolveVaultQueuedWithdrawClient(env, input.position.provider, deadline);
      if (!client) throw notImplemented(input.position.provider, "queued vault withdrawals");
      const queueQuote = await client.quoteQueuedWithdrawal(runtime, {
        providerReference: input.position.vaultAddress,
        shares: input.terms.shares,
        discountBps: input.terms.discountBps,
        deadlineSeconds: input.terms.deadlineSeconds,
      });
      throwBlockingQuote(queueQuote);
      const queuePlan = await client.buildQueuedWithdrawalRequest(runtime, {
        providerReference: input.position.vaultAddress,
        owner: input.position.ownerAddress,
        shares: input.terms.shares,
        discountBps: input.terms.discountBps,
        deadlineSeconds: input.terms.deadlineSeconds,
        ...(input.rentPayer === undefined ? {} : { rentPayer: input.rentPayer }),
      });
      assertQueuePlan(queuePlan, input.position, input.terms);
      quote = {
        shares: queueQuote.shares,
        shareDecimals: queueQuote.shareDecimals,
        assets: queueQuote.assets,
        assetDecimals: queueQuote.assetDecimals,
        blockingIssues: queueQuote.blockingIssues,
        intermediateMint: null,
        intermediateAmount: null,
      };
      built = {
        ...queuePlan,
        expectedRequest: {
          shares: queuePlan.expectedRequest.shares,
          assets: queuePlan.expectedRequest.assets,
          intermediateMint: null,
          intermediateAmount: null,
          discountBps: queuePlan.expectedRequest.discountBps,
          maturityTimestamp: queuePlan.expectedRequest.maturityTimestamp,
          deadlineTimestamp: queuePlan.expectedRequest.deadlineTimestamp,
        },
      };
    }
  } catch (error) {
    rethrowVaultProviderFailure(error);
  }
  const { cluster } = currentClusterScope();
  if (built.cluster !== cluster) {
    throw internalError(
      `Asynchronous withdrawal builder returned a ${built.cluster} plan for the configured ${cluster} cluster`
    );
  }
  return { quote, plan: built, mechanism };
}

async function broadcastQueuedAction(
  env: Env,
  result: QueuedWithdrawalMutationResult
): Promise<QueuedWithdrawalMutationResult> {
  if (result.replayed || result.action.status === "finalized") return result;
  if (
    await mustObserveCustodySignature(env, result.request.organization_id, result.action.signature)
  )
    return result;
  try {
    await broadcastVaultTransaction({
      deadline: createVaultDeadline(),
      bytes: Uint8Array.from(Buffer.from(result.action.signed_transaction, "base64")),
    });
  } catch (error) {
    getLogger().error(
      { requestId: result.request.id, actionId: result.action.id, error },
      "queued withdrawal broadcast outcome unknown; left reconcilable"
    );
    return result;
  }
  const advanced = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).advanceAction({
    actionId: result.action.id,
    organizationId: result.request.organization_id,
    toStatus: "submitted",
  });
  return { ...result, action: advanced ?? result.action };
}

/**
 * The fee payer a queued action's transaction names: a sponsor or partner from the fee mode,
 * else a caller-provided payer other than the owner, who pays by default.
 */
function queuedActionFeePayer(
  input: { fee?: VaultFeeMode; feePayer?: string },
  ownerAddress: string
): string | undefined {
  if (input.fee !== undefined) return vaultRentPayer(input.fee);
  return input.feePayer === ownerAddress ? undefined : input.feePayer;
}

/**
 * Simulate and compile one asynchronous withdrawal action with its idempotency
 * memo. The full binding goes first. A plan it pushes past the packet limit (a
 * sponsored first Veda queue request: 1248 bytes) is refused before any RPC
 * read and retried with the compact binding over the same provider plan, so
 * neither the request nor its provider reads change. One that still cannot fit
 * is the caller's typed 400 before anything is signed.
 */
async function compileWalletPlan(input: {
  actor: QueuedWithdrawalActor;
  position: QueuedWithdrawalPosition;
  /** The provider plan, without a memo: this binds it. */
  plan: EarnVaultTransactionPlan;
  memo: { kind: "strategy-withdrawal-request" | "strategy-withdrawal-cancel"; id: string };
  feePayer?: string;
  fee?: VaultFeeMode;
  allowedTransactionVersion?: SdpTransactionVersion;
}) {
  const deadline = createVaultDeadline();
  const fee: VaultFeeMode =
    input.fee ??
    (input.feePayer
      ? { kind: "caller-provided", feePayer: address(input.feePayer) }
      : { kind: "wallet-pays" });
  const payer = vaultRentPayer(fee);
  const owner = address(input.position.ownerAddress);
  const expectedAssetIdentity = {
    depositTokenMint: input.position.tokenMint,
    shareMint: input.position.shareMint,
  };
  const compile = async (compact: boolean) => {
    const plan = appendVaultRequestMemo(input.plan, input.memo.kind, input.memo.id, { compact });
    const simulation = await simulateVaultPlan({
      deadline,
      expectedAssetIdentity,
      plan,
      owner,
      fee,
      allowedVersion: input.allowedTransactionVersion,
    });
    if (!simulation.ok)
      throw badRequest(
        `Asynchronous withdrawal simulation failed: ${simulation.error}`,
        rawSimulationDetails(simulation.raw)
      );
    return compileUnsignedVaultTransaction({
      deadline,
      expectedAssetIdentity,
      plan,
      owner,
      feePayer: payer ? address(payer) : undefined,
      prepared: simulation.prepared,
    });
  };
  try {
    return await compile(false);
  } catch (error) {
    if (!(error instanceof VaultTransactionTooLargeError)) throw error;
  }
  try {
    return await compile(true);
  } catch (error) {
    if (error instanceof VaultTransactionTooLargeError) throw withdrawalTooLargeRefusal(fee);
    throw error;
  }
}

export async function buildWalletQueuedWithdrawalRequest(
  env: Env,
  input: {
    actor: QueuedWithdrawalActor;
    position: QueuedWithdrawalPosition;
    terms: AsyncWithdrawalTermsInput;
    feePayer?: string;
    custodyWalletId?: string;
    fee?: VaultFeeMode;
    allowedTransactionVersion?: SdpTransactionVersion;
    /** A verified discovery selector is claimed only after signed submission. */
    discoveredStrategyId?: string;
  }
): Promise<WalletQueuedWithdrawalBuiltTransaction> {
  const transactionId = generateEarnWalletWithdrawalRequestTransactionId();
  const feePayer = queuedActionFeePayer(input, input.position.ownerAddress);
  const { quote, plan, mechanism } = await quoteAndBuildRequest(env, {
    position: input.position,
    terms: input.terms,
    rentPayer: feePayer,
  });
  const unsigned = await compileWalletPlan({
    actor: input.actor,
    position: input.position,
    plan,
    memo: { kind: "strategy-withdrawal-request", id: transactionId },
    fee: input.fee,
    feePayer,
    allowedTransactionVersion: input.allowedTransactionVersion,
  });
  const built: WalletQueuedWithdrawalBuiltTransaction = {
    id: transactionId,
    environment: currentClusterScope().environment,
    provider: input.position.provider,
    custody_wallet_id: input.custodyWalletId ?? null,
    fee_mode: input.fee?.kind === "sponsored" ? "sponsored" : feePayer ? "partner" : "wallet",
    position_id: input.discoveredStrategyId === undefined ? input.position.id : null,
    strategy_id: input.discoveredStrategyId ?? null,
    withdrawal_request_id: null,
    action: "request",
    mechanism,
    owner_address: input.position.ownerAddress,
    vault_address: input.position.vaultAddress,
    token_mint: input.position.tokenMint,
    share_mint: input.position.shareMint,
    request_address: plan.requestAddress,
    shares: plan.expectedRequest.shares,
    quoted_assets: plan.expectedRequest.assets,
    share_decimals: quote.shareDecimals,
    asset_decimals: quote.assetDecimals,
    intermediate_mint: plan.expectedRequest.intermediateMint,
    intermediate_amount: plan.expectedRequest.intermediateAmount,
    discount_bps: plan.expectedRequest.discountBps,
    maturity_timestamp: plan.expectedRequest.maturityTimestamp,
    deadline_timestamp: plan.expectedRequest.deadlineTimestamp,
    fee_payer: feePayer ?? null,
    unsigned_transaction: Buffer.from(unsigned.bytes).toString("base64"),
    last_valid_block_height: unsigned.lastValidBlockHeight,
  };
  const currentBlockHeight = await readConfirmedBlockHeight();
  const row = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).createWalletTransaction({
    id: built.id,
    organizationId: input.actor.organizationId,
    projectId: input.actor.projectId,
    environment: built.environment,
    provider: built.provider,
    custodyWalletId: built.custody_wallet_id,
    feeMode: built.fee_mode,
    operationOnly: true,
    strategyId: built.strategy_id,
    positionId: built.position_id,
    action: "request",
    mechanism: built.mechanism,
    ownerAddress: built.owner_address,
    vaultAddress: built.vault_address,
    tokenMint: built.token_mint,
    shareMint: built.share_mint,
    requestAddress: built.request_address,
    shares: built.shares,
    quotedAssets: built.quoted_assets,
    shareDecimals: built.share_decimals,
    assetDecimals: built.asset_decimals,
    intermediateMint: built.intermediate_mint,
    intermediateAmount: built.intermediate_amount,
    discountBps: built.discount_bps,
    maturityTimestamp: built.maturity_timestamp,
    deadlineTimestamp: built.deadline_timestamp,
    feePayer: built.fee_payer,
    unsignedTransaction: built.unsigned_transaction,
    lastValidBlockHeight: built.last_valid_block_height,
    currentBlockHeight: currentBlockHeight.toString(),
    reservationExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    createdBy: input.actor.userId ?? null,
    initiatedByKeyId: input.actor.apiKeyId ?? null,
  });
  return { ...row, lookupTables: unsigned.lookupTables };
}

/** Return proven expired queue escrow; this never cancels a live withdrawal. */
export async function buildWalletQueuedWithdrawalRecovery(
  env: Env,
  input: {
    actor: QueuedWithdrawalActor;
    position: QueuedWithdrawalPosition;
    request: EarnVaultWithdrawalRequestRow;
    /** Same-call evidence from choice planning, never read from a stored action. */
    proof?: EarnVaultQueuedWithdrawalRequestLookup;
    feePayer?: string;
    custodyWalletId?: string;
    fee?: VaultFeeMode;
    allowedTransactionVersion?: SdpTransactionVersion;
  }
): Promise<WalletQueuedWithdrawalBuiltTransaction> {
  const { environment, cluster } = currentClusterScope();
  const repository = createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
  const request = await repository.getById({
    organizationId: input.actor.organizationId,
    environment,
    withdrawalRequestId: input.request.id,
  });
  if (request === null) throw notFound("Expired withdrawal escrow");
  assertStrategyRecoverySource(request, input.actor, input.position);
  if ((input.custodyWalletId ?? null) !== request.custody_wallet_id)
    throw conflict("Expired escrow signing wallet changed");
  const client = resolveVaultQueuedWithdrawClient(env, request.provider, createVaultDeadline());
  if (client === null) throw notImplemented(request.provider, "expired withdrawal escrow recovery");
  const runtime = earnRuntime(env);
  const lookup =
    input.proof ??
    (await client.readQueuedWithdrawalRequest(runtime, {
      providerReference: request.vault_address,
      requestAddress: request.request_address,
    }));
  assertExpiredStrategyEscrow(request, lookup);
  const transactionId = generateEarnWalletWithdrawalRequestTransactionId();
  const plan = await client.buildQueuedWithdrawalCancel(runtime, {
    providerReference: request.vault_address,
    owner: request.owner_address,
    requestAddress: request.request_address,
  });
  if (
    plan.cluster !== cluster ||
    plan.assetIdentity.depositTokenMint !== request.token_mint ||
    plan.assetIdentity.shareMint !== request.share_mint ||
    plan.accepted?.shares === undefined ||
    compareDecimalAmounts(plan.accepted.shares, request.shares) !== 0
  )
    throw conflict("Escrow recovery builder changed the reviewed asset identity or shares");
  const feePayer = queuedActionFeePayer(input, input.position.ownerAddress);
  const unsigned = await compileWalletPlan({
    actor: input.actor,
    position: input.position,
    plan,
    memo: { kind: "strategy-withdrawal-cancel", id: transactionId },
    fee: input.fee,
    feePayer,
    allowedTransactionVersion: input.allowedTransactionVersion,
  });
  // Persist a live observation, not cancellation intent. The signed action's
  // existing compare-and-set still decides whether submission can proceed.
  const observed = await repository.advanceRequest({
    organizationId: request.organization_id,
    withdrawalRequestId: request.id,
    toStatus: "expired_cancelable",
    nonce: request.nonce,
    creationTimestamp: request.creation_timestamp,
  });
  if (observed?.status !== "expired_cancelable")
    throw conflict("Withdrawal escrow changed while preparing recovery");
  const row = await repository.createWalletTransaction({
    id: transactionId,
    organizationId: input.actor.organizationId,
    projectId: input.actor.projectId,
    environment,
    provider: request.provider,
    custodyWalletId: request.custody_wallet_id,
    feeMode: input.fee?.kind === "sponsored" ? "sponsored" : feePayer ? "partner" : "wallet",
    operationOnly: true,
    positionId: request.position_id,
    withdrawalRequestId: request.id,
    action: "cancel",
    mechanism: "solver_queue",
    ownerAddress: request.owner_address,
    vaultAddress: request.vault_address,
    tokenMint: request.token_mint,
    shareMint: request.share_mint,
    requestAddress: request.request_address,
    feePayer: feePayer ?? null,
    unsignedTransaction: Buffer.from(unsigned.bytes).toString("base64"),
    lastValidBlockHeight: unsigned.lastValidBlockHeight,
    createdBy: input.actor.userId ?? null,
    initiatedByKeyId: input.actor.apiKeyId ?? null,
  });
  return { ...row, lookupTables: unsigned.lookupTables };
}

/**
 * Snapshot the current request before exposing its cancellation transaction.
 * The provider instruction has no amount or creation identifier. The worker
 * checks the stored snapshot again before an SDP-controlled effect.
 */
export async function buildCurrentRedemptionRelease(
  env: Env,
  input: {
    actor: QueuedWithdrawalActor;
    position: QueuedWithdrawalPosition;
    request: EarnVaultWithdrawalRequestRow;
    /** Live builder output from this same planning call only. */
    plan: EarnVaultTransactionPlan & { redemptionAmount: string };
    feePayer?: string;
    custodyWalletId?: string;
    fee?: VaultFeeMode;
    allowedTransactionVersion?: SdpTransactionVersion;
  }
): Promise<
  EarnWalletWithdrawalRequestTransactionRow &
    Pick<WalletQueuedWithdrawalBuiltTransaction, "lookupTables">
> {
  const { position, request } = input;
  const { environment, cluster } = currentClusterScope();
  if (
    request.organization_id !== input.actor.organizationId ||
    request.project_id !== input.actor.projectId ||
    request.environment !== environment ||
    request.position_id !== position.id ||
    request.provider !== position.provider ||
    request.owner_address !== position.ownerAddress ||
    request.custody_wallet_id !== (input.custodyWalletId ?? null) ||
    request.vault_address !== position.vaultAddress ||
    request.token_mint !== position.tokenMint ||
    request.share_mint !== position.shareMint ||
    request.mechanism !== "operator_redemption" ||
    input.plan.cluster !== cluster ||
    input.plan.assetIdentity.depositTokenMint !== position.tokenMint ||
    input.plan.assetIdentity.shareMint !== position.shareMint
  )
    throw conflict("Redemption release does not match the authorized position and source");
  const client = resolveVaultParRedemptionClient(env, request.provider, createVaultDeadline());
  if (!client) throw conflict("The redemption provider is unavailable");
  const cycle = await currentRedemptionCycle(
    env,
    client,
    request,
    position.ownerAddress,
    input.plan.redemptionAmount
  );
  if (!cycle || cycle.mint !== request.intermediate_mint)
    throw conflict("The pending redemption changed. Review the current request again.");
  const transactionId = generateEarnWalletWithdrawalRequestTransactionId();
  const feePayer = queuedActionFeePayer(input, position.ownerAddress);
  const unsigned = await compileWalletPlan({
    actor: input.actor,
    position,
    plan: input.plan,
    memo: { kind: "strategy-withdrawal-cancel", id: transactionId },
    fee: input.fee,
    feePayer,
    allowedTransactionVersion: input.allowedTransactionVersion,
  });
  const row = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).createWalletTransaction({
    id: transactionId,
    organizationId: input.actor.organizationId,
    projectId: input.actor.projectId,
    environment,
    provider: position.provider,
    custodyWalletId: input.custodyWalletId ?? null,
    feeMode: input.fee?.kind === "sponsored" ? "sponsored" : feePayer ? "partner" : "wallet",
    operationOnly: true,
    positionId: position.id,
    action: "cancel",
    mechanism: "operator_redemption",
    ownerAddress: position.ownerAddress,
    vaultAddress: position.vaultAddress,
    tokenMint: position.tokenMint,
    shareMint: position.shareMint,
    requestAddress: request.request_address,
    shareDecimals: request.share_decimals,
    assetDecimals: request.asset_decimals,
    intermediateMint: cycle.mint,
    releaseAmount: cycle.amount,
    releaseCreationSignature: cycle.signature,
    releaseCreatedAt: cycle.createdAt,
    feePayer: feePayer ?? null,
    unsignedTransaction: Buffer.from(unsigned.bytes).toString("base64"),
    lastValidBlockHeight: unsigned.lastValidBlockHeight,
    createdBy: input.actor.userId ?? null,
    initiatedByKeyId: input.actor.apiKeyId ?? null,
  });
  return { ...row, lookupTables: unsigned.lookupTables };
}

async function requireWalletBuild(
  env: Env,
  input: {
    actor: QueuedWithdrawalActor;
    transactionId: string;
    action: "request" | "cancel";
    custodyWalletId?: string | null;
    allowOperationBuild?: boolean;
  }
): Promise<EarnWalletWithdrawalRequestTransactionRow> {
  const build = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).getWalletTransaction({
    organizationId: input.actor.organizationId,
    transactionId: input.transactionId,
  });
  if (
    !build ||
    build.project_id !== input.actor.projectId ||
    build.environment !== currentClusterScope().environment ||
    build.action !== input.action ||
    (build.custody_wallet_id ?? null) !== (input.custodyWalletId ?? null)
  ) {
    throw notFound("Earn wallet queued withdrawal transaction");
  }
  if (build.operation_only === true && input.allowOperationBuild !== true)
    throw conflict("Submit this transaction through its operation action", {
      reason: "operation_execution_required",
    });
  return build;
}

/** Signed bytes prove the owner; retained catalogue metadata proves the instrument. */
async function resolveSignedDiscoveredQueueClaim(
  env: Env,
  build: EarnWalletWithdrawalRequestTransactionRow,
  input: { actor: QueuedWithdrawalActor; allowDiscoveredPosition?: boolean }
): Promise<ClaimDiscoveredStrategyPositionInput | undefined> {
  if (build.position_id !== null) return undefined;
  if (!input.allowDiscoveredPosition || !build.strategy_id)
    throw notFound("Earn queued withdrawal position");
  const strategy = await createPostgresEarnRepository(getDb(env)).getStrategyById(
    build.strategy_id
  );
  if (
    strategy === null ||
    strategy.environment !== build.environment ||
    strategy.host_cluster !== currentClusterScope().cluster ||
    strategy.provider !== build.provider ||
    strategy.provider_reference !== build.vault_address ||
    strategy.share_mint !== build.share_mint ||
    !strategy.deposit_mints.includes(build.token_mint)
  )
    throw notFound("Earn queued withdrawal strategy");
  return {
    organizationId: input.actor.organizationId,
    projectId: input.actor.projectId,
    environment: build.environment,
    provider: build.provider,
    strategyId: strategy.id,
    strategyReference: strategy.provider_reference,
    tokenMint: build.token_mint,
    shareMint: build.share_mint,
    // The raw catalogue name: `name` is the stored column (the saved title
    // answers only as `display_name`), and this claims a position whose label
    // must survive an archived override as the provider's name.
    label: strategy.name,
    source: build.custody_wallet_id
      ? { walletId: build.custody_wallet_id }
      : { ownerAddress: build.owner_address },
    createdBy: input.actor.userId,
  };
}

const QUEUED_ACTION_MOVEMENTS = {
  request: "earn.queued_withdraw_request",
  cancel: "earn.queued_withdraw_cancel",
} as const;

export async function submitWalletQueuedWithdrawalAction(
  env: Env,
  input: {
    actor: QueuedWithdrawalActor;
    transactionId: string;
    signedTransaction: string;
    clientRequestId: string;
    action: "request" | "cancel";
    custodyWalletId?: string | null;
    allowDiscoveredPosition?: boolean;
    /** Only the durable operation worker may consume operation-only builds. */
    allowOperationBuild?: boolean;
    /** Observation recovery may persist bytes already seen on chain. */
    broadcast?: boolean;
    asyncExecutionId?: string;
  }
): Promise<QueuedWithdrawalMutationResult> {
  const build = await requireWalletBuild(env, input);
  const signed = await verifyEarnTransactionSubmission(
    env,
    {
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      custodyWalletId: build.custody_wallet_id ?? null,
    },
    build,
    input,
    QUEUED_ACTION_MOVEMENTS[build.action]
  );
  const repository = createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
  let result: QueuedWithdrawalMutationResult;
  if (input.action === "request") {
    const discoveredPosition = await resolveSignedDiscoveredQueueClaim(env, build, input);
    const positionId = build.position_id ?? `discovered:${build.strategy_id}`;
    if (
      (!build.position_id && discoveredPosition === undefined) ||
      build.shares === null ||
      build.quoted_assets === null ||
      build.share_decimals === null ||
      build.asset_decimals === null ||
      (build.mechanism === "solver_queue" &&
        (build.discount_bps === null ||
          build.maturity_timestamp === null ||
          build.deadline_timestamp === null)) ||
      (build.mechanism === "operator_redemption" &&
        (build.intermediate_mint === null || build.intermediate_amount === null))
    ) {
      throw internalError(`Asynchronous withdrawal build ${build.id} is missing request terms`);
    }
    const terms: AsyncWithdrawalTermsInput =
      build.mechanism === "operator_redemption"
        ? parTermsFromRecordedRequest({
            shares: build.shares,
            intermediate_amount: build.intermediate_amount as string,
          })
        : {
            mechanism: "solver_queue",
            shares: build.shares,
            discountBps: build.discount_bps as number,
            deadlineSeconds: Number(
              BigInt(build.deadline_timestamp as string) -
                BigInt(build.maturity_timestamp as string)
            ),
          };
    const fingerprint = requestFingerprint({
      environment: build.environment,
      provider: build.provider,
      positionId,
      terms,
      transactionId: build.id,
    });
    const persistenceInput = {
      requestId: generateEarnVaultWithdrawalRequestId(),
      actionId: generateEarnVaultWithdrawalRequestActionId(),
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      environment: build.environment,
      provider: build.provider,
      custodyWalletId: build.custody_wallet_id ?? null,
      positionId,
      discoveredPosition,
      ownerAddress: build.owner_address,
      vaultAddress: build.vault_address,
      tokenMint: build.token_mint,
      shareMint: build.share_mint,
      requestAddress: build.request_address,
      mechanism: build.mechanism,
      shares: build.shares,
      quotedAssets: build.quoted_assets,
      shareDecimals: build.share_decimals,
      assetDecimals: build.asset_decimals,
      intermediateMint: build.intermediate_mint,
      intermediateAmount: build.intermediate_amount,
      discountBps: build.discount_bps,
      maturityTimestamp: build.maturity_timestamp,
      deadlineTimestamp: build.deadline_timestamp,
      signature: signed.signature,
      signedTransaction: signed.signedTransactionBase64,
      lastValidBlockHeight: signed.lastValidBlockHeight,
      clientRequestId: input.clientRequestId,
      idempotencyFingerprint: fingerprint,
      pdaLeaseToken: build.id,
      walletTransactionId: build.id,
      createdBy: input.actor.userId ?? null,
      initiatedByKeyId: input.actor.apiKeyId ?? null,
    } satisfies CreateSignedQueuedWithdrawalRequestInput;
    // A consumed build replays from the ledger even during an RPC outage.
    const recorded =
      build.consumed_action_id !== null
        ? { ...(await repository.createSignedRequest(persistenceInput)), alreadyFinalized: false }
        : await recordSignedWalletQueuedRequest(
            env,
            repository,
            persistenceInput,
            queuedCreationEvidence(signed)
          );
    result = recorded;
    if (recorded.alreadyFinalized) return result;
  } else {
    if (!build.withdrawal_request_id) {
      throw internalError(`Queued cancellation build ${build.id} names no request`);
    }
    const request = await repository.getById({
      organizationId: input.actor.organizationId,
      environment: build.environment,
      withdrawalRequestId: build.withdrawal_request_id,
    });
    if (request === null || build.position_id === null) throw notFound("Expired withdrawal escrow");
    assertStrategyRecoverySource(request, input.actor, {
      id: build.position_id,
      provider: build.provider,
      ownerAddress: build.owner_address,
      custodyWalletId: build.custody_wallet_id,
      vaultAddress: build.vault_address,
      tokenMint: build.token_mint,
      shareMint: build.share_mint,
    });
    const recoverFinalizedWalletBuild =
      request.status === "cancelled" && request.closing_signature === signed.signature;
    const fingerprint = buildEarnVaultQueuedWithdrawalCancelFingerprint({
      environment: build.environment,
      withdrawalRequestId: build.withdrawal_request_id,
      requestAddress: build.request_address,
      transactionId: build.id,
    });
    result = await repository.createSignedCancel({
      actionId: generateEarnVaultWithdrawalRequestActionId(),
      organizationId: input.actor.organizationId,
      projectId: input.actor.projectId,
      environment: build.environment,
      withdrawalRequestId: build.withdrawal_request_id,
      signature: signed.signature,
      signedTransaction: signed.signedTransactionBase64,
      lastValidBlockHeight: signed.lastValidBlockHeight,
      clientRequestId: input.clientRequestId,
      idempotencyFingerprint: fingerprint,
      walletTransactionId: build.id,
      recoverFinalizedWalletBuild,
      chainFinalized: signed.finalizedExecution !== null,
      createdBy: input.actor.userId ?? null,
      initiatedByKeyId: input.actor.apiKeyId ?? null,
    });
  }
  return input.broadcast === false ? result : broadcastQueuedAction(env, result);
}

type QueuedCreationEvidence = Pick<
  FetchedTransaction,
  "signature" | "executionResultKnown" | "err" | "blockTime"
>;

function queuedCreationEvidence({
  signature,
  finalizedExecution: context,
}: {
  signature: string;
  finalizedExecution: CustodyFinalizedContext | null;
}): QueuedCreationEvidence | undefined {
  if (context === null) return undefined;
  return {
    signature,
    executionResultKnown: true,
    err: null,
    blockTime: context.blockTime === null ? null : BigInt(context.blockTime),
  };
}

async function readQueuedCreation(
  input: CreateSignedQueuedWithdrawalRequestInput,
  unverified: () => AppError
): Promise<QueuedCreationEvidence | null> {
  let transaction: FetchedTransaction | null;
  try {
    // SAFETY: submit verified the signature against the retained unsigned build.
    transaction = await getTransaction(
      createClusterRpc({ corroborateFinalizedReceipts: true }),
      input.signature as Signature,
      "finalized"
    );
  } catch (error) {
    if (error instanceof TransactionSignatureMismatchError) throw unverified();
    rethrowVaultProviderFailure(error);
  }
  if (transaction && !transaction.executionResultKnown) throw unverified();
  return transaction;
}

/**
 * Late submissions may describe money already escrowed by the owner's wallet.
 * A released transient lease can be reclaimed only with successful finalized execution
 * of the exact message. Async custody passes its retained verification evidence.
 */
export async function recordSignedWalletQueuedRequest(
  env: Env,
  repository: Pick<EarnVaultWithdrawalRequestsRepository, "createSignedRequest">,
  input: CreateSignedQueuedWithdrawalRequestInput,
  finalizedCreation?: QueuedCreationEvidence
): Promise<QueuedWithdrawalMutationResult & { alreadyFinalized: boolean }> {
  if (
    finalizedCreation !== undefined &&
    (finalizedCreation.signature !== input.signature ||
      !finalizedCreation.executionResultKnown ||
      finalizedCreation.err !== null)
  ) {
    throw internalError("Finalized custody evidence does not prove this withdrawal request");
  }
  let transaction = finalizedCreation ?? null;
  if (input.mechanism === "operator_redemption") {
    transaction ??= await readQueuedCreation(input, () =>
      internalError(
        "Finalized redemption execution is unavailable. Retry the original signed intent."
      )
    );
    try {
      if (transaction !== null) {
        if (transaction.err !== null) {
          throw new AppError(
            "TRANSACTION_FAILED",
            "This signed redemption failed on chain. Build a new transaction."
          );
        }
        await assertParCreationNotClosed(env, input, transaction);
      } else if ((await readConfirmedBlockHeight()) > BigInt(input.lastValidBlockHeight)) {
        throw new AppError(
          "SERVICE_UNAVAILABLE",
          "Creation history is unavailable for this expired redemption. Retry the original signed intent; do not build a replacement."
        );
      }
    } catch (error) {
      rethrowVaultProviderFailure(error);
    }
  }
  try {
    return {
      ...(await repository.createSignedRequest(
        finalizedCreation === undefined ? input : { ...input, chainFinalized: true }
      )),
      alreadyFinalized: transaction !== null,
    };
  } catch (error) {
    if (!(error instanceof QueuedWithdrawalLeaseConflictError)) throw error;
    if (input.mechanism === "solver_queue" && transaction === null) {
      transaction = await readQueuedCreation(input, () => error);
    }
    if (transaction === null) throw error;
    if (transaction.err !== null) {
      throw new AppError(
        "TRANSACTION_FAILED",
        "This signed withdrawal request failed on chain. Build a new transaction."
      );
    }
    const recorded = await repository.createSignedRequest({
      ...input,
      chainFinalized: finalizedCreation !== undefined,
      recoverFinalizedWalletBuild: true,
    });
    return { ...recorded, alreadyFinalized: true };
  }
}

async function assertParCreationNotClosed(
  env: Env,
  input: CreateSignedQueuedWithdrawalRequestInput,
  transaction: Pick<QueuedCreationEvidence, "blockTime">
): Promise<void> {
  const rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  const client = resolveVaultParRedemptionClient(env, input.provider, createVaultDeadline());
  if (!client) throw notImplemented(input.provider, "par redemptions");
  if (transaction.blockTime === null || transaction.blockTime === undefined) {
    throw internalError(
      "Finalized redemption creation time is unavailable; retry the original signed intent"
    );
  }
  const historyLimit = 16;
  const history = await rpc
    .getSignaturesForAddress(address(input.requestAddress), {
      commitment: "finalized",
      limit: historyLimit,
      // SAFETY: this is the verified signature of the retained owner-signed build.
      until: input.signature as Signature,
    })
    .send();
  const closing = await findClosingParEventInHistoryPage(
    env,
    rpc,
    {
      id: input.requestId,
      environment: input.environment,
      vault_address: input.vaultAddress,
      request_address: input.requestAddress,
      creation_signature: input.signature,
      share_decimals: input.shareDecimals,
      asset_decimals: input.assetDecimals,
    },
    client,
    history
  );
  if (closing === null && history.length === historyLimit) {
    throw new AppError(
      "SERVICE_UNAVAILABLE",
      "Redemption history exceeds online recovery limits. Contact SDP support to reconcile the original signed intent."
    );
  }
  // A reusable PDA cannot identify its cycle. Never let a historical request
  // claim the current cycle after its own funds have already exited.
  if (closing !== null && BigInt(closing.event.occurredAt) >= transaction.blockTime) {
    throw conflict(
      "This redemption already closed on chain. Contact SDP support to reconcile its history."
    );
  }
}
