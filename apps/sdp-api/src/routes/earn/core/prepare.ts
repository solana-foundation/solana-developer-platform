import { supportsVaultDirect } from "@sdp/earn/capabilities";
import { notImplemented } from "@sdp/earn/errors";
import type { EarnVaultPositionSnapshot } from "@sdp/earn/types";
import { compareDecimalAmounts } from "@sdp/payments/decimal";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { getTransactionNetworkFee } from "@sdp/rpc/solana";
import { formatDecimalAmount, parseTokenAmount } from "@sdp/solana/amount";
import type { SdpTransactionVersion } from "@sdp/solana/transaction-message";
import {
  EARN_PREPARATION_REFUSAL,
  EARN_SWAP_DEFAULT_SLIPPAGE_BPS,
  earnSwapSourceTokens,
} from "@sdp/types/earn";
import {
  EARN_WITHDRAWAL_ROUTE_UNAVAILABLE,
  type EarnWithdrawalExitRouteId,
  type EarnWithdrawalRouteUnavailable,
  earnWithdrawalRouteOf,
} from "@sdp/types/earn-withdrawal-routes";
import type { MovementOf } from "@sdp/types/movements";
import {
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  OPERATION_NETWORK_FEE_KIND,
  type OperationIntent,
  type OperationOption,
  type OperationReference,
  type OperationTerms,
  operationFeatures,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { assertNever } from "@sdp/types/payments";
import {
  type EarnProviderId,
  earnDepositSlippagePolicy,
  findEarnProviderId,
} from "@sdp/types/provider-access";
import { SOL_DECIMALS, SOL_MINT } from "@sdp/types/well-known-tokens";
import { address, getBase64Encoder, isAddress } from "@solana/kit";
import { getDb } from "@/db/client";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import { conflictsWithCustomerReference } from "@/db/repositories/earn-customer-references.repository";
import {
  createPostgresEarnMovementsRepository,
  type EarnPositionRow,
} from "@/db/repositories/earn-movements.repository";
import type {
  OperationRecord,
  OperationScope,
  PreparedOperationAction,
} from "@/db/repositories/operations.repository";
import { type ApiKeyContext, getAuth, requireProjectId } from "@/lib/auth";
import {
  type AppError,
  badRequest,
  conflict,
  internalError,
  notFound,
  partnerDepositLimitExceeded,
} from "@/lib/errors";
import { isEarnPayoutSwapConfigured } from "@/lib/feature-flags";
import { invalidField } from "@/lib/field-errors";
import { assertCallerWalletInScope } from "@/lib/money-admission";
import { type AuthorizeInput, getAuthorized } from "@/middleware/authorize";
import {
  getIdempotencyFingerprint,
  getIdempotencyRecordKey,
  markIdempotencyCommitted,
} from "@/middleware/idempotency";
import {
  answerFromRecord,
  type MovementStepInput,
  type RecordAnswer,
} from "@/middleware/movement-steps";
import { type AppContext, requireEarnStrategyForCaller } from "@/routes/earn/context";
import { assertVaultDepositAdmissible } from "@/routes/earn/handlers/admission";
import { resolveDepositSwapRequest } from "@/routes/earn/handlers/shared";
import { resolveEarnCustodyWallet } from "@/routes/earn/wallet-scope";
import { operationSuccess } from "@/routes/operations/response";
import { logVendorCallFailure } from "@/runtime/vendor-calls";
import {
  CustodyRuntimeTargets,
  type CustodyRuntimeWalletProjection,
} from "@/services/custody/signing/custody-runtime-target";
import { custodyProviderMaxTransactionVersion } from "@/services/custody/transaction-version";
import { resolveEarnExecutionClient } from "@/services/earn/execution-registry";
import { requireEarnSwapMintMetadata } from "@/services/earn/jupiter-swap.service";
import { earnRuntime } from "@/services/earn/runtime";
import { strategyShareDecimals } from "@/services/earn/strategy-mint";
import { projectEarnOperation } from "@/services/earn/strategy-operations.service";
import {
  type PreparedQueuedStrategyTransaction,
  type PreparedStrategyWithdrawalChoice,
  planStrategyWithdrawal,
  prepareQueuedStrategyCancel,
  prepareQueuedStrategyWithdrawal,
  reviewedCancelRequestId,
  selectStrategyWithdrawal,
  type WithdrawalRouteRequest,
} from "@/services/earn/strategy-queued-operations.service";
import {
  assertStrategyTokenAmount,
  strategySharesForTokenAmount,
} from "@/services/earn/strategy-terms";
import { custodyTransactionSummary } from "@/services/earn/transaction-summary";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import { rethrowVaultProviderFailure } from "@/services/earn/vault-refusals";
import { resolveVaultSponsorship, type VaultFeeMode } from "@/services/earn/vault-sponsorship";
import {
  buildWalletDepositTransaction,
  buildWalletWithdrawalTransaction,
  payoutSwapUnavailable,
  type WalletBuiltTransaction,
  WithdrawalTokenShortfall,
} from "@/services/earn/vault-wallet.service";
import { createOperationsService } from "@/services/operations.service";
import { isSponsorshipBudgetEnabled } from "@/services/sponsorship-budget.service";
import {
  DISCOVERED_EARN_POSITION_PREFIX,
  parseDiscoveredEarnPositionLocator,
} from "./discovered-position";
import { discoveredEarnPositionRow } from "./position-discovery";
import { prepareEarnDepositSchema, prepareEarnWithdrawalSchema } from "./schemas";
import { assertSigningAddress } from "./signing-address";

export interface EarnOperationActor extends OperationScope {
  auth: ApiKeyContext;
}

/** A resolved source carries no signing credentials or captured permissions. */
export interface EarnStrategySource {
  source: { walletId: string } | { ownerAddress: string };
  ownerAddress: string;
  wallet: CustodyRuntimeWalletProjection | null;
}

type EarnDepositIntent = Extract<OperationIntent, { kind: "earn.deposit" }>;
type EarnWithdrawalIntent = Extract<OperationIntent, { kind: "earn.withdraw" }>;

export interface AuthorizedEarnDeposit {
  externalId?: string;
  kind: "earn.deposit";
  actor: EarnOperationActor;
  intent: EarnDepositIntent;
  source: EarnStrategySource;
  strategy: EarnStrategyRow;
}

export interface AuthorizedEarnWithdrawal {
  kind: "earn.withdraw";
  actor: EarnOperationActor;
  intent: EarnWithdrawalIntent;
  source: EarnStrategySource;
  position: EarnPositionRow;
}

export type AuthorizedEarnPreparation = AuthorizedEarnDeposit | AuthorizedEarnWithdrawal;

/** The same authenticated scope is used for reads, writes and operation recovery. */
export function earnOperationActor(c: AppContext): EarnOperationActor {
  const auth = getAuth(c);
  return {
    auth,
    organizationId: auth.organizationId,
    projectId: requireProjectId(c),
    environment: currentClusterScope().environment,
  };
}

async function resolveStrategySource(
  c: AppContext,
  actor: EarnOperationActor,
  source: { walletId: string } | { ownerAddress: string },
  ownerField: "source.ownerAddress" | "positionId"
): Promise<EarnStrategySource> {
  if ("ownerAddress" in source) {
    assertSigningAddress(source.ownerAddress, ownerField);
    return { source, ownerAddress: source.ownerAddress, wallet: null };
  }
  return resolveStrategyWallet(c, actor, source.walletId);
}

export async function resolveStrategyWallet(
  c: AppContext,
  actor: EarnOperationActor,
  walletId: string
): Promise<EarnStrategySource> {
  const wallets = await new CustodyRuntimeTargets(getDb(c.env), c.env).listWallets(actor);
  const wallet = resolveEarnCustodyWallet(wallets, walletId);
  assertCallerWalletInScope(actor.auth, wallet.id);
  return { source: { walletId }, ownerAddress: wallet.publicKey, wallet };
}

/** A named fee payer co-signs an owner's transaction; a custody wallet keeps its configured one. */
function assertFeePayer(
  { feePayer, sponsorFees }: { feePayer?: string; sponsorFees?: boolean },
  source: EarnStrategySource
): void {
  if (sponsorFees && (source.wallet !== null || feePayer !== undefined))
    throw invalidField(
      "sponsorFees",
      "invalid_value",
      "sponsorFees requires an owner address and cannot be combined with feePayer"
    );
  if (feePayer === undefined) return;
  if (source.wallet !== null)
    throw invalidField(
      "feePayer",
      "invalid_value",
      "A custody wallet uses its configured fee payer"
    );
  if (feePayer !== source.ownerAddress) assertSigningAddress(feePayer, "feePayer");
}

/**
 * A custody wallet signs through its provider, so a wallet the runtime cannot
 * execute must never reach an issuer call on any MONEY-IN path. Preparation
 * and the advisory eligibility read share this one check, so the read cannot
 * approve a wallet that preparation immediately rejects.
 */
export function assertCustodyWalletExecutable(source: EarnStrategySource): void {
  if (source.wallet !== null && !source.wallet.isRuntimeExecutionAllowed) {
    throw badRequest("The custody wallet is unavailable for new strategy deposits");
  }
}

/** Resolve only ownership here; mutable strategy admission runs after idempotency. */
export async function authorizeEarnDeposit(
  c: AppContext,
  input: AuthorizeInput
): Promise<AuthorizedEarnDeposit> {
  const { externalId, ...body } = prepareEarnDepositSchema.parse(input.body);
  if (externalId !== undefined && !("ownerAddress" in body.source))
    throw badRequest("externalId requires an ownerAddress");
  const actor = earnOperationActor(c);
  const { strategy } = await requireEarnStrategyForCaller(c, body.strategyId);
  const source = await resolveStrategySource(c, actor, body.source, "source.ownerAddress");
  if (!isAddress(body.amount.mint))
    throw invalidField(
      "amount.mint",
      "invalid_address",
      "amount.mint must be a Solana mint address"
    );
  assertFeePayer(body, source);
  return {
    kind: "earn.deposit",
    actor,
    externalId,
    intent: { kind: "earn.deposit", ...body },
    source,
    strategy,
  };
}

/** A position owns its strategy reference and source; withdrawals cannot swap either. */
export async function authorizeEarnWithdrawal(
  c: AppContext,
  input: AuthorizeInput
): Promise<AuthorizedEarnWithdrawal> {
  const body = prepareEarnWithdrawalSchema.parse(input.body);
  return authorizeStoredEarnWithdrawal(c, { kind: "earn.withdraw", ...body });
}

/**
 * Authorize a withdrawal intent. Refresh passes the one SDP stored: it was validated when it
 * was written, and a later revision may store keys a request can't send yet, so it is never
 * parsed again as a request.
 */
export async function authorizeStoredEarnWithdrawal(
  c: AppContext,
  intent: EarnWithdrawalIntent
): Promise<AuthorizedEarnWithdrawal> {
  const actor = earnOperationActor(c);
  let position: EarnPositionRow | null;
  let source: EarnStrategySource;
  if (intent.positionId.startsWith(DISCOVERED_EARN_POSITION_PREFIX)) {
    const selector = parseDiscoveredEarnPositionLocator(intent.positionId);
    if (selector === null) throw notFound("Earn position");
    const { strategy } = await requireEarnStrategyForCaller(c, selector.strategyId);
    // Delisted strategies retain their authoritative instrument metadata. No
    // browse curation or deposit admission belongs on this exit path.
    if (strategy.host_cluster !== currentClusterScope().cluster) throw notFound("Earn position");
    source = await resolveStrategySource(c, actor, selector.source, "positionId");
    position = discoveredEarnPositionRow(strategy, {
      source: selector.source,
      organizationId: actor.organizationId,
      projectId: actor.projectId,
      environment: actor.environment,
    });
  } else {
    position = await createPostgresEarnMovementsRepository(getDb(c.env)).getPositionById({
      organizationId: actor.organizationId,
      environment: actor.environment,
      positionId: intent.positionId,
    });
    if (position === null || position.kind !== "vault_direct") throw notFound("Earn position");
    if (position.custody_wallet_id !== null) {
      source = await resolveStrategyWallet(c, actor, position.custody_wallet_id);
    } else {
      if (position.project_id !== actor.projectId || position.owner_address === null)
        throw notFound("Earn position");
      source = await resolveStrategySource(
        c,
        actor,
        { ownerAddress: position.owner_address },
        "positionId"
      );
    }
  }
  if (position === null) throw notFound("Earn position");
  assertFeePayer(intent, source);
  return {
    kind: "earn.withdraw",
    actor,
    intent,
    source,
    position,
  };
}

/** Price only the final message, including any compact retry and its resolved signer seats. */
async function preparedTransactionAction(
  source: EarnStrategySource,
  built: WalletBuiltTransaction | PreparedQueuedStrategyTransaction,
  terms: OperationTerms,
  fee: VaultFeeMode | undefined,
  kind: "earn.strategy_transaction" | "earn.queued_transaction"
): Promise<PreparedOperationAction> {
  const { transaction, lastValidBlockHeight, feeMode, lookupTables } =
    "unsignedTransaction" in built
      ? {
          transaction: built.unsignedTransaction,
          lastValidBlockHeight: built.lastValidBlockHeight,
          feeMode: built.feeMode,
          lookupTables: built.build.lookupTables,
        }
      : {
          transaction: built.unsigned_transaction,
          lastValidBlockHeight: built.last_valid_block_height,
          feeMode: built.fee_mode,
          lookupTables: built.lookupTables,
        };
  const bytes = Uint8Array.from(getBase64Encoder().encode(transaction));
  if (source.wallet !== null) {
    terms.transactionSummary = custodyTransactionSummary({
      walletId: source.wallet.id,
      bytes,
      lookupTables,
      feeMode,
      providerExecuted: fee?.kind === "provider-executed",
      lastValidBlockHeight,
    });
  }
  // The provider sets compute pricing and can add instructions after approval.
  // Pricing SDP's input message would understate the wallet's liability.
  if (fee?.kind === "provider-executed") {
    terms.fees = null;
    return { nextAction: { type: "submit" }, terms, buildRef: { kind, id: built.id } };
  }
  const startedAt = Date.now();
  try {
    const { fee } = await getTransactionNetworkFee(
      createClusterRpc({ timeoutMs: 2_000 }),
      bytes,
      "confirmed"
    );
    terms.fees = [
      {
        kind: OPERATION_NETWORK_FEE_KIND[feeMode],
        mint: SOL_MINT,
        value: formatDecimalAmount(fee, SOL_DECIMALS),
      },
    ];
  } catch (error) {
    // Pricing is display-only. A missing quote must not close an otherwise executable exit.
    logVendorCallFailure("solana_rpc", "earn_review_network_fee", error, startedAt, {
      boundary: "call_site",
      cluster: currentClusterScope().cluster,
    });
  }
  return {
    nextAction:
      source.wallet === null
        ? {
            type: "sign_transaction",
            transaction,
            lastValidBlockHeight,
            expiresAt: null,
          }
        : { type: "submit" },
    terms,
    buildRef: { kind, id: built.id },
  };
}

function emptyTerms(): OperationTerms {
  return { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] };
}

