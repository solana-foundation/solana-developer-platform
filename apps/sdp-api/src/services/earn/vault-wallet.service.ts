import { randomInt } from "node:crypto";
import {
  supportsDepositEligibility,
  supportsProviderRedemptionModes,
  supportsVaultDepositQuote,
} from "@sdp/earn/capabilities";
import { notImplemented } from "@sdp/earn/errors";
import type { EarnSwapLeg, EarnVaultDepositQuote, EarnVaultTransactionPlan } from "@sdp/earn/types";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { SdpTransactionVersion } from "@sdp/solana/transaction-message";
import {
  DEPOSIT_CAP_EXCEEDED,
  EARN_PAYOUT_SWAP_UNAVAILABLE,
  EARN_PREPARATION_REFUSAL,
  type EarnPayoutSwapCause,
} from "@sdp/types/earn";
import { EARN_DEPOSIT_SWAP_REFUSAL } from "@sdp/types/earn-deposit-eligibility";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@sdp/types/jupiter-swap-programs";
import {
  type EarnProviderId,
  earnDepositSlippagePolicy,
  earnProviderDepositSettlement,
} from "@sdp/types/provider-access";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import {
  address,
  bytesEqual,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  isSolanaError,
  SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES,
  type Transaction,
  verifySignature,
} from "@solana/kit";
import { getDb } from "@/db/client";
import {
  createPostgresEarnWalletTransactionsRepository,
  type EarnWalletTransactionRow,
  generateEarnWalletTransactionId,
} from "@/db/repositories/earn-wallet-transactions.repository";
import { AppError, badRequest, internalError } from "@/lib/errors";
import { invalidField } from "@/lib/field-errors";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import { assertVaultDepositEligible, depositIneligible } from "./deposit-eligibility";
import { resolveVaultDirectClient, resolveVaultWithdrawClient } from "./execution-registry";
import {
  addSwapLegToVaultPlan,
  bufferedComputeUnitLimit,
  COMPACT_SWAP_ROUTE,
  fetchJupiterSwapLeg,
  JupiterIntermediateAtaRequiredError,
  MAX_COMPUTE_UNIT_LIMIT,
  requireEarnSwapMintMetadata,
  withComputeUnitLimit,
} from "./jupiter-swap.service";
import {
  failedBalanceCheck,
  type PayoutSwapBalanceCheck,
  payoutSwapBalanceCheck,
} from "./payout-balance-check";
import { earnRuntime } from "./runtime";
import { requireAcceptedPlan, requireAcceptedWithdrawalPlan } from "./strategy-plan";
import { strategyOutputFloor } from "./strategy-terms";
import { createVaultDeadline } from "./vault-deadline";
import {
  appendVaultRequestMemo,
  bindDirectDeposit,
  compileUnsignedVaultTransaction,
  type PreparedVaultPlanExecution,
  simulateVaultPlan,
  type UnsignedVaultTransaction,
  type VaultLookupTableReads,
  type VaultSimulationFailure,
  type VaultSimulationReads,
  VaultTransactionTooLargeError,
} from "./vault-execution.service";
import { assertVaultExposureWithinCap, type ExposureFigures } from "./vault-exposure";
import { isSlippageSimulationFailure } from "./vault-intent-execution.service";
import {
  rethrowVaultProviderFailure,
  vaultProviderErrorCode,
  withdrawalTooLargeRefusal,
} from "./vault-refusals";
import {
  ranTokenAccountShort,
  rawSimulationDetails,
  tokenShortfallProgram,
} from "./vault-simulation-error";
import { type VaultFeeMode, vaultRentPayer } from "./vault-sponsorship";

async function quotePreparedStrategyDeposit(
  client: NonNullable<ReturnType<typeof resolveVaultDirectClient>>,
  runtime: ReturnType<typeof earnRuntime>,
  input: WalletDepositBuildInput,
  amount: string
): Promise<{ quote?: EarnVaultDepositQuote; minSharesOut?: string }> {
  if (input.slippageBps === undefined) return { minSharesOut: input.minSharesOut };
  const { environment, cluster } = currentClusterScope();
  const policy = earnDepositSlippagePolicy(input.provider, environment, cluster);
  if (!supportsVaultDepositQuote(client)) {
    if (policy !== null) throw notImplemented(input.provider, "protected strategy deposit quotes");
    return { minSharesOut: input.minSharesOut };
  }
  let quote: EarnVaultDepositQuote;
  try {
    quote = await client.quoteVaultDeposit(runtime, {
      providerReference: input.providerReference,
      amount,
    });
  } catch (cause) {
    rethrowVaultProviderFailure(cause);
  }
  const issue = quote.blockingIssues[0];
  if (issue)
    throw badRequest(issue.message, {
      reason:
        issue.code === DEPOSIT_CAP_EXCEEDED
          ? EARN_PREPARATION_REFUSAL.depositLimit
          : EARN_PREPARATION_REFUSAL.provider,
    });
  return {
    quote,
    minSharesOut:
      policy === null
        ? input.minSharesOut
        : strategyOutputFloor(quote.sharesOut, quote.shareDecimals, input.slippageBps),
  };
}

/**
 * Shared wallet transaction preparation for direct owner signatures and the
 * configured custody signer chosen by an operation's immutable source.
 *
 * Each direction starts with a BUILD that produces one complete unsigned
 * transaction: provider build, simulation with the resolved fee payer, memo
 * binding, and compile. Every build is persisted so the operation worker can
 * verify every signature over those exact bytes, record the movement durably,
 * and only then broadcast. This module never signs or sends.
 */

export interface WalletBuildContext {
  organizationId: string;
  projectId: string;
  userId?: string | null;
  apiKeyId?: string | null;
  /** Present only for preparation through the shared custody execution path. */
  custodyWalletId?: string;
  /** Trusted fee mode resolved through the shared sponsorship boundary. */
  fee?: VaultFeeMode;
  /**
   * The highest transaction version every signer takes: the custody wallet's
   * provider, or what the caller said its wallets sign. Defaults to 0.
   */
  allowedTransactionVersion?: SdpTransactionVersion;
}

