import {
  supportsVaultParRedemption,
  supportsVaultProviderOrderWithdraw,
  supportsVaultQueuedWithdraw,
  supportsVaultWithdraw,
  supportsVaultWithdrawQuote,
} from "@sdp/earn/capabilities";
import type {
  EarnRuntimeContext,
  EarnVaultDepositQuoteIssue,
  EarnVaultParRedemptionProvider,
  EarnVaultProvider,
  EarnVaultQueuedWithdrawalRequestLookup,
  EarnVaultQueuedWithdrawalTerms,
  EarnVaultQueuedWithdrawProvider,
  EarnVaultTransactionPlan,
  EarnVaultWithdrawalOptions,
  EarnVaultWithdrawProvider,
} from "@sdp/earn/types";
import { currentClusterScope } from "@sdp/rpc/scope";
import { compareDecimalAmounts } from "@sdp/solana/amount";
import type { OperationTerms } from "@sdp/types/operations";
import { earnWithdrawSlippageFloor } from "@sdp/types/provider-access";
import { getDb } from "@/db/client";
import {
  createPostgresEarnVaultWithdrawalRequestsRepository,
  type EarnVaultWithdrawalRequestRow,
  type EarnWalletWithdrawalRequestTransactionRow,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { badRequest, conflict, internalError, notFound } from "@/lib/errors";
import { describeError, logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";
import { isEarnDirectWithdrawalConfigured, resolveEarnExecutionClient } from "./execution-registry";
import { earnRuntime } from "./runtime";
import { strategyOutputFloor } from "./strategy-terms";
import {
  readExpiredStrategyWithdrawalRecoveries,
  StrategyWithdrawalRecoveryDeferredError,
} from "./strategy-withdrawal-recovery.service";
import { createVaultDeadline } from "./vault-deadline";
import {
  type AsyncWithdrawalTermsInput,
  buildCurrentRedemptionRelease,
  buildWalletQueuedWithdrawalRecovery,
  buildWalletQueuedWithdrawalRequest,
  type ParRedemptionTermsInput,
  type QueuedWithdrawalActor,
  type QueuedWithdrawalPosition,
  submitWalletQueuedWithdrawalAction,
  type WalletQueuedWithdrawalBuiltTransaction,
} from "./vault-queued-withdraw.service";
import {
  classifyWithdrawalRouteFailure,
  rethrowVaultProviderFailure,
  VaultRouteRefusedError,
  vaultProviderErrorCode,
} from "./vault-refusals";
import type { VaultFeeMode } from "./vault-sponsorship";

export interface PreparedStrategyWithdrawalChoice {
  id: string;
  kind: "direct" | "queued" | "recovery";
  option: OperationTerms["options"][number];
  terms?: AsyncWithdrawalTermsInput;
  recovery?: EarnVaultWithdrawalRequestRow;
  /** Reuse only the live proof from this call's choice planning. Never store it. */
  recoveryProof?: EarnVaultQueuedWithdrawalRequestLookup;
  /** The owner authorizes the current request at execution, including replacements. */
  currentRedemptionRelease?: {
    request: EarnVaultWithdrawalRequestRow;
    plan: EarnVaultTransactionPlan;
  };
}

export interface PreparedStrategyWithdrawalChoices {
  options: OperationTerms["options"];
  choices: PreparedStrategyWithdrawalChoice[];
}

function requireWithdrawalQuantity(input: {
  shares?: string;
  intermediateAmount?: string;
  recovery?: { actor: QueuedWithdrawalActor };
}): void {
  if (
    (input.shares !== undefined && input.intermediateAmount !== undefined) ||
    (input.shares === undefined &&
      input.intermediateAmount === undefined &&
      input.recovery === undefined)
  )
    throw badRequest("Choose strategy shares, held intermediate or tracked recovery");
}

async function prepareRecoveryChoices(
  env: Env,
  input: { position: QueuedWithdrawalPosition; recovery?: { actor: QueuedWithdrawalActor } },
  client: Parameters<typeof readExpiredStrategyWithdrawalRecoveries>[2]
): Promise<{
  choices: PreparedStrategyWithdrawalChoice[];
  deferred: StrategyWithdrawalRecoveryDeferredError | null;
}> {
  if (input.recovery === undefined) return { choices: [], deferred: null };
  let recoveries: Awaited<ReturnType<typeof readExpiredStrategyWithdrawalRecoveries>>;
  try {
    recoveries = await readExpiredStrategyWithdrawalRecoveries(
      env,
      { actor: input.recovery.actor, position: input.position },
      client
    );
  } catch (error) {
    if (error instanceof StrategyWithdrawalRecoveryDeferredError)
      return { choices: [], deferred: error };
    // Like a pending release, a recorded escrow SDP can't read fails closed.
    rethrowVaultProviderFailure(error);
  }
  const choices = recoveries.map<PreparedStrategyWithdrawalChoice>(({ request, proof }) => {
    const id = `recover_expired_escrow:${request.id}`;
    return {
      id,
      kind: "recovery",
      recovery: request,
      recoveryProof: proof,
      option: {
        id,
        label: "Recover expired escrowed shares",
        settlement: "instant",
        estimatedSeconds: null,
        mechanism: "recover_expired_escrow",
        amount: { mint: request.share_mint, value: request.shares },
        minimum: { mint: request.share_mint, value: request.shares },
      },
    };
  });
  return { choices, deferred: null };
}

/** Read one known owner request and reuse the builder's live validation once. */
async function prepareCurrentRedemptionReleaseChoice(
  env: Env,
  input: { position: QueuedWithdrawalPosition; recovery?: { actor: QueuedWithdrawalActor } },
  client: EarnVaultParRedemptionProvider | null
): Promise<PreparedStrategyWithdrawalChoice[]> {
  if (input.recovery === undefined || client === null) return [];
  const {
    position,
    recovery: { actor },
  } = input;
  const request = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).findCurrentRedemptionRequest({
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    environment: currentClusterScope().environment,
    positionId: position.id,
    ownerAddress: position.ownerAddress,
    custodyWalletId: position.custodyWalletId ?? null,
  });
  if (request === null) return [];
  if (
    request.provider !== position.provider ||
    request.vault_address !== position.vaultAddress ||
    request.token_mint !== position.tokenMint ||
    request.share_mint !== position.shareMint
  )
    throw conflict("Pending redemption does not match the withdrawal strategy");
  let plan: EarnVaultTransactionPlan;
  try {
    plan = await client.buildParRedemptionCancel(earnRuntime(env), {
      providerReference: position.vaultAddress,
      owner: position.ownerAddress,
      requestAddress: request.request_address,
    });
  } catch (error) {
    // A known request may already have closed. Read failures still fail closed.
    if (vaultProviderErrorCode(error) === "REDEMPTION_REFUSED") return [];
    rethrowVaultProviderFailure(error);
  }
  const id = "release_current_redemption";
  return [
    {
      id,
      kind: "recovery",
      currentRedemptionRelease: { request, plan },
      option: {
        id,
        label: "Release current pending redemption",
        settlement: "instant",
        estimatedSeconds: null,
        mechanism: id,
        minimum: null,
      },
    },
  ];
}

/** The par redemption a withdrawal asks for, when it meets the provider's minimum. */
function parRedemptionTerms(
  input: { shares?: string; intermediateAmount?: string },
  par: { minimumIntermediateAmount: string; minimumShares: string | null }
): ParRedemptionTermsInput | null {
  if (input.intermediateAmount !== undefined)
    return compareDecimalAmounts(input.intermediateAmount, par.minimumIntermediateAmount) >= 0
      ? { mechanism: "operator_redemption", intermediateAmount: input.intermediateAmount }
      : null;
  if (
    input.shares !== undefined &&
    par.minimumShares !== null &&
    compareDecimalAmounts(input.shares, par.minimumShares) >= 0
  )
    return { mechanism: "operator_redemption", shares: input.shares };
  return null;
}

type WithdrawalOption = OperationTerms["options"][number];

/**
 * Every withdrawal option id starts with the route it prepares, then any `:`-separated
 * terms. An exit pays out; a consent route gives held assets back instead.
 */
const WITHDRAWAL_ROUTES = {
  direct: "exit",
  operator_redemption: "exit",
  solver_queue: "exit",
  recover_expired_escrow: "consent",
  release_current_redemption: "consent",
} as const satisfies Record<string, "exit" | "consent">;
type WithdrawalRoute = keyof typeof WITHDRAWAL_ROUTES;

/** The route a reviewed option id names. */
function withdrawalRouteOf(optionId: string): WithdrawalRoute {
  const [prefix] = optionId.split(":", 1);
  if (prefix === undefined || !Object.hasOwn(WITHDRAWAL_ROUTES, prefix))
    throw badRequest("Choose one of the reviewed withdrawal options");
  // SAFETY: `Object.hasOwn` just proved the prefix is a key of the route table.
  return prefix as WithdrawalRoute;
}

/**
 * Whether a reviewed option recovers or releases held assets rather than paying out.
 *
 * @param optionId - An option id from a withdrawal's `terms.options`.
 * @return True for an expired-escrow recovery or a pending-redemption release.
 * @throws A 400 when the id names no withdrawal route.
 */
export function isConsentWithdrawalOption(optionId: string): boolean {
  return WITHDRAWAL_ROUTES[withdrawalRouteOf(optionId)] === "consent";
}

/**
 * The provider's client again under a fresh deadline, so a route SDP reaches late still
 * gets a full read budget. The plan already proved the capability on the same provider.
 */
function routeClient<T extends EarnVaultProvider>(
  env: Env,
  provider: string,
  capable: (client: EarnVaultProvider) => client is T
): T {
  const client = resolveEarnExecutionClient(env, provider, createVaultDeadline());
  if (client === null || !capable(client))
    throw internalError(`The ${provider} client lost a withdrawal capability mid-plan`);
  return client;
}

/** What a withdrawal takes out, and whose recorded obligations it may recover. */
export interface StrategyWithdrawalInput {
  position: QueuedWithdrawalPosition;
  shares?: string;
  intermediateAmount?: string;
  slippageBps?: number;
  recovery?: { actor: QueuedWithdrawalActor };
  /** The reviewed option a refresh keeps or a selection names. The plan then holds that route alone. */
  optionId?: string;
}

/** What quoting an exit found: its reviewed choice, or the refusal that closes it. */
export type StrategyWithdrawalQuote =
  | { choice: PreparedStrategyWithdrawalChoice }
  | { refusal: VaultRouteRefusedError };

/** One exit route, read and quoted only when SDP reaches it. */
export interface StrategyWithdrawalExit {
  readonly provider: string;
  readonly route: WithdrawalRoute;
  /** Logs a closed route before answering it; any failure but a refusal throws. */
  quote(): Promise<StrategyWithdrawalQuote>;
}

/** One log line per exit SDP moves past, so a slower payout is never a silent fallback. */
export const EARN_WITHDRAWAL_EXIT_PASSED_OVER_EVENT = "sdp_api_earn_withdrawal_exit_passed_over";

/**
 * Records an exit SDP moved past and why: closed when quoted, refused when built, or
 * left out beside a recovery after a failure nothing explains (a warning).
 *
 * @param exit - The exit's provider and route.
 * @param stage - Where SDP moved past it.
 * @param cause - The refusal, whose sentence the caller would read, or the unexplained
 *   failure, logged by name and code only.
 */
export function logPassedOverWithdrawalExit(
  exit: Pick<StrategyWithdrawalExit, "provider" | "route">,
  stage: "quote" | "build" | "beside_consent",
  cause: unknown
): void {
  logEvent(stage === "beside_consent" ? "warn" : "info", {
    event: EARN_WITHDRAWAL_EXIT_PASSED_OVER_EVENT,
    provider: exit.provider,
    route: exit.route,
    stage,
    reason: cause instanceof VaultRouteRefusedError ? cause.message : undefined,
    ...describeError(cause),
  });
}

/** A route its provider reports closed, refused with the provider's own first reason. */
function closedRoute(issues: readonly EarnVaultDepositQuoteIssue[]): VaultRouteRefusedError {
  return new VaultRouteRefusedError(issues[0]?.message ?? "This withdrawal route is closed");
}

/** What a withdrawal can become, in the order SDP tries it. */
export interface StrategyWithdrawalPlan {
  /** Recovery and release choices. They change what the owner gets back, so SDP never picks one. */
  readonly consent: readonly PreparedStrategyWithdrawalChoice[];
  /** Exit routes, every instant one before any delayed one. */
  readonly exits: readonly StrategyWithdrawalExit[];
  /**
   * Answer a withdrawal no route survived: a deferred recovery's retryable 503, then the
   * first route refusal (a refused queue read leads), then the no-route 400.
   *
   * @param refusals - Route refusals from quotes and builds, in the order their routes were tried.
   * @throws Always.
   */
  refuse(refusals: readonly VaultRouteRefusedError[]): never;
}

/** The provider's own exit: an instant redemption, or an order the provider pays out later. */
async function quoteDirectExit(
  client: EarnVaultWithdrawProvider,
  runtime: EarnRuntimeContext,
  input: StrategyWithdrawalInput,
  shares: string
): Promise<PreparedStrategyWithdrawalChoice> {
  const quote = supportsVaultWithdrawQuote(client)
    ? await client.quoteVaultWithdrawal(runtime, {
        providerReference: input.position.vaultAddress,
        shares,
      })
    : null;
  if (quote !== null && quote.blockingIssues.length > 0) throw closedRoute(quote.blockingIssues);
  const providerOrder = supportsVaultProviderOrderWithdraw(client);
  const option: WithdrawalOption = {
    id: "direct",
    label: providerOrder ? "Provider redemption order" : "Instant withdrawal",
    settlement: providerOrder ? "delayed" : "instant",
    estimatedSeconds: null,
    mechanism: providerOrder ? "provider_order" : "direct",
  };
  if (quote !== null) {
    const policy = earnWithdrawSlippageFloor(input.position.provider);
    option.amount = { mint: input.position.tokenMint, value: quote.assetsOut };
    option.minimum =
      policy === null
        ? null
        : {
            mint: input.position.tokenMint,
            value: strategyOutputFloor(
              quote.assetsOut,
              quote.assetDecimals,
              input.slippageBps ?? policy.defaultToleranceBps
            ),
          };
  }
  return { id: "direct", kind: "direct", option };
}

/** A queue's fill window as a label reads it: whole days, hours or minutes. */
function fillWindowLabel(seconds: number): string {
  for (const [unit, size] of [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ] as const)
    if (seconds >= size && seconds % size === 0) return `${seconds / size}-${unit}`;
  return `${seconds}-second`;
}

/** The solver queue at the vault's lowest discount and shortest deadline. */
async function quoteSolverQueueExit(
  client: EarnVaultQueuedWithdrawProvider,
  runtime: EarnRuntimeContext,
  input: StrategyWithdrawalInput,
  shares: string,
  queueAsset: EarnVaultQueuedWithdrawalTerms
): Promise<PreparedStrategyWithdrawalChoice> {
  const terms: AsyncWithdrawalTermsInput = {
    mechanism: "solver_queue",
    shares,
    discountBps: queueAsset.minimumDiscountBps,
    deadlineSeconds: queueAsset.minimumSecondsToDeadline,
  };
  const quote = await client.quoteQueuedWithdrawal(runtime, {
    providerReference: input.position.vaultAddress,
    shares,
    discountBps: terms.discountBps,
    deadlineSeconds: terms.deadlineSeconds,
  });
  if (quote.assetMint !== input.position.tokenMint)
    throw new VaultRouteRefusedError("The withdrawal queue pays a different token");
  if (quote.blockingIssues.length > 0) throw closedRoute(quote.blockingIssues);
  const id = `solver_queue:${terms.discountBps}:${terms.deadlineSeconds}`;
  return {
    id,
    kind: "queued",
    terms,
    option: {
      id,
      label: `Queued withdrawal (${terms.discountBps} bps discount, ${fillWindowLabel(terms.deadlineSeconds)} window)`,
      settlement: "delayed",
      estimatedSeconds: null,
      mechanism: "solver_queue",
      amount: { mint: quote.assetMint, value: quote.assets },
      minimum: null,
    },
  };
}

/** The operator's redemption at par, read for its live minimums first. */
async function quoteParRedemptionExit(
  client: EarnVaultParRedemptionProvider,
  runtime: EarnRuntimeContext,
  input: StrategyWithdrawalInput
): Promise<PreparedStrategyWithdrawalChoice> {
  const reference = { providerReference: input.position.vaultAddress };
  const par = await client.getParRedemptionOptions(runtime, reference);
  const paysOtherToken = new VaultRouteRefusedError("Operator redemption pays a different token");
  if (par.assetMint !== input.position.tokenMint) throw paysOtherToken;
  const terms = parRedemptionTerms(input, par);
  if (terms === null)
    throw new VaultRouteRefusedError("Operator redemption doesn't take this amount");
  const quote = await client.quoteParRedemption(
    runtime,
    terms.intermediateAmount === undefined
      ? { ...reference, shares: terms.shares }
      : { ...reference, intermediateAmount: terms.intermediateAmount }
  );
  if (
    quote.assetMint !== input.position.tokenMint ||
    quote.intermediateMint !== par.intermediateMint
  )
    throw paysOtherToken;
  if (quote.blockingIssues.length > 0) throw closedRoute(quote.blockingIssues);
  const id = "operator_redemption";
  return {
    id,
    kind: "queued",
    terms,
    option: {
      id,
      label: "Operator redemption at par",
      settlement: "delayed",
      estimatedSeconds: null,
      mechanism: "operator_redemption",
      amount: { mint: quote.assetMint, value: quote.assets },
      minimum: null,
    },
  };
}

/**
 * Reads the queue's terms when the withdrawal may need them. Veda answers whether its
 * instant exit is open in the same read.
 */
async function readWithdrawalQueue(
  queueClient: EarnVaultQueuedWithdrawProvider | null,
  runtime: EarnRuntimeContext,
  input: StrategyWithdrawalInput,
  wanted: boolean
): Promise<{ queue: EarnVaultWithdrawalOptions | null; failure: { cause: unknown } | null }> {
  if (input.shares === undefined || queueClient === null || !wanted)
    return { queue: null, failure: null };
  try {
    const queue = await queueClient.getWithdrawalOptions(runtime, {
      providerReference: input.position.vaultAddress,
    });
    return { queue, failure: null };
  } catch (cause) {
    return { queue: null, failure: { cause } };
  }
}

/**
 * What a failed queue read means, once the consent choices are known. The queue-capable
 * routes all start from this read: an outage answers 503 even beside a recovery, so a
 * retry can offer the exit too, and an unexplained failure stops the withdrawal unless a
 * recovery or release can still be offered on its own. Either way it's logged under the
 * queue, whose read it is.
 *
 * @return The refusal that closed the queue's routes, for the plan's answer.
 */
function settleQueueReadFailure(
  cause: unknown,
  provider: string,
  consentOffered: boolean
): VaultRouteRefusedError | undefined {
  const failure = classifyWithdrawalRouteFailure(cause);
  if (failure.outcome === "retry" || (failure.outcome === "stop" && !consentOffered))
    rethrowVaultProviderFailure(cause);
  const queueRoute = { provider, route: "solver_queue" as const };
  if (failure.outcome === "next") {
    logPassedOverWithdrawalExit(queueRoute, "quote", failure.refusal);
    return failure.refusal;
  }
  logPassedOverWithdrawalExit(queueRoute, "beside_consent", cause);
  return undefined;
}

/**
 * Plan a withdrawal's routes without building any. The reads every route depends on run
 * now. Each exit quotes only when SDP reaches it, so a withdrawal that leaves instantly
 * never quotes the queue. A delayed route never promises a payout time.
 *
 * @param env - The API environment.
 * @param input - What to withdraw, and the reviewed option a refresh keeps, if any.
 * @return The consent choices, the exit routes in the order SDP tries them, and the refusal.
 * @throws A 400 for a strategy without a withdrawal adapter or an unknown option, and any
 *   recorded obligation SDP can't read, which fails closed.
 */
export async function planStrategyWithdrawal(
  env: Env,
  input: StrategyWithdrawalInput
): Promise<StrategyWithdrawalPlan> {
  requireWithdrawalQuantity(input);
  const client = resolveEarnExecutionClient(env, input.position.provider, createVaultDeadline());
  if (client === null) throw badRequest("This strategy has no supported withdrawal adapter");
  const runtime = earnRuntime(env);
  const queueClient = supportsVaultQueuedWithdraw(client) ? client : null;
  const parClient = supportsVaultParRedemption(client) ? client : null;
  const named = input.optionId === undefined ? null : withdrawalRouteOf(input.optionId);
  const wants = (route: WithdrawalRoute) => named === null || named === route;
  const { shares } = input;
  const { queue, failure: queueFailure } = await readWithdrawalQueue(
    queueClient,
    runtime,
    input,
    wants("direct") || wants("solver_queue")
  );
  const [escrowRecoveries, currentRedemptionReleases] = await Promise.all([
    wants("recover_expired_escrow")
      ? prepareRecoveryChoices(env, input, queueClient)
      : { choices: [], deferred: null },
    wants("release_current_redemption")
      ? prepareCurrentRedemptionReleaseChoice(env, input, parClient)
      : [],
  ]);
  const consent = [...escrowRecoveries.choices, ...currentRedemptionReleases];
  const queueRefusal =
    queueFailure === null
      ? undefined
      : settleQueueReadFailure(queueFailure.cause, input.position.provider, consent.length > 0);
  // Each route quotes through its own client and deadline when reached, never the plan's.
  // Only a refusal closes a route; every other failure answers as the classifier says.
  const exit = (
    route: WithdrawalRoute,
    quote: () => Promise<PreparedStrategyWithdrawalChoice>
  ): StrategyWithdrawalExit => {
    const planned: StrategyWithdrawalExit = {
      provider: input.position.provider,
      route,
      async quote() {
        try {
          return { choice: await quote() };
        } catch (cause) {
          const failure = classifyWithdrawalRouteFailure(cause);
          if (failure.outcome !== "next") rethrowVaultProviderFailure(cause);
          logPassedOverWithdrawalExit(planned, "quote", failure.refusal);
          return { refusal: failure.refusal };
        }
      },
    };
    return planned;
  };
  const instant: StrategyWithdrawalExit[] = [];
  const delayed: StrategyWithdrawalExit[] = [];
  if (
    shares !== undefined &&
    wants("direct") &&
    isEarnDirectWithdrawalConfigured(env, input.position.provider) &&
    supportsVaultWithdraw(client) &&
    (queueClient === null || queue?.instant || supportsVaultProviderOrderWithdraw(client))
  ) {
    const direct = exit("direct", () =>
      quoteDirectExit(
        routeClient(env, input.position.provider, supportsVaultWithdraw),
        runtime,
        input,
        shares
      )
    );
    if (supportsVaultProviderOrderWithdraw(client)) delayed.push(direct);
    else instant.push(direct);
  }
  if (
    parClient !== null &&
    wants("operator_redemption") &&
    (shares !== undefined || input.intermediateAmount !== undefined)
  )
    delayed.push(
      exit("operator_redemption", () =>
        quoteParRedemptionExit(
          routeClient(env, input.position.provider, supportsVaultParRedemption),
          runtime,
          input
        )
      )
    );
  const queueAsset = queue?.queueAsset;
  if (
    shares !== undefined &&
    wants("solver_queue") &&
    queueClient !== null &&
    queue?.queued &&
    queueAsset?.allowWithdrawals &&
    compareDecimalAmounts(shares, queueAsset.minimumShares) >= 0
  )
    delayed.push(
      exit("solver_queue", () =>
        quoteSolverQueueExit(
          routeClient(env, input.position.provider, supportsVaultQueuedWithdraw),
          runtime,
          input,
          shares,
          queueAsset
        )
      )
    );
  return {
    consent,
    exits: [...instant, ...delayed],
    refuse(refusals) {
      if (escrowRecoveries.deferred !== null) throw escrowRecoveries.deferred;
      const [refused] = queueRefusal === undefined ? refusals : [queueRefusal, ...refusals];
      if (refused !== undefined) throw refused;
      throw badRequest("No supported withdrawal route is currently available");
    },
  };
}

/**
 * What the caller reviews: every consent choice, plus the first exit route that quotes. A
 * plan narrowed to a reviewed option lists that option alone.
 *
 * @param plan - The withdrawal's plan.
 * @return The choices and their options, sorted by id.
 * @throws The plan's refusal when nothing survives.
 */
export async function listStrategyWithdrawalChoices(
  plan: StrategyWithdrawalPlan
): Promise<PreparedStrategyWithdrawalChoices> {
  const choices = [...plan.consent];
  const refusals: VaultRouteRefusedError[] = [];
  for (const exit of plan.exits) {
    let quoted: StrategyWithdrawalQuote;
    try {
      // Sequential on purpose: a later route is quoted only when an earlier one is closed.
      quoted = await exit.quote();
    } catch (cause) {
      // A broken exit never hides the recovery or release beside it. An outage still
      // answers 503, so a retry can offer the exit as well.
      if (plan.consent.length === 0 || classifyWithdrawalRouteFailure(cause).outcome === "retry")
        throw cause;
      logPassedOverWithdrawalExit(exit, "beside_consent", cause);
      break;
    }
    if ("refusal" in quoted) {
      refusals.push(quoted.refusal);
      continue;
    }
    choices.push(quoted.choice);
    break;
  }
  if (choices.length === 0) plan.refuse(refusals);
  choices.sort((left, right) => left.id.localeCompare(right.id));
  return { choices, options: choices.map((choice) => choice.option) };
}

/** The reviewed option a refresh keeps or a selection names, as freshly quoted. */
export function selectStrategyWithdrawalChoice(
  prepared: PreparedStrategyWithdrawalChoices,
  optionId: string
): PreparedStrategyWithdrawalChoice {
  const selected = prepared.choices.find((choice) => choice.id === optionId);
  if (selected === undefined) throw badRequest("Choose one of the reviewed withdrawal options");
  return selected;
}

/** One unsigned approval target for either custody or an owner. */
export interface PreparedQueuedStrategyTransaction {
  id: string;
  unsignedTransaction: string;
  lastValidBlockHeight: string;
  ownerAddress: string;
  custodyWalletId: string | null;
  feeMode: "wallet" | "partner" | "sponsored";
  feePayer: string | null;
  action: "request" | "cancel";
  build: WalletQueuedWithdrawalBuiltTransaction;
}

interface QueuedStrategyPreparation {
  actor: QueuedWithdrawalActor;
  position: QueuedWithdrawalPosition;
  custodyWalletId?: string;
  fee?: VaultFeeMode;
  feePayer?: string;
  /** Only authorized live-discovered holdings use an unclaimed build. */
  discoveredStrategyId?: string;
}

/** Adapter capabilities only; no provider admission gate applies to an exit. */
export function supportedQueuedStrategyMechanisms(env: Env, provider: string) {
  const client = resolveEarnExecutionClient(env, provider, createVaultDeadline());
  return {
    solverQueue: client !== null && supportsVaultQueuedWithdraw(client),
    operatorRedemption: client !== null && supportsVaultParRedemption(client),
  };
}

function requirePreparationSource(input: QueuedStrategyPreparation): void {
  if ((input.position.custodyWalletId ?? null) !== (input.custodyWalletId ?? null)) {
    throw conflict("Queued strategy source does not match the authorized position");
  }
  if (input.custodyWalletId !== undefined && input.feePayer !== undefined) {
    throw conflict("A custody withdrawal uses its configured fee payer");
  }
  if (input.custodyWalletId === undefined && input.fee?.kind === "sponsored") {
    throw conflict("An owner has no SDP custody sponsorship");
  }
}

function prepared(
  build: WalletQueuedWithdrawalBuiltTransaction
): PreparedQueuedStrategyTransaction {
  return {
    id: build.id,
    unsignedTransaction: build.unsigned_transaction,
    lastValidBlockHeight: build.last_valid_block_height,
    ownerAddress: build.owner_address,
    custodyWalletId: build.custody_wallet_id ?? null,
    feeMode: build.fee_mode ?? "wallet",
    feePayer: build.fee_payer,
    action: build.action,
    build,
  };
}

/** Build and reserve an unsigned queue request; never sign or broadcast it. */
export async function prepareQueuedStrategyWithdrawal(
  env: Env,
  input: QueuedStrategyPreparation & { terms: AsyncWithdrawalTermsInput }
): Promise<PreparedQueuedStrategyTransaction> {
  requirePreparationSource(input);
  return prepared(await buildWalletQueuedWithdrawalRequest(env, input));
}

/** A new reviewed exit can recover expired shares without reopening its original operation. */
export async function prepareQueuedStrategyRecovery(
  env: Env,
  input: QueuedStrategyPreparation & {
    request: EarnVaultWithdrawalRequestRow;
    proof?: EarnVaultQueuedWithdrawalRequestLookup;
  }
): Promise<PreparedQueuedStrategyTransaction> {
  requirePreparationSource(input);
  return prepared(await buildWalletQueuedWithdrawalRecovery(env, input));
}

/** Prepare a new consent to release the owner's current pending redemption. */
export async function prepareCurrentRedemptionRelease(
  env: Env,
  input: QueuedStrategyPreparation & {
    request: EarnVaultWithdrawalRequestRow;
    plan: EarnVaultTransactionPlan;
  }
): Promise<PreparedQueuedStrategyTransaction> {
  requirePreparationSource(input);
  return prepared(await buildCurrentRedemptionRelease(env, input));
}

/** Recover exactly the stored build under the operation's authorized source. */
export async function requirePreparedQueuedStrategyTransaction(
  env: Env,
  scope: { organizationId: string; projectId: string; custodyWalletId: string | null },
  transactionId: string
): Promise<EarnWalletWithdrawalRequestTransactionRow> {
  const build = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).getWalletTransaction({ organizationId: scope.organizationId, transactionId });
  if (
    build === null ||
    build.project_id !== scope.projectId ||
    build.environment !== currentClusterScope().environment ||
    (build.custody_wallet_id ?? null) !== scope.custodyWalletId
  )
    throw notFound("Prepared queued strategy transaction");
  return build;
}

/**
 * Verify the complete signed message, record its existing request/action
 * outbox, then broadcast. A confirmed request is still an unsettled obligation.
 */
export async function submitPreparedQueuedStrategyAction(
  env: Env,
  input: {
    actor: QueuedWithdrawalActor;
    custodyWalletId: string | null;
    transactionId: string;
    signedTransaction: string;
    clientRequestId: string;
    /** False only when operation recovery has already observed this signature. */
    broadcast?: boolean;
  }
) {
  const build = await requirePreparedQueuedStrategyTransaction(
    env,
    { ...input.actor, custodyWalletId: input.custodyWalletId },
    input.transactionId
  );
  const result = await submitWalletQueuedWithdrawalAction(env, {
    ...input,
    action: build.action,
    allowDiscoveredPosition: true,
    allowOperationBuild: true,
  });
  return {
    ...result,
    resourceRef:
      build.action === "cancel"
        ? { kind: "earn.withdrawal_recovery" as const, id: result.action.id }
        : { kind: "earn.withdrawal_request" as const, id: result.request.id },
  };
}