function preparationContext(actor: EarnOperationActor) {
  return {
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    userId: actor.auth.userId,
    apiKeyId: actor.auth.apiKeyId,
  };
}

/** Applied when neither the caller nor the provider's policy names a deposit tolerance. */
const DEFAULT_DEPOSIT_SLIPPAGE_BPS = 50;

/**
 * Resolve fee payment for all Earn builders. SDP selects the payer for a
 * custody wallet. An owner can request sponsorship or name its own co-signer.
 */
async function strategySigning(
  c: AppContext,
  { actor, intent, source }: AuthorizedEarnPreparation,
  movement: MovementOf<"earn">,
  provider: EarnProviderId | undefined,
  swapLeg = false
): Promise<{
  custodyWalletId?: string;
  fee?: VaultFeeMode;
  feePayer?: string;
  allowedTransactionVersion: SdpTransactionVersion;
}> {
  // The caller's own wallets sign v0: no request can yet say they take v1. A custody wallet signs
  // through its provider, so SDP knows; the sponsor signs either. Earn still builds v0 wherever it
  // fits, and v1 only for a transaction too large for v0.
  if (source.wallet === null && !intent.sponsorFees)
    return { feePayer: intent.feePayer, allowedTransactionVersion: 0 };
  if (source.wallet === null && !(await isSponsorshipBudgetEnabled(c.env, actor)))
    throw badRequest("SDP sponsorship is disabled for this project");
  const custodyWalletId = source.wallet?.id;
  const allowedTransactionVersion =
    source.wallet === null ? 0 : custodyProviderMaxTransactionVersion(source.wallet.provider);
  const fee = await resolveVaultSponsorship(c.env, {
    movement,
    provider,
    swapLeg,
    owner: address(source.ownerAddress),
    ...preparationContext(actor),
    walletId: custodyWalletId ?? null,
    deadline: createVaultDeadline(),
  });
  if (source.wallet === null && fee.kind !== "sponsored")
    throw badRequest("SDP sponsorship is unavailable for this project or route");
  return { custodyWalletId, fee, allowedTransactionVersion };
}