/** Custody and owner-signed strategy plans share one fee and rent decision. */
function preparedStrategyFee(
  context: WalletBuildContext,
  feePayer: string | undefined
): VaultFeeMode {
  if (context.fee !== undefined) {
    if (context.custodyWalletId === undefined && context.fee.kind !== "sponsored") {
      throw internalError("Custody fee mode requires a custody wallet");
    }
    if (feePayer !== undefined) {
      throw badRequest("A strategy operation cannot override its resolved fee payer");
    }
    return context.fee;
  }
  return feePayer === undefined
    ? { kind: "wallet-pays" }
    : { kind: "caller-provided", feePayer: address(feePayer) };
}

function storedFeeMode(fee: VaultFeeMode): "wallet" | "partner" | "sponsored" {
  switch (fee.kind) {
    case "provider-executed":
    case "wallet-pays":
      return "wallet";
    case "caller-provided":
      return "partner";
    case "sponsored":
      return "sponsored";
  }
}

/**
 * Fields the builder and wire adapter share. Database-only metadata stays on
 * the repository row instead of becoming part of the service contract.
 */
export type WalletBuiltTransaction = Pick<
  EarnWalletTransactionRow,
  | "id"
  | "environment"
  | "provider"
  | "strategy_id"
  | "custody_wallet_id"
  | "fee_mode"
  | "direction"
  | "owner_address"
  | "vault_address"
  | "token_mint"
  | "share_mint"
  | "label"
  | "position_id"
  | "denomination"
  | "amount_requested"
  | "min_shares_out"
  | "creates_share_account"
  | "fee_payer"
  | "share_ata_rent_funder"
  | "payout_swap_mint"
  | "payout_swap_input"
  | "unsigned_transaction"
  | "last_valid_block_height"
> & { lookupTables?: UnsignedVaultTransaction["lookupTables"] };

/** A wallet deposit build. The open cluster scope decides its environment and cluster. */
export type WalletDepositBuildInput = WalletBuildContext & {
  provider: EarnProviderId;
  /** Catalogue strategy selected for the deposit. */
  strategyId: string;
  /** Vault address — the strategy's providerReference. */
  providerReference: string;
  /** Catalogue TVL used with the vault's exposure cap. */
  exposureFigures: ExposureFigures;
  /** The wallet that will sign and own the shares. */
  ownerAddress: string;
  /**
   * Optional partner fee payer: a caller-controlled wallet that pays the
   * network fee and — because the provider build charges account rent to the
   * same identity — the share-ATA rent a first deposit creates. The compiled
   * transaction requires its signature alongside the owner's; the partner
   * co-signs before submit. Absent, the owner pays everything. Already
   * normalized by the route: never equal to `ownerAddress`.
   */
  feePayer?: string;
  /** Trusted catalogue metadata persisted so delisted positions still render. */
  tokenMint: string;
  shareMint: string;
  label: string;
  /**
   * Decimal string. The vault token's units ordinarily; the SOURCE token's
   * units when `swap` is present (the swap consumes it whole, and the vault
   * deposit is sized to the swap's guaranteed output).
   */
  amount: string;
  /** Slippage floor, decimal string. */
  minSharesOut?: string;
  /** Core strategy preparations derive the floor from one live quote after swap sizing. */
  slippageBps?: number;
  /** Swap another stablecoin into the deposit token in the same transaction. */
  swap?: {
    /** Validated by the route: a supported swap-source mint on this cluster. */
    sourceTokenMint: string;
    slippageBps: number;
  };
};

/**
 * A withdrawal whose simulation moved more tokens than an account held, in the build's own
 * balance words. Only preparation knows whether the owner's shares were read live, so it
 * decides whether this is the instant route's vault coming up short.
 */
export class WithdrawalTokenShortfall extends AppError {
  constructor(message: string, details: Record<string, unknown> | undefined) {
    super("BAD_REQUEST", message, details);
    this.name = "WithdrawalTokenShortfall";
  }
}

/**
 * Normalize a provider build failure, shared by both directions: a refused
 * amount is the CALLER's 400; anything else stays the provider's own error.
 */
function rethrowProviderBuildFailure(
  error: unknown,
  operation: string,
  directDepositMint?: string
): never {
  if (error instanceof AppError && error.code === "BAD_REQUEST") throw error;
  getLogger().error({ error }, `${operation}: build failed`);
  rethrowVaultProviderFailure(error, directDepositMint);
}

/**
 * Map a failed simulation verdict to HTTP, shared by every build simulation
 * on this surface: a caller fault (broke owner or fee payer, program refusal)
 * is a 400 the caller can act on, while a sponsor fault is SDP's own problem
 * (a plan that under-prefunded rent — see VaultSimulationVerdict.sponsorCause)
 * and surfaces as a 5xx so a client never treats it as a permanent request
 * error to stop retrying differently.
 */
function throwSimulationRefusal(
  prefix: string,
  simulation: VaultSimulationFailure,
  swapFunded = false
): never {
  const slippage =
    simulation.fault === "caller" && isSlippageSimulationFailure(simulation.error, simulation.logs);
  let message = simulation.standalone ? simulation.error : `${prefix}: ${simulation.error}`;
  if (slippage) {
    message = swapFunded
      ? "The swap or deposit would return less than your minimum. Request a fresh quote and try again."
      : "You’d receive less than your minimum. Refresh the quote.";
  }
  if (swapFunded) {
    const punctuation = message.endsWith(".") ? "" : ".";
    message += `${punctuation} No funds were swapped or deposited.`;
  }
  if (simulation.fault === "sponsor") throw internalError(message);
  if (slippage) throw badRequest(message, { reason: "slippage_exceeded" });
  // The message is what a customer reads in the modal; the variant the chain
  // answered with rides in `details` so an operator can still grep for it.
  throw badRequest(message, rawSimulationDetails(simulation.raw, simulation.refusal));
}

function throwDepositSimulationRefusal(
  simulation: VaultSimulationFailure,
  swapFunded: boolean,
  stage: "probe" | "final"
): never {
  getLogger().error(
    { stage, error: simulation.error, raw: simulation.raw, logs: simulation.logs.slice(-5) },
    "wallet deposit: simulation failed"
  );
  const prefix = swapFunded
    ? "Swap-funded deposit simulation failed"
    : "Vault deposit simulation failed";
  throwSimulationRefusal(prefix, simulation, swapFunded);
}