async function prepareDepositAction(
  c: AppContext,
  resolved: AuthorizedEarnDeposit
): Promise<PreparedOperationAction> {
  const { actor, intent, source, strategy } = resolved;
  const context = preparationContext(actor);
  assertCustodyWalletExecutable(source);
  const provider = await assertVaultDepositAdmissible(c, strategy);
  const tokenMint = strategy.deposit_mints[0];
  if (tokenMint === undefined || strategy.share_mint === null)
    throw internalError("Strategy has no deposit asset identity");
  const swap = resolveDepositSwapRequest(intent.amount.mint, tokenMint, intent.slippageBps);
  if (swap === null) assertStrategyTokenAmount(intent.amount, "deposit");
  const policy = earnDepositSlippagePolicy(provider, actor.environment, strategy.host_cluster);
  const signing = await strategySigning(c, resolved, "earn.deposit", provider, swap !== null);
  const result = await buildWalletDepositTransaction(c.env, {
    ...context,
    provider,
    strategyId: strategy.id,
    providerReference: strategy.provider_reference,
    exposureFigures: strategy,
    ownerAddress: source.ownerAddress,
    tokenMint,
    shareMint: strategy.share_mint,
    // The raw catalogue name, never the display title: `name` is the stored
    // column (the saved title answers only as `display_name`), this label is
    // stored on the movement and claimed onto the position, and an archived
    // override must restore the provider's name, not freeze the display title.
    label: strategy.name,
    amount: intent.amount.value,
    slippageBps: intent.slippageBps ?? policy?.defaultToleranceBps ?? DEFAULT_DEPOSIT_SLIPPAGE_BPS,
    ...signing,
    swap: swap ?? undefined,
  });
  const terms = emptyTerms();
  terms.inputAmount = intent.amount;
  terms.description = "Deposit into the strategy";
  if (result.swap !== undefined) {
    terms.swap = {
      quotedOutput: { mint: tokenMint, value: result.swap.quotedAmount },
      depositAmount: { mint: tokenMint, value: result.built.amount_requested },
    };
  }
  if (result.quote?.providerFee !== undefined)
    terms.providerFee = { mint: tokenMint, value: result.quote.providerFee };
  if (result.quote !== undefined)
    terms.estimate = { mint: strategy.share_mint, value: result.quote.sharesOut };
  if (result.built.min_shares_out !== null)
    terms.minimum = { mint: strategy.share_mint, value: result.built.min_shares_out };
  return preparedTransactionAction(
    source,
    result.built,
    terms,
    signing.fee,
    "earn.strategy_transaction"
  );
}