/** Every successful preparation contains the complete atomic deposit transaction. */
export interface WalletDepositBuildResult {
  kind: "built";
  built: WalletBuiltTransaction;
  /** The swap leg composed into the transaction, when the build was swap-funded. */
  swap?: EarnSwapLeg;
  quote?: EarnVaultDepositQuote;
}

interface WalletDepositAttempt {
  unsigned: UnsignedVaultTransaction;
  plan: EarnVaultTransactionPlan;
  depositAmount: string;
  minSharesOut: string | null;
  swapLeg?: EarnSwapLeg;
  quote?: EarnVaultDepositQuote;
}

function directDepositTooLarge(fee: VaultFeeMode) {
  return badRequest(
    fee.kind === "caller-provided"
      ? "This vault deposit cannot fit in one Solana transaction with a separate fee payer. Retry without feePayer so the owner pays the network fee."
      : "This vault deposit cannot fit in one Solana transaction, even with a compact request binding.",
    { reason: "transaction_too_large" }
  );
}

/**
 * How far a build compacts to fit, in order: the full request; a compact memo and the vault's
 * fallback table on the same swap route, which changes nothing the caller receives; then a
 * narrowed Jupiter route, which can price worse, as the last resort. Each step still moves to v1
 * where every signer takes it (`simulateVaultPlan`).
 */
export type VaultBuildWidth = "full" | "compact_memo" | "narrow_route";

/** Retry `attempt` one width narrower while it's too large; a direct build has no route to narrow. */
async function buildWithWidthLadder<T>(
  attempt: (width: VaultBuildWidth) => Promise<T>,
  retryable: (cause: unknown) => boolean,
  swap: boolean
): Promise<T> {
  const widths: readonly VaultBuildWidth[] = swap
    ? ["full", "compact_memo", "narrow_route"]
    : ["full", "compact_memo"];
  for (const [index, width] of widths.entries()) {
    try {
      return await attempt(width);
    } catch (cause) {
      if (index === widths.length - 1 || !retryable(cause)) throw cause;
    }
  }
  throw internalError("Unreachable build width");
}

async function buildDepositWithCompactRetry(
  attemptBuild: (width: VaultBuildWidth) => Promise<WalletDepositAttempt>,
  fee: VaultFeeMode,
  swapDepositMint: string | undefined
): Promise<WalletDepositAttempt> {
  // Kit may reject a wide route at the account limit before it can even
  // serialize the transaction for the packet-size check.
  const tooLarge = (error: unknown) =>
    error instanceof VaultTransactionTooLargeError ||
    (swapDepositMint !== undefined &&
      isSolanaError(error, SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES));
  const intermediateAta = (cause: unknown) =>
    swapDepositMint !== undefined && cause instanceof JupiterIntermediateAtaRequiredError;
  try {
    return await buildWithWidthLadder(
      attemptBuild,
      (cause) => tooLarge(cause) || intermediateAta(cause),
      swapDepositMint !== undefined
    );
  } catch (error) {
    if (swapDepositMint !== undefined && error instanceof JupiterIntermediateAtaRequiredError) {
      throw badRequest(
        "No supported swap route can fund this deposit. Choose a different funding token or use the strategy's deposit token.",
        { reason: EARN_DEPOSIT_SWAP_REFUSAL.noAtomicRoute, depositTokenMint: swapDepositMint }
      );
    }
    if (!tooLarge(error)) throw error;
    if (swapDepositMint !== undefined) {
      throw badRequest(
        "This swap and strategy deposit cannot fit in one Solana transaction. " +
          "Fund the wallet with the strategy's deposit token and retry.",
        { reason: EARN_DEPOSIT_SWAP_REFUSAL.tooLarge, depositTokenMint: swapDepositMint }
      );
    }
    throw directDepositTooLarge(fee);
  }
}

/** The picker sizes the same compact binding that preparation retries. */
export function bindSwapDeposit(
  built: EarnVaultTransactionPlan,
  swap: EarnSwapLeg,
  transactionId: string,
  compact: boolean
): EarnVaultTransactionPlan {
  return appendVaultRequestMemo(
    addSwapLegToVaultPlan(built, swap, "before", { includeFallbackTable: compact }),
    "strategy-deposit",
    transactionId,
    { compact }
  );
}