type WithdrawalPosition = EarnPositionRow & {
  strategy_reference: string;
  token_mint: string;
  share_mint: string;
};

function requireWithdrawalPosition(position: EarnPositionRow): WithdrawalPosition {
  const reference = position.strategy_reference ?? position.vault_address;
  if (reference == null || position.token_mint === null || position.share_mint === null) {
    throw internalError("Withdrawal position has no strategy asset identity");
  }
  return {
    ...position,
    strategy_reference: reference,
    token_mint: position.token_mint,
    share_mint: position.share_mint,
  };
}

/** What a withdrawal redeems: shares, or a held intermediate token. */
interface WithdrawalAmounts {
  shares?: string;
  intermediate?: { mint: string; value: string };
  discovered: boolean;
}

async function readWithdrawalHolding(
  c: AppContext,
  source: EarnStrategySource,
  position: WithdrawalPosition
) {
  const deadline = createVaultDeadline();
  const client = resolveEarnExecutionClient(c.env, position.provider, deadline);
  if (client === null || !supportsVaultDirect(client))
    throw notImplemented(position.provider, "strategy positions");
  let holdings: EarnVaultPositionSnapshot[];
  try {
    holdings = await client.readVaultPositions(earnRuntime(c.env), {
      owner: source.ownerAddress,
      providerReferences: [position.strategy_reference],
    });
  } catch (cause) {
    rethrowVaultProviderFailure(cause);
  }
  const holding = holdings.find(
    (row) =>
      row.providerReference === position.strategy_reference && row.owner === source.ownerAddress
  );
  if (holding === undefined) throw badRequest("No redeemable strategy position was found");
  if (
    holding.tokenMint !== position.token_mint ||
    holding.shareMint !== position.share_mint ||
    holding.cluster !== currentClusterScope().cluster
  )
    throw badRequest("Live strategy asset identity changed");
  return holding;
}

type WithdrawalHolding = Awaited<ReturnType<typeof readWithdrawalHolding>>;

function requireHeldIntermediate(
  holding: WithdrawalHolding,
  amount: { mint: string; value: string }
) {
  if (holding.parIntermediate === undefined || holding.parIntermediate.mint !== amount.mint) {
    throw badRequest("Held strategy intermediate is unavailable");
  }
  if (compareDecimalAmounts(holding.parIntermediate.withdrawableAmount, amount.value) < 0)
    throw badRequest("Withdraw no more than the available intermediate balance.", {
      reason: EARN_PREPARATION_REFUSAL.withdrawalLimit,
    });
}

async function sharesForTokenWithdrawal(
  holding: WithdrawalHolding,
  position: WithdrawalPosition,
  amount: { mint: string; value: string }
): Promise<string> {
  if (holding.tokenValue === undefined || compareDecimalAmounts(holding.tokenValue, "0") <= 0)
    throw badRequest("Strategy token value is unavailable");
  return strategySharesForTokenAmount({
    shares: holding.shares,
    tokenValue: holding.tokenValue,
    tokenAmount: amount.value,
    shareDecimals: await strategyShareDecimals(position.share_mint),
  });
}

async function withdrawalAmounts(
  c: AppContext,
  resolved: AuthorizedEarnWithdrawal,
  position: WithdrawalPosition
): Promise<WithdrawalAmounts> {
  const { intent, source } = resolved;
  const { amount } = intent;
  if (amount.kind === "token") {
    if (amount.mint !== position.token_mint)
      throw invalidField(
        "amount.mint",
        "invalid_value",
        "Withdrawal amount must use the strategy's deposit token"
      );
    assertStrategyTokenAmount(amount, "withdraw");
  }
  const discovered = parseDiscoveredEarnPositionLocator(position.id) !== null;
  const amounts: WithdrawalAmounts = { discovered };
  if (amount.kind === "shares" && !discovered) {
    amounts.shares = amount.value;
  } else {
    const holding = await readWithdrawalHolding(c, source, position);
    if (amount.kind === "intermediate") {
      requireHeldIntermediate(holding, amount);
      amounts.intermediate = { mint: amount.mint, value: amount.value };
    } else if (amount.kind === "shares") {
      if (compareDecimalAmounts(amount.value, holding.shares) > 0)
        throw badRequest("Withdrawal exceeds the shares held. Withdraw less or choose all.", {
          reason: EARN_PREPARATION_REFUSAL.withdrawalLimit,
        });
      amounts.shares = amount.value;
    } else if (amount.kind === "token") {
      amounts.shares = await sharesForTokenWithdrawal(holding, position, amount);
    } else if (compareDecimalAmounts(holding.shares, "0") > 0) {
      amounts.shares = holding.shares;
    } else if (
      holding.parIntermediate !== undefined &&
      compareDecimalAmounts(holding.parIntermediate.withdrawableAmount, "0") > 0
    ) {
      const { mint, withdrawableAmount } = holding.parIntermediate;
      amounts.intermediate = { mint, value: withdrawableAmount };
    }
  }
  const redeemable = amounts.shares ?? amounts.intermediate?.value;
  if (redeemable === undefined || compareDecimalAmounts(redeemable, "0") <= 0)
    throw badRequest("No redeemable strategy balance was found");
  return amounts;
}

function withdrawalAdapterPosition(position: WithdrawalPosition, source: EarnStrategySource) {
  return {
    id: position.id,
    provider: position.provider,
    vaultAddress: position.strategy_reference,
    tokenMint: position.token_mint,
    shareMint: position.share_mint,
    ownerAddress: source.ownerAddress,
    custodyWalletId: source.wallet?.id,
  };
}

/** A withdrawal's requested payout swap: the stablecoin to pay in and its tolerance. */
interface PayoutSwapRequest {
  mint: string;
  slippageBps: number;
}

/**
 * Before a route is chosen, refuse a payout no route could pay: a deployment that doesn't
 * offer payout swaps, a mint outside the supported stablecoins, a cluster without swaps, or a
 * held intermediate redemption. Naming the deposit token, or nothing, is a plain withdrawal.
 */
function resolvePayoutSwapRequest(
  intent: AuthorizedEarnWithdrawal["intent"],
  position: WithdrawalPosition,
  offered: boolean
): PayoutSwapRequest | null {
  const { payoutMint, payoutSlippageBps } = intent;
  if (payoutMint === undefined) {
    if (payoutSlippageBps !== undefined)
      throw invalidField(
        "payoutSlippageBps",
        "invalid_value",
        "payoutSlippageBps requires payoutMint"
      );
    return null;
  }
  if (payoutMint === position.token_mint) return null;
  const supported = offered ? earnSwapSourceTokens(currentClusterScope().cluster) : [];
  if (
    !supported.some((token) => token.mint === payoutMint) ||
    intent.amount.kind === "intermediate"
  )
    throw payoutSwapUnavailable("unsupported", payoutMint, position.token_mint);
  return { mint: payoutMint, slippageBps: payoutSlippageBps ?? EARN_SWAP_DEFAULT_SLIPPAGE_BPS };
}