export async function buildWalletDepositTransaction(
  env: Env,
  input: WalletDepositBuildInput
): Promise<WalletDepositBuildResult> {
  if (input.swap !== undefined && earnProviderDepositSettlement(input.provider) !== "atomic") {
    throw badRequest("This strategy requires funding in its deposit token", {
      reason: "swap_requires_atomic_deposit",
      depositTokenMint: input.tokenMint,
    });
  }
  const deadline = createVaultDeadline();
  const client = resolveVaultDirectClient(env, input.provider, deadline);
  if (!client) {
    throw notImplemented(input.provider, "direct vault deposits");
  }
  const { environment, cluster } = currentClusterScope();
  // Minted BEFORE the build because the memo binds it into the instructions:
  // it is the transaction's on-chain identity, the way the custody flow binds
  // the caller's idempotency key. The submit's key cannot serve here — it does
  // not exist yet at build time.
  const transactionId = generateEarnWalletTransactionId();
  const expectedAssetIdentity = {
    depositTokenMint: input.tokenMint,
    shareMint: input.shareMint,
  };
  const runtime = earnRuntime(env);
  // A fee payer equal to the owner IS the default; normalized here (the route
  // does too) so no caller can store a fee payer the compiled transaction does
  // not actually require. One fee mode then drives the provider's rent payer,
  // the fee payer every simulation runs with, and the compiled fee-payer seat —
  // the same three-places-must-agree rule sponsorship follows
  // (vault-sponsorship.ts).
  const feePayer = input.feePayer === input.ownerAddress ? undefined : input.feePayer;
  const fee = preparedStrategyFee(input, feePayer);
  const rentPayer = vaultRentPayer(fee);
  const sponsored = fee.kind === "sponsored";

  // Provider-side KYC/eligibility for the END-USER wallet, before the build.
  // This is the B2B2C path's whole point of failure for regulated funds: the
  // partner's user signs, but only an issuer-verified wallet can RECEIVE the
  // settlement. A refusal deliberately stays generic and non-enumerating: a
  // missing credential and a freeze must not be distinguishable through this
  // admission boundary.
  await assertVaultDepositEligible(client, runtime, {
    phase: "before_build",
    providerReference: input.providerReference,
    owner: input.ownerAddress,
  });

  const fetchSwap = async (narrow: boolean) => {
    if (!input.swap) return undefined;
    try {
      return await fetchJupiterSwapLeg(env, deadline, {
        inputMint: input.swap.sourceTokenMint,
        outputMint: input.tokenMint,
        amount: input.amount,
        owner: input.ownerAddress,
        payer: rentPayer,
        sponsored,
        slippageBps: input.swap.slippageBps,
        ...(narrow ? COMPACT_SWAP_ROUTE : undefined),
      });
    } catch (error) {
      if (
        error instanceof AppError &&
        error.details?.reason === EARN_DEPOSIT_SWAP_REFUSAL.noRoute
      ) {
        throw badRequest(
          `${error.message} You can also fund the wallet with the strategy's deposit token.`,
          error.details
        );
      }
      throw error;
    }
  };
  // The full route is fetched once: a compact memo reuses it, so only a narrowed route asks
  // Jupiter again. A rejected fetch is kept too, so its refusal isn't asked twice.
  let fullRoute: ReturnType<typeof fetchSwap> | undefined;
  const buildSwap = (width: VaultBuildWidth) => {
    if (width === "narrow_route") return fetchSwap(true);
    fullRoute ??= fetchSwap(false);
    return fullRoute;
  };
  // Each retry reads only the lookup tables it adds.
  const tableReads: VaultLookupTableReads = new Map();

  /**
   * One build attempt at a given width (`VaultBuildWidth`). Swap-funded builds may run it three
   * times: the composed transaction's size is only knowable after lookup-table compression. A
   * narrowed route can also replace one that needs an intermediate token account. Each route has
   * its own output floor.
   */
  const attemptBuild = async (width: VaultBuildWidth): Promise<WalletDepositAttempt> => {
    const compact = width !== "full";
    const swapLeg = await buildSwap(width);
    // ExactIn only guarantees its floor. Any excess stays with the owner.
    const depositAmount = swapLeg?.minOutAmount ?? input.amount;

    await assertVaultExposureWithinCap(
      env,
      {
        ...input.exposureFigures,
        provider_reference: input.providerReference,
      },
      depositAmount
    );

    const { quote, minSharesOut } = await quotePreparedStrategyDeposit(
      client,
      runtime,
      input,
      depositAmount
    );
    let plan: EarnVaultTransactionPlan;
    let compactedLocally = false;
    try {
      const built = await client.buildVaultDeposit(runtime, {
        providerReference: input.providerReference,
        owner: input.ownerAddress,
        amount: depositAmount,
        minSharesOut,
        // The same payer funds both the swap and the vault account setup.
        ...(rentPayer === undefined ? {} : { rentPayer }),
      });
      if (swapLeg === undefined && !compact) {
        const binding = bindDirectDeposit(
          built,
          transactionId,
          address(input.ownerAddress),
          fee,
          input.allowedTransactionVersion
        );
        plan = binding.plan;
        compactedLocally = binding.compact;
      } else {
        plan = swapLeg
          ? bindSwapDeposit(built, swapLeg, transactionId, compact)
          : appendVaultRequestMemo(built, "strategy-deposit", transactionId, { compact });
      }
    } catch (error) {
      if (
        vaultProviderErrorCode(error) === "COMPLIANCE_APPROVAL_REQUIRED" &&
        supportsDepositEligibility(client)
      ) {
        throw depositIneligible(client.provider, input.ownerAddress);
      }
      rethrowProviderBuildFailure(error, "wallet deposit", swapLeg ? undefined : input.tokenMint);
    }

    if (plan.cluster !== cluster) {
      throw internalError(
        `Vault builder returned a ${plan.cluster} plan for the configured ${cluster} cluster`
      );
    }
    const accepted = requireAcceptedPlan(plan, { ...input, amount: depositAmount, minSharesOut });

    // Swap-funded plans carry a LOCALLY derived compute-unit limit (see the
    // sizing note in jupiter-swap.service.ts): probe-simulate at the maximum,
    // then pin the buffered, capped consumption as the plan's first
    // instruction. Without it, a high-CU route under the 1.4M ceiling would
    // die on Solana's per-instruction default budget despite being valid.
    const sponsoredSwapPrograms =
      swapLeg && sponsored ? client.sponsoredPrograms(cluster) : undefined;
    let swapProbe: VaultSimulationReads | undefined;
    let measuredV1: PreparedVaultPlanExecution | undefined;
    if (swapLeg) {
      const probe = await probeSwapComputeUnits({
        fundingMint: input.swap?.sourceTokenMint,
        deadline,
        expectedAssetIdentity,
        plan,
        ownerAddress: input.ownerAddress,
        fee,
        allowedVersion: input.allowedTransactionVersion,
        // A v1 probe is the final simulation, so it runs the sponsored swap check too.
        sponsoredSwapPrograms:
          input.allowedTransactionVersion === 1 ? sponsoredSwapPrograms : undefined,
        tableReads,
      });
      const { lookupTables, blockhash, lastValidBlockHeight, version } = probe.prepared;
      swapProbe = { lookupTables, blockhash, lastValidBlockHeight, version };
      // v1 ignores ComputeBudget instructions: the probe already simulated this
      // message at the maximum and measured the limits it will be signed with,
      // so only v0 carries the buffered limit instruction.
      if (version === 1) measuredV1 = { ...probe.prepared, plan };
      else plan = withComputeUnitLimit(plan, bufferedComputeUnitLimit(probe.unitsConsumed));
    }

    // Simulate with the resolved fee payer, using the exact shape that will be
    // signed. This is also the funds check: it asks the FEE PAYER's lamports
    // (the partner's wallet on a feePayer build). The zero-SOL owners this
    // exists for must not fail here) and the owner's tokens, surfacing both as
    // readable errors at build time, before anyone signs anything.
    // On a swap-funded build the swap leg executes inside this simulation, so
    // "the owner holds enough of the SOURCE token" is checked by the chain
    // itself rather than re-derived here.
    const simulation = measuredV1
      ? { ok: true as const, prepared: measuredV1 }
      : await simulateVaultPlan({
          fundingMint: input.swap?.sourceTokenMint ?? input.tokenMint,
          depositSource: client.depositSource?.(cluster),
          deadline,
          expectedAssetIdentity,
          plan,
          owner: address(input.ownerAddress),
          fee,
          swapProbe,
          allowedVersion: input.allowedTransactionVersion,
          sponsoredSwapPrograms,
          tableReads,
        }).catch((error: unknown) => {
          // A provider can require the same table even with a full memo. Only
          // skip the rebuild if local sizing already tried the compact binding.
          if (compactedLocally && error instanceof VaultTransactionTooLargeError) {
            throw directDepositTooLarge(fee);
          }
          throw error;
        });
    if (!simulation.ok) throwDepositSimulationRefusal(simulation, swapLeg !== undefined, "final");

    const unsigned = compileUnsignedVaultTransaction({
      deadline,
      expectedAssetIdentity,
      plan,
      owner: address(input.ownerAddress),
      feePayer: rentPayer,
      prepared: simulation.prepared,
    });
    return {
      unsigned,
      plan,
      depositAmount,
      minSharesOut: accepted.minSharesOut,
      swapLeg,
      quote,
    };
  };

  const attempt = await buildDepositWithCompactRetry(
    attemptBuild,
    fee,
    input.swap === undefined ? undefined : input.tokenMint
  );
  const { unsigned, plan, depositAmount, minSharesOut, swapLeg, quote } = attempt;
  const built = await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
    id: transactionId,
    organizationId: input.organizationId,
    projectId: input.projectId,
    environment,
    provider: input.provider,
    direction: "deposit",
    operationOnly: true,
    strategyId: input.strategyId,
    custodyWalletId: input.custodyWalletId,
    feeMode: storedFeeMode(fee),
    ownerAddress: input.ownerAddress,
    vaultAddress: input.providerReference,
    tokenMint: input.tokenMint,
    shareMint: input.shareMint,
    label: input.label,
    denomination: input.tokenMint,
    // The DEPOSIT amount, in the deposit token — for a swap-funded build the
    // derived floor, never the source amount, because `denomination` above is
    // the deposit mint and a movement row is a claim about what moved.
    amountRequested: depositAmount,
    minSharesOut,
    createsShareAccount: plan.createsShareAccount === true,
    feePayer: rentPayer ?? null,
    // Carry the planned rent payer onto the movement at submit. An idempotent
    // create can be a no-op; Kamino never uses this claim to authorize a refund.
    shareAtaRentFunder: plan.createsShareAccount === true ? (rentPayer ?? null) : null,
    unsignedTransaction: Buffer.from(unsigned.bytes).toString("base64"),
    lastValidBlockHeight: unsigned.lastValidBlockHeight,
    createdBy: input.userId ?? null,
    initiatedByKeyId: input.apiKeyId ?? null,
  });
  return {
    kind: "built",
    built: { ...built, lookupTables: unsigned.lookupTables },
    swap: swapLeg,
    quote,
  };
}