/**
 * Base units the payout swap leaves for the exit's own rounding. The swap spends a fixed
 * input sized to the exit's quote, so a vault that pays the quote (or a few units more, from
 * interest accrued after the quote) leaves at most dust behind. One that pays less fails the
 * transaction at its balance check instead of spending the owner's other deposit-token
 * balance (`buildWalletWithdrawalTransaction`).
 */
const PAYOUT_SWAP_ROUNDING_ATOMS = 10n;

/** The deposit-token amount a payout swap spends: the exit's quote, less a rounding allowance. */
export function payoutSwapInput(terms: OperationTerms, tokenMint: string): string | null {
  if (terms.estimate === null) return null;
  const { decimals } = requireEarnSwapMintMetadata(tokenMint, "deposit token");
  const atoms = parseTokenAmount(terms.estimate.value, decimals) - PAYOUT_SWAP_ROUNDING_ATOMS;
  return atoms > 0n ? formatDecimalAmount(atoms, decimals) : null;
}

/** Whether an option takes a withdrawal back, which only `/cancel` starts. */
function isCancellation(option: WithdrawalRouteRequest | null | undefined): boolean {
  return option != null && earnWithdrawalRouteOf(option)?.purpose === "recovery";
}

/**
 * Take back a withdrawal the provider still holds. The request itself decides what comes back,
 * so no balance is read and no exit is quoted.
 */
async function prepareCancelAction(
  c: AppContext,
  resolved: AuthorizedEarnWithdrawal,
  request: { id: string } | { reviewed: OperationReference | null }
): Promise<PreparedOperationAction> {
  const { source } = resolved;
  const target = {
    actor: preparationContext(resolved.actor),
    position: withdrawalAdapterPosition(requireWithdrawalPosition(resolved.position), source),
  };
  const requestId =
    "id" in request ? request.id : await reviewedCancelRequestId(c.env, target, request.reviewed);
  const signing = await strategySigning(
    c,
    resolved,
    "earn.queued_withdraw_cancel",
    findEarnProviderId(target.position.provider)
  );
  const { option, description, ...built } = await prepareQueuedStrategyCancel(c.env, {
    ...target,
    requestId,
    ...signing,
  });
  const returned = option.amount ?? null;
  const terms: OperationTerms = {
    ...emptyTerms(),
    inputAmount: returned,
    description,
    estimate: returned,
    minimum: option.minimum ?? null,
    options: [option],
    selectedOptionId: option.id,
  };
  return preparedTransactionAction(source, built, terms, signing.fee, "earn.queued_transaction");
}

async function prepareWithdrawalAction(
  c: AppContext,
  resolved: AuthorizedEarnWithdrawal,
  wanted?: WithdrawalRouteRequest
): Promise<PreparedOperationAction> {
  const { intent, source } = resolved;
  const position = requireWithdrawalPosition(resolved.position);
  const payout = resolvePayoutSwapRequest(intent, position, isEarnPayoutSwapConfigured(c.env));
  const amounts = await withdrawalAmounts(c, resolved, position);
  const { shares, intermediate } = amounts;
  const plan = await planStrategyWithdrawal(c.env, {
    position: withdrawalAdapterPosition(position, source),
    shares,
    intermediateAmount: intermediate?.value,
    slippageBps: intent.slippageBps,
  });
  // A refresh names the route it keeps or switches to; a new request may name one up front.
  const named = wanted ?? (intent.route === undefined ? undefined : { id: intent.route });
  const { choice: selected, options } = selectStrategyWithdrawal(plan, named);
  const terms = emptyTerms();
  terms.inputAmount =
    intermediate ?? (shares === undefined ? null : { mint: position.share_mint, value: shares });
  terms.options = options;
  if (payout !== null && earnWithdrawalRouteOf(selected.option)?.id !== "direct")
    throw payoutSwapUnavailable("delayed_route", payout.mint, position.token_mint);
  // Only this route's transaction is signable. Taking another one later prepares a new
  // version; bytes under an existing signature are never replaced.
  terms.selectedOptionId = selected.id;
  terms.description = selected.option.label;
  terms.estimate = selected.option.amount ?? null;
  terms.minimum = selected.option.minimum ?? null;
  if (selected.providerFee !== undefined)
    terms.providerFee = { mint: position.token_mint, value: selected.providerFee };
  if (selected.minimumRemainingShares !== undefined)
    terms.minimumRemainingShares = {
      mint: position.share_mint,
      value: selected.minimumRemainingShares,
    };
  try {
    return await buildSelectedWithdrawalAction(
      c,
      resolved,
      position,
      amounts,
      selected,
      terms,
      payout
    );
  } catch (cause) {
    // A shortfall is the instant route's vault only once the owner's shares were read live; an
    // owner who asked for more shares than they hold, or a delayed order, keeps its balance error.
    const sharesHeld = intent.amount.kind !== "shares";
    const tried = earnWithdrawalRouteOf(selected.option);
    if (
      !(cause instanceof WithdrawalTokenShortfall) ||
      tried?.purpose !== "exit" ||
      tried.settlement !== "instant" ||
      !sharesHeld
    )
      throw cause;
    throw instantRouteShort(cause, tried.id, options);
  }
}

/**
 * The instant route's build found the vault can't pay right now. Name it and the other open
 * routes, so the caller can take one; SDP never switches by itself.
 */
function instantRouteShort(
  shortfall: WithdrawalTokenShortfall,
  route: EarnWithdrawalExitRouteId,
  options: readonly OperationOption[]
): AppError {
  const details: EarnWithdrawalRouteUnavailable = {
    reason: EARN_WITHDRAWAL_ROUTE_UNAVAILABLE,
    route,
    routes: options.flatMap((option) => {
      const open = earnWithdrawalRouteOf(option);
      return open?.purpose === "exit" && open.id !== route ? [open.id] : [];
    }),
  };
  return badRequest(
    "The instant route can't pay this withdrawal right now: a token account in the transaction holds too few tokens.",
    { ...shortfall.details, ...details }
  );
}

async function buildSelectedWithdrawalAction(
  c: AppContext,
  resolved: AuthorizedEarnWithdrawal,
  position: WithdrawalPosition,
  amounts: WithdrawalAmounts,
  selected: PreparedStrategyWithdrawalChoice,
  terms: OperationTerms,
  payout: PayoutSwapRequest | null = null
): Promise<PreparedOperationAction> {
  const { source, actor } = resolved;
  const context = preparationContext(actor);
  const queuedPosition = withdrawalAdapterPosition(position, source);
  const { discovered, shares } = amounts;
  const provider = findEarnProviderId(position.provider);
  if (selected.kind === "queued") {
    if (selected.queued === undefined) throw internalError("Queued withdrawal terms are missing");
    const signing = await strategySigning(c, resolved, "earn.queued_withdraw_request", provider);
    const built = await prepareQueuedStrategyWithdrawal(c.env, {
      actor: context,
      position: queuedPosition,
      terms: selected.queued.terms,
      scale: selected.queued.scale,
      ...signing,
      discoveredStrategyId: discovered ? (position.strategy_id ?? undefined) : undefined,
    });
    if (built.build.quoted_assets !== null) {
      // The build can reprice the request after route selection.
      const amount = { mint: built.build.token_mint, value: built.build.quoted_assets };
      terms.estimate = amount;
      terms.options = terms.options.map((option) =>
        option.id === selected.id ? { ...option, amount } : option
      );
    }
    return preparedTransactionAction(source, built, terms, signing.fee, "earn.queued_transaction");
  }
  if (shares === undefined) throw internalError("Direct withdrawal has no share amount");
  const swapInput = payout === null ? null : payoutSwapInput(terms, position.token_mint);
  if (payout !== null && swapInput === null)
    throw payoutSwapUnavailable("no_route", payout.mint, position.token_mint);
  const signing = await strategySigning(c, resolved, "earn.withdraw", provider, payout !== null);
  const built = await buildWalletWithdrawalTransaction(c.env, {
    ...context,
    provider: position.provider,
    positionId: discovered ? null : position.id,
    strategyId: position.strategy_id ?? undefined,
    vaultAddress: position.strategy_reference,
    tokenMint: position.token_mint,
    shareMint: position.share_mint,
    ownerAddress: source.ownerAddress,
    // The raw stored label, never the display title: `label` is the stored
    // column (the saved title answers only as `display_label`), this label is
    // stored on the movement and can claim a discovered position, and an
    // archived override must restore it, not freeze the display title.
    label: position.label,
    shareAtaRentFunder: position.share_ata_rent_funder,
    shares,
    minAmountOut: terms.minimum?.value,
    ...signing,
    payoutSwap:
      payout === null || swapInput === null
        ? undefined
        : { mint: payout.mint, inputAmount: swapInput, slippageBps: payout.slippageBps },
  });
  if (built.payoutSwap !== undefined && payout !== null && swapInput !== null) {
    terms.payout = {
      swapInput: { mint: position.token_mint, value: swapInput },
      quotedOutput: { mint: payout.mint, value: built.payoutSwap.quotedAmount },
      minimumOutput: { mint: payout.mint, value: built.payoutSwap.minOutAmount },
    };
  }
  return preparedTransactionAction(source, built, terms, signing.fee, "earn.strategy_transaction");
}

/** Refresh's dispatcher over the build it replaces; never signs or broadcasts. */
export async function prepareEarnStrategyAction(
  c: AppContext,
  resolved: AuthorizedEarnPreparation,
  reviewed: OperationReference | null,
  wanted?: WithdrawalRouteRequest
): Promise<PreparedOperationAction> {
  switch (resolved.kind) {
    case "earn.deposit":
      return prepareDepositAction(c, resolved);
    case "earn.withdraw":
      return isCancellation(wanted)
        ? prepareCancelAction(c, resolved, { reviewed })
        : prepareWithdrawalAction(c, resolved, wanted);
    default:
      return assertNever(resolved);
  }
}