/**
 * Probe the composed plan at the maximum compute-unit limit. Only the limit
 * changes before the final simulation, so it can reuse the same RPC reads.
 */
async function probeSwapComputeUnits(input: {
  fundingMint?: string;
  deadline: ReturnType<typeof createVaultDeadline>;
  expectedAssetIdentity: { depositTokenMint: string; shareMint: string };
  plan: EarnVaultTransactionPlan;
  ownerAddress: string;
  fee: VaultFeeMode;
  allowedVersion: SdpTransactionVersion | undefined;
  sponsoredSwapPrograms: readonly string[] | undefined;
  tableReads: VaultLookupTableReads;
}) {
  const probe = await simulateVaultPlan({
    fundingMint: input.fundingMint,
    deadline: input.deadline,
    expectedAssetIdentity: input.expectedAssetIdentity,
    plan: withComputeUnitLimit(input.plan, MAX_COMPUTE_UNIT_LIMIT),
    owner: address(input.ownerAddress),
    fee: input.fee,
    allowedVersion: input.allowedVersion,
    sponsoredSwapPrograms: input.sponsoredSwapPrograms,
    tableReads: input.tableReads,
  });
  if (!probe.ok) throwDepositSimulationRefusal(probe, true, "probe");
  return probe;
}

/** A wallet exit build. The open cluster scope decides its environment and cluster. */
export type WalletWithdrawalBuildInput = WalletBuildContext & {
  strategyId?: string;
  redemptionMode?: "standard" | "instant";
  provider: string;
  /** Null only for a live-discovered holding, claimed at signed submission. */
  positionId: string | null;
  vaultAddress: string;
  tokenMint: string;
  shareMint: string;
  ownerAddress: string;
  /**
   * Optional partner fee payer, same contract as the deposit build: pays the
   * fee and any rent an exit consolidation creates, co-signs before submit.
   * Never equal to `ownerAddress` (route-normalized).
   */
  feePayer?: string;
  label: string;
  /** Recorded rent attribution from the position row; null means the owner. */
  shareAtaRentFunder: string | null;
  /** Decimal string in share units. */
  shares: string;
  /** Minimum deposit-token amount the exit may return. */
  minAmountOut?: string;
  /**
   * Pay out in another stablecoin: an ExactIn swap after the exit, in the same
   * transaction. `inputAmount` is in deposit-token units: the exit's quote less a small margin,
   * so an exit that pays under it fails the transaction (no exit here guarantees a minimum).
   */
  payoutSwap?: { mint: string; inputAmount: string; slippageBps: number };
};

/** A built exit, with the payout swap leg its transaction carries, when it has one. */
export type WalletWithdrawalBuildResult = WalletBuiltTransaction & {
  payoutSwap?: EarnSwapLeg;
};

/** The 400 for a payout swap SDP can't add; the withdrawal in the deposit token still works. */
export function payoutSwapUnavailable(
  cause: EarnPayoutSwapCause,
  payoutMint: string,
  depositTokenMint: string
): AppError {
  const messages: Record<EarnPayoutSwapCause, string> = {
    no_route: "No supported swap route can pay this withdrawal in the chosen token.",
    too_large: "This withdrawal and its payout swap can't fit in one Solana transaction.",
    delayed_route: "This route pays out later, so it can't swap the payout.",
    unsupported:
      "Payout swaps aren't available here. Where offered, they run on Mainnet instant routes into a supported stablecoin.",
    short_payout: "The vault would pay less than the payout swap needs.",
  };
  return badRequest(`${messages[cause]} Withdraw in the strategy's deposit token instead.`, {
    reason: EARN_PAYOUT_SWAP_UNAVAILABLE,
    cause,
    payoutMint,
    depositTokenMint,
  });
}

/** The plan between the payout swap's balance check's two halves. */
function withBalanceCheck(
  plan: EarnVaultTransactionPlan,
  check: PayoutSwapBalanceCheck | null
): EarnVaultTransactionPlan {
  if (check === null) return plan;
  return { ...plan, instructions: [...check.before, ...plan.instructions, ...check.after] };
}

export async function buildWalletWithdrawalTransaction(
  env: Env,
  input: WalletWithdrawalBuildInput
): Promise<WalletWithdrawalBuildResult> {
  const deadline = createVaultDeadline();
  // Capability is the ONLY provider-shaped refusal on this path (ADR 0002 exit
  // safety): no Earn shelf, no entitlement, no availability, no catalogue.
  const client = resolveVaultWithdrawClient(env, input.provider, deadline);
  if (!client) {
    throw notImplemented(input.provider, "vault withdrawals");
  }
  const { environment, cluster } = currentClusterScope();
  const transactionId = generateEarnWalletTransactionId();
  const expectedAssetIdentity = {
    depositTokenMint: input.tokenMint,
    shareMint: input.shareMint,
  };
  const runtime = earnRuntime(env);

  // Legacy provider-specific hint. Kamino ignores it for existing accounts;
  // a pre-build creation claim cannot identify the payer of their live instance.
  const rentRefundTo = input.shareAtaRentFunder ?? undefined;
  // Same one-value rule (and owner normalization) as the deposit build: the
  // fee mode drives the provider's rent payer (an exit consolidation can
  // create an account), the simulation fee payer, and the compiled seat.
  const feePayer = input.feePayer === input.ownerAddress ? undefined : input.feePayer;
  const fee = preparedStrategyFee(input, feePayer);
  const rentPayer = vaultRentPayer(fee);

  const sponsored = fee.kind === "sponsored";
  const payoutSwap = input.payoutSwap;
  // The swap leg the current plan carries, refetched with each route width.
  let swapLeg: EarnSwapLeg | undefined;
  // A payout swap must spend only what the exit paid: the transaction snapshots the owner's
  // deposit-token balance before the exit and checks it after the swap. Rent for the snapshot
  // comes back to its payer in the same transaction.
  const balanceCheck =
    payoutSwap === undefined
      ? null
      : await payoutSwapBalanceCheck({
          owner: input.ownerAddress,
          payer: rentPayer ?? input.ownerAddress,
          tokenMint: input.tokenMint,
          tokenProgram:
            SPL_TOKEN_PROGRAMS[
              requireEarnSwapMintMetadata(input.tokenMint, "deposit token").tokenProgram
            ],
          memoryId: randomInt(256),
        });

  const fetchSwap = async (narrow: boolean): Promise<EarnSwapLeg | undefined> => {
    if (payoutSwap === undefined) return undefined;
    try {
      return await fetchJupiterSwapLeg(env, deadline, {
        inputMint: input.tokenMint,
        outputMint: payoutSwap.mint,
        amount: payoutSwap.inputAmount,
        owner: input.ownerAddress,
        payer: rentPayer,
        sponsored,
        slippageBps: payoutSwap.slippageBps,
        ...(narrow ? COMPACT_SWAP_ROUTE : undefined),
      });
    } catch (error) {
      if (error instanceof AppError && error.details?.reason === "swap_route_unavailable")
        throw payoutSwapUnavailable("no_route", payoutSwap.mint, input.tokenMint);
      throw error;
    }
  };
  // As for a swap-funded deposit: a compact memo reuses the full route; only a narrowed route
  // asks Jupiter again.
  let fullRoute: ReturnType<typeof fetchSwap> | undefined;
  const buildSwap = (width: VaultBuildWidth) => {
    if (width === "narrow_route") return fetchSwap(true);
    fullRoute ??= fetchSwap(false);
    return fullRoute;
  };
  // Each retry reads only the lookup tables it adds.
  const tableReads: VaultLookupTableReads = new Map();

  const buildPlan = async (width: VaultBuildWidth): Promise<EarnVaultTransactionPlan> => {
    const compact = width !== "full";
    swapLeg = await buildSwap(width);
    try {
      if (
        input.redemptionMode !== undefined &&
        (!supportsProviderRedemptionModes(client) ||
          !client.getProviderRedemptionModes().includes(input.redemptionMode))
      )
        throw badRequest("This provider does not support the requested redemption mode");
      const built = await client.buildVaultWithdrawal(runtime, {
        providerReference: input.vaultAddress,
        owner: input.ownerAddress,
        shares: input.shares,
        redemptionMode: input.redemptionMode,
        ...(input.minAmountOut === undefined ? {} : { minAmountOut: input.minAmountOut }),
        ...(rentPayer === undefined ? {} : { rentPayer }),
        ...(rentRefundTo === undefined ? {} : { rentRefundTo }),
      });
      const composed = withBalanceCheck(
        swapLeg === undefined
          ? built
          : addSwapLegToVaultPlan(built, swapLeg, "after", { includeFallbackTable: compact }),
        balanceCheck
      );
      return appendVaultRequestMemo(composed, "strategy-withdrawal", transactionId, { compact });
    } catch (error) {
      rethrowProviderBuildFailure(error, "wallet withdrawal");
    }
  };

  const assertPlan = (candidate: EarnVaultTransactionPlan) => {
    if (candidate.cluster !== cluster) {
      throw internalError(
        `Vault builder returned a ${candidate.cluster} plan for the configured ${cluster} cluster`
      );
    }
    // A floor the plan does not encode protects nothing on chain (Kamino's
    // kvault withdraw takes only a share amount). The custody exit treats the
    // same gap as an invariant breach; here the caller chose the floor, so it
    // is the caller's 400. A floor the plan echoes differently stays the
    // shared internal check below.
    if (input.minAmountOut !== undefined && candidate.accepted?.minAmountOut === undefined) {
      throw badRequest(
        `minAmountOut is not supported for ${input.provider} exits: the vault's withdraw ` +
          "instruction takes only a share amount, so no floor can be enforced on chain. " +
          "Omit minAmountOut; withdrawalSlippage is null for this strategy."
      );
    }
    requireAcceptedWithdrawalPlan(candidate, input);
  };

  const refuseSimulation = (simulation: VaultSimulationFailure): never => {
    getLogger().error(
      { error: simulation.error, raw: simulation.raw, logs: simulation.logs.slice(-5) },
      "wallet withdrawal: simulation failed"
    );
    // The swap needed more than the exit paid: the vault paid under its quote.
    if (
      payoutSwap !== undefined &&
      simulation.fault === "caller" &&
      (failedBalanceCheck(simulation.logs) ||
        tokenShortfallProgram(simulation.logs) === JUPITER_AGGREGATOR_PROGRAM_ID)
    )
      throw payoutSwapUnavailable("short_payout", payoutSwap.mint, input.tokenMint);
    if (simulation.fault === "caller" && ranTokenAccountShort(simulation.logs))
      throw new WithdrawalTokenShortfall(
        `Vault withdrawal simulation failed: ${simulation.error}`,
        rawSimulationDetails(simulation.raw)
      );
    throwSimulationRefusal("Vault withdrawal simulation failed", simulation);
  };

  // The sponsored-route check refuses with a deposit's reason and copy; a payout withdrawal's
  // caller gets the withdrawal's refusal instead, from either simulation.
  const simulate = async (args: Parameters<typeof simulateVaultPlan>[0]) => {
    try {
      return await simulateVaultPlan({ ...args, tableReads });
    } catch (error) {
      if (
        payoutSwap !== undefined &&
        error instanceof AppError &&
        error.details?.reason === EARN_DEPOSIT_SWAP_REFUSAL.noAtomicRoute
      )
        throw payoutSwapUnavailable("no_route", payoutSwap.mint, input.tokenMint);
      throw error;
    }
  };

  const simulateAndCompile = async (built: EarnVaultTransactionPlan) => {
    let plan = built;
    const sponsoredSwapPrograms =
      swapLeg !== undefined && sponsored ? client.sponsoredPrograms(cluster) : undefined;
    // A payout swap carries a locally derived compute-unit limit, as a swap-funded
    // deposit does: probe at the maximum, then pin the buffered consumption.
    let swapProbe: VaultSimulationReads | undefined;
    let measuredV1: PreparedVaultPlanExecution | undefined;
    if (swapLeg !== undefined) {
      const probe = await simulate({
        deadline,
        expectedAssetIdentity,
        plan: withComputeUnitLimit(plan, MAX_COMPUTE_UNIT_LIMIT),
        owner: address(input.ownerAddress),
        fee,
        allowedVersion: input.allowedTransactionVersion,
        // A v1 probe is the final simulation, so it runs the sponsored swap check too.
        sponsoredSwapPrograms:
          input.allowedTransactionVersion === 1 ? sponsoredSwapPrograms : undefined,
      });
      if (!probe.ok) refuseSimulation(probe);
      else {
        const { lookupTables, blockhash, lastValidBlockHeight, version } = probe.prepared;
        swapProbe = { lookupTables, blockhash, lastValidBlockHeight, version };
        // v1 ignores ComputeBudget instructions, so the probe's message is the one to sign;
        // only v0 carries the buffered limit instruction.
        if (version === 1) measuredV1 = { ...probe.prepared, plan };
        else plan = withComputeUnitLimit(plan, bufferedComputeUnitLimit(probe.unitsConsumed));
      }
    }
    const simulation = measuredV1
      ? { ok: true as const, prepared: measuredV1 }
      : await simulate({
          deadline,
          expectedAssetIdentity,
          plan,
          owner: address(input.ownerAddress),
          fee,
          swapProbe,
          sponsoredSwapPrograms,
          allowedVersion: input.allowedTransactionVersion,
        });
    if (!simulation.ok) refuseSimulation(simulation);
    else {
      const unsigned = compileUnsignedVaultTransaction({
        deadline,
        expectedAssetIdentity,
        plan,
        owner: address(input.ownerAddress),
        feePayer: rentPayer,
        prepared: simulation.prepared,
      });
      return { unsigned, plan };
    }
    throw internalError("Unreachable withdrawal simulation outcome");
  };

  // Kit may reject a wide swap route at the account limit before the packet check.
  const tooLarge = (error: unknown) =>
    error instanceof VaultTransactionTooLargeError ||
    (payoutSwap !== undefined &&
      (isSolanaError(error, SOLANA_ERROR__TRANSACTION__TOO_MANY_ACCOUNT_ADDRESSES) ||
        error instanceof JupiterIntermediateAtaRequiredError));

  // One build and simulation at a width (`VaultBuildWidth`). Jupiter can ask for an intermediate
  // account while building the swap, before anything simulates, so the build sits inside the retry.
  const attempt = async (width: VaultBuildWidth) => {
    const built = await buildPlan(width);
    assertPlan(built);
    return simulateAndCompile(built);
  };

  let compiled: { unsigned: UnsignedVaultTransaction; plan: EarnVaultTransactionPlan };
  try {
    compiled = await buildWithWidthLadder(attempt, tooLarge, payoutSwap !== undefined);
  } catch (error) {
    if (!tooLarge(error)) throw error;
    if (payoutSwap !== undefined)
      throw payoutSwapUnavailable(
        error instanceof JupiterIntermediateAtaRequiredError ? "no_route" : "too_large",
        payoutSwap.mint,
        input.tokenMint
      );
    throw withdrawalTooLargeRefusal(fee);
  }

  const { unsigned, plan } = compiled;
  const built = await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
    id: transactionId,
    organizationId: input.organizationId,
    projectId: input.projectId,
    environment,
    provider: input.provider,
    direction: "withdrawal",
    operationOnly: true,
    strategyId: input.strategyId,
    custodyWalletId: input.custodyWalletId,
    feeMode: storedFeeMode(fee),
    ownerAddress: input.ownerAddress,
    vaultAddress: input.vaultAddress,
    tokenMint: input.tokenMint,
    shareMint: input.shareMint,
    label: input.label,
    positionId: input.positionId,
    // Share units: the exact quantity the transaction encodes is shares, the
    // same denomination rule the custody exit follows.
    denomination: input.shareMint,
    amountRequested: input.shares,
    // The build table predates withdrawal floors and names its shared
    // protection column `min_shares_out`; direction disambiguates the unit.
    minSharesOut: input.minAmountOut ?? null,
    createsShareAccount: plan.createsShareAccount === true,
    feePayer: rentPayer ?? null,
    // Same planning claim as the deposit build; this is not execution evidence.
    shareAtaRentFunder: plan.createsShareAccount === true ? (rentPayer ?? null) : null,
    payoutSwap:
      swapLeg === undefined || payoutSwap === undefined
        ? null
        : { mint: payoutSwap.mint, input: payoutSwap.inputAmount },
    unsignedTransaction: Buffer.from(unsigned.bytes).toString("base64"),
    lastValidBlockHeight: unsigned.lastValidBlockHeight,
    createdBy: input.userId ?? null,
    initiatedByKeyId: input.apiKeyId ?? null,
  });
  const result = { ...built, lookupTables: unsigned.lookupTables };
  return swapLeg === undefined ? result : { ...result, payoutSwap: swapLeg };
}