/** The row can trail its movement, so answer with the `GET` view. */
function earnOperationAnswer(
  c: AppContext,
  actor: EarnOperationActor,
  record: OperationRecord
): RecordAnswer {
  // `/cancel` answers 200 only with the operation it was asked about, so a new one stays 202.
  const status = isCancellation(preparedWithdrawalOption(record.operation)) ? 202 : 200;
  return {
    fingerprint: record.fingerprint,
    respond: async () =>
      operationSuccess(
        c,
        { operation: await projectEarnOperation(c.env, actor, record.operation) },
        status
      ),
  };
}

async function findEarnOperationAnswer(
  c: AppContext,
  actor: EarnOperationActor,
  kind: OperationIntent["kind"],
  recordKey: string
): Promise<RecordAnswer | null> {
  const record = await createOperationsService(c.env).repository.findByRequest(
    actor,
    kind,
    recordKey
  );
  return record === null ? null : earnOperationAnswer(c, actor, record);
}

export function findEarnPreparationReplay(
  c: AppContext,
  { authorized }: MovementStepInput<AuthorizedEarnPreparation>,
  recordKey: string
): Promise<RecordAnswer | null> {
  return findEarnOperationAnswer(c, authorized.actor, authorized.kind, recordKey);
}

/** A cancellation is a withdrawal operation of its own, found by the key that asked for it. */
export function findEarnCancelReplay(
  c: AppContext,
  recordKey: string
): Promise<RecordAnswer | null> {
  return findEarnOperationAnswer(c, earnOperationActor(c), "earn.withdraw", recordKey);
}

interface EarnIdempotencyClaim {
  recordKey: string;
  fingerprint: string;
}

function requireIdempotencyClaim(c: AppContext): EarnIdempotencyClaim {
  const recordKey = getIdempotencyRecordKey(c);
  const fingerprint = getIdempotencyFingerprint(c);
  if (recordKey === undefined || fingerprint === undefined)
    throw internalError("Earn preparation requires an idempotency claim");
  return { recordKey, fingerprint };
}

async function recordPreparedOperation(
  c: AppContext,
  resolved: AuthorizedEarnPreparation,
  claim: EarnIdempotencyClaim,
  prepared: PreparedOperationAction
): Promise<Response> {
  const result = await createOperationsService(c.env).prepare(resolved.actor, {
    intent: resolved.intent,
    source: resolved.source.source,
    externalId: resolved.kind === "earn.deposit" ? resolved.externalId : undefined,
    requestKey: claim.recordKey,
    fingerprint: claim.fingerprint,
    prepared,
  });
  switch (result.kind) {
    case "created":
      markIdempotencyCommitted(c);
      return operationSuccess(c, { operation: result.operation }, 202);
    // Lost the insert race to a same-key request.
    case "replayed":
      return answerFromRecord(c, earnOperationAnswer(c, resolved.actor, result.record));
    default:
      return assertNever(result);
  }
}

export async function prepareEarnDeposit(c: AppContext): Promise<Response> {
  const resolved = getAuthorized<AuthorizedEarnDeposit>(c);
  const claim = requireIdempotencyClaim(c);
  const service = createOperationsService(c.env);
  if (
    resolved.externalId !== undefined &&
    (await conflictsWithCustomerReference(
      getDb(c.env),
      resolved.actor,
      resolved.source.ownerAddress,
      resolved.externalId
    ))
  ) {
    const answer = await findEarnOperationAnswer(c, resolved.actor, resolved.kind, claim.recordKey);
    if (answer !== null) return answerFromRecord(c, answer);
    throw conflict("This wallet already has a different externalId");
  }
  if (await service.partnerDepositWouldBlock(resolved.actor, resolved.intent)) {
    // A same-key row may have landed after the replay step looked.
    const answer = await findEarnOperationAnswer(c, resolved.actor, resolved.kind, claim.recordKey);
    if (answer !== null) return answerFromRecord(c, answer);
    throw partnerDepositLimitExceeded();
  }
  return recordPreparedOperation(c, resolved, claim, await prepareDepositAction(c, resolved));
}

export async function prepareEarnWithdrawal(c: AppContext): Promise<Response> {
  const resolved = getAuthorized<AuthorizedEarnWithdrawal>(c);
  const claim = requireIdempotencyClaim(c);
  // Older dashboard tabs also sent an unnamed full withdrawal for “Get shares
  // back”. Only a tab with a separate Cancel action can disambiguate that intent.
  if (
    resolved.actor.auth.authType === "clerk" &&
    resolved.intent.amount.kind === "all" &&
    resolved.intent.route === undefined &&
    !operationFeatures(c.req.header(OPERATION_FEATURES_HEADER)).includes(
      OPERATION_FEATURES.withdrawalCancellation
    )
  )
    throw conflict("Reload the dashboard before withdrawing or cancelling a withdrawal.");
  return recordPreparedOperation(c, resolved, claim, await prepareWithdrawalAction(c, resolved));
}

/**
 * Cancelling a withdrawal the provider holds takes a transaction of its own, so the caller gets a
 * new operation to review and submit. The withdrawal ends cancelled once that one lands.
 */
export async function prepareEarnWithdrawalCancel(
  c: AppContext,
  resolved: AuthorizedEarnWithdrawal,
  requestId: string
): Promise<Response> {
  const claim = requireIdempotencyClaim(c);
  const prepared = await prepareCancelAction(c, resolved, { id: requestId });
  return recordPreparedOperation(c, resolved, claim, prepared);
}