export interface VerifiedSignedWalletTransaction {
  bytes: Uint8Array;
  signature: string;
  /** Canonical re-encoding of the verified bytes, for the ledger outbox. */
  signedTransactionBase64: string;
}

/**
 * Prove the submitted bytes are the transaction SDP built, with only
 * signatures added, and that EVERY signature on it is genuine.
 *
 * MESSAGE equality is the check that matters, for the same reason the
 * sponsored custody path compares messages after the paymaster round trip:
 * nothing about "it decodes" or "a signature is present" constrains the bytes
 * to the fee payer, blockhash, and instruction list SDP simulated and
 * gate-checked. It is also what pins a build-time `feePayer`: the fee payer
 * lives in the message bytes, so it can never be swapped at submit. The
 * ed25519 verification then keeps garbage out of the ledger — the owner's AND
 * the fee payer's: without it an invalid signature would be recorded as a
 * durable movement that parks reconcilable until its blockhash expires,
 * failing a customer minutes later for something knowable now.
 */
export async function verifySignedWalletTransaction(
  built: Pick<
    EarnWalletTransactionRow,
    "id" | "owner_address" | "fee_payer" | "unsigned_transaction"
  >,
  signedTransactionBase64: string
): Promise<VerifiedSignedWalletTransaction> {
  const { signedBytes, decoded } = decodeMatchingTransaction(built, signedTransactionBase64);
  const error = await walletSignatureError(built, decoded);
  if (error) throw invalidField("signedTransaction", "invalid_value", error);

  return {
    bytes: signedBytes,
    signature: getSignatureFromTransaction(decoded),
    signedTransactionBase64: Buffer.from(signedBytes).toString("base64"),
  };
}

function decodeMatchingTransaction(
  built: Pick<EarnWalletTransactionRow, "unsigned_transaction">,
  signedTransactionBase64: string
) {
  let signedBytes: Uint8Array;
  let decoded: ReturnType<ReturnType<typeof getTransactionDecoder>["decode"]>;
  try {
    signedBytes = Uint8Array.from(Buffer.from(signedTransactionBase64, "base64"));
    decoded = getTransactionDecoder().decode(signedBytes);
  } catch {
    throw invalidField(
      "signedTransaction",
      "invalid_format",
      "signedTransaction is not a decodable Solana transaction"
    );
  }

  const unsigned = getTransactionDecoder().decode(
    Uint8Array.from(Buffer.from(built.unsigned_transaction, "base64"))
  );
  if (!bytesEqual(decoded.messageBytes, unsigned.messageBytes)) {
    throw invalidField(
      "signedTransaction",
      "invalid_value",
      "signedTransaction does not match the built transaction; sign the exact bytes SDP returned"
    );
  }

  return { signedBytes, decoded };
}

/** A partner naming the same address as Kora still owes both signatures. */
export async function verifySponsoredOwnerTransaction(
  built: Pick<
    EarnWalletTransactionRow,
    "fee_mode" | "owner_address" | "fee_payer" | "unsigned_transaction"
  >,
  transaction: string
): Promise<string> {
  const { signedBytes, decoded } = decodeMatchingTransaction(built, transaction);
  const signers = Object.keys(decoded.signatures);
  const owner = address(built.owner_address);
  const signature = decoded.signatures[owner];
  if (
    built.fee_mode !== "sponsored" ||
    !built.fee_payer ||
    signers.length !== 2 ||
    signers[0] !== built.fee_payer ||
    signers[1] !== owner ||
    decoded.signatures[address(built.fee_payer)] !== null ||
    !bytesEqual(signedBytes, getTransactionEncoder().encode(decoded))
  )
    throw invalidField(
      "signedTransaction",
      "invalid_value",
      "Return the original transaction with the SDP fee-payer signature empty"
    );
  if (
    !signature ||
    !(await verifySignature(await getPublicKeyFromAddress(owner), signature, decoded.messageBytes))
  )
    throw invalidField(
      "signedTransaction",
      "invalid_value",
      "signedTransaction requires a valid owner signature"
    );
  return Buffer.from(signedBytes).toString("base64");
}

/** The same signer set and signature proof apply at submit and after finality. */
export async function walletSignatureError(
  built: Pick<EarnWalletTransactionRow, "id" | "owner_address" | "fee_payer">,
  decoded: Transaction
): Promise<string | null> {
  const ownerAddress = address(built.owner_address);
  if (decoded.signatures[ownerAddress] === undefined) {
    throw internalError(`Earn wallet build ${built.id} does not require its owner to sign`);
  }
  for (const [signerAddress, signature] of Object.entries(decoded.signatures)) {
    const slotNoun =
      signerAddress === ownerAddress
        ? "owner"
        : signerAddress === built.fee_payer
          ? "fee-payer"
          : `${signerAddress}`;
    if (signature == null) {
      return signerAddress === built.fee_payer
        ? "signedTransaction is missing the fee-payer signature; the fee payer co-signs before submit"
        : `signedTransaction is missing the ${slotNoun} signature`;
    }
    // Sequential on purpose: at most two slots, and each failure names its
    // slot so a partner can tell its own co-signing bug from the customer's.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded two-signer loop.
    const signerKey = await getPublicKeyFromAddress(address(signerAddress));
    const validSignature = await verifySignature(signerKey, signature, decoded.messageBytes);
    if (!validSignature) {
      return `signedTransaction carries an invalid ${slotNoun} signature`;
    }
  }
  return null;
}
