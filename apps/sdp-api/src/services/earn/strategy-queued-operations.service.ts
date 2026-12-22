import { isEarnProviderId } from "@sdp/earn";
import {
  supportsVaultParRedemption,
  supportsVaultProviderOrderWithdraw,
  supportsVaultQueuedWithdraw,
  supportsVaultWithdraw,
  supportsVaultWithdrawQuote,
} from "@sdp/earn/capabilities";
import type { EarnVaultDepositQuoteIssue } from "@sdp/earn/types";
import { compareDecimalAmounts } from "@sdp/payments/decimal";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  EARN_PREPARATION_REFUSAL,
  type EarnPreparationRefusal,
  INSUFFICIENT_WITHDRAWAL_LIQUIDITY,
} from "@sdp/types/earn";
import {
  EARN_WITHDRAWAL_ROUTE_BY_ID,
  EARN_WITHDRAWAL_ROUTE_UNAVAILABLE,
  type EarnWithdrawalRoute,
  type EarnWithdrawalRouteUnavailable,
  earnWithdrawalRouteOf,
  earnWithdrawalRouteRank,
  escrowRecoveryOptionId,
} from "@sdp/types/earn-withdrawal-routes";
import type { OperationOption, OperationReference } from "@sdp/types/operations";
import { type EarnProviderId, earnWithdrawSlippageFloor } from "@sdp/types/provider-access";
import { getDb } from "@/db/client";
import {
  createPostgresEarnVaultWithdrawalRequestsRepository,
  type EarnWalletWithdrawalRequestTransactionRow,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { badRequest, conflict, internalError, notFound } from "@/lib/errors";
import { logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";
import { isEarnDirectWithdrawalConfigured, resolveEarnExecutionClient } from "./execution-registry";
import { earnRuntime } from "./runtime";
import { StrategyOutputTooSmallError, strategyOutputFloor } from "./strategy-terms";
import { createVaultDeadline } from "./vault-deadline";
import {
  type AsyncWithdrawalQuoteScale,
  type AsyncWithdrawalTermsInput,
  buildWalletQueuedWithdrawalCancel,
  buildWalletQueuedWithdrawalRequest,
  type ParRedemptionTermsInput,
  type QueuedWithdrawalActor,
  type QueuedWithdrawalPosition,
  submitWalletQueuedWithdrawalAction,
  type WalletQueuedWithdrawalBuiltTransaction,
} from "./vault-queued-withdraw.service";
import {
  rethrowVaultProviderFailure,
  vaultProviderRefusal,
  withdrawalNotCancellable,
} from "./vault-refusals";
import type { VaultFeeMode } from "./vault-sponsorship";

/** One withdrawal route SDP can prepare, with everything its build needs. */
export interface PreparedStrategyWithdrawalChoice {
  id: string;
  /** Which builder prepares it: the vault's own exit or a provider request. */
  kind: "direct" | "queued";
  option: OperationOption;
  providerFee?: string;
  minimumRemainingShares?: string;
  queued?: { terms: AsyncWithdrawalTermsInput; scale: AsyncWithdrawalQuoteScale };
}

/**
 * What planning found for one exit. `closed` means the provider or the vault said no to this
 * request (its sentence, when it gave one). `unreadable` means SDP couldn't tell, so that exit
 * can't be passed over for a slower one.
 */
export type PlannedWithdrawalExitOutcome =
  | { readonly status: "open"; readonly choice: PreparedStrategyWithdrawalChoice }
  | {
      readonly status: "closed";
      readonly reason: string | null;
      readonly refusal?: EarnPreparationRefusal | typeof EARN_WITHDRAWAL_ROUTE_UNAVAILABLE;
    }
  | { readonly status: "unreadable"; readonly cause: unknown };

/** One exit the strategy offers for this withdrawal, and what planning found. */
export interface PlannedWithdrawalExit {
  readonly route: EarnWithdrawalRoute;
  readonly outcome: PlannedWithdrawalExitOutcome;
}

/** Every route one withdrawal could take, read and quoted once. */
export interface StrategyWithdrawalPlan {
  readonly provider: EarnProviderId;
  /** Exits the strategy's capabilities offer, best first. */
  readonly exits: readonly PlannedWithdrawalExit[];
}

/** What a withdrawal prepares, and the routes its terms list beside it. */
export interface StrategyWithdrawalSelection {
  readonly choice: PreparedStrategyWithdrawalChoice;
  /** The prepared route first, then every other open exit. */
  readonly options: OperationOption[];
}

/** A route a caller names: an option from reviewed terms, or a request's exit route id. */
export type WithdrawalRouteRequest = Pick<OperationOption, "id" | "mechanism">;

/** Logged whenever SDP passes over a closed exit, so a slower payout is never silent. */
const EARN_WITHDRAWAL_ROUTE_CLOSED_EVENT = "sdp_api_earn_withdrawal_route_closed";

function requireWithdrawalQuantity(input: { shares?: string; intermediateAmount?: string }): void {
  if ((input.shares === undefined) === (input.intermediateAmount === undefined))
    throw badRequest("Choose strategy shares or held intermediate");
}

/** An option as the API returns it: name and settlement come from the route table. */
function routeOption(
  route: EarnWithdrawalRoute,
  id: string,
  { estimatedSeconds, ...quote }: Pick<OperationOption, "estimatedSeconds" | "amount" | "minimum">
): OperationOption {
  return {
    id,
    label: route.label,
    settlement: route.settlement,
    estimatedSeconds,
    mechanism: route.id,
    ...quote,
  };
}

const open = (choice: PreparedStrategyWithdrawalChoice): PlannedWithdrawalExitOutcome => ({
  status: "open",
  choice,
});
const closed = (reason: string | null): PlannedWithdrawalExitOutcome => ({
  status: "closed",
  reason,
  refusal: EARN_PREPARATION_REFUSAL.provider,
});

const unavailable = (reason: string): PlannedWithdrawalExitOutcome => ({
  status: "closed",
  reason,
  refusal: EARN_WITHDRAWAL_ROUTE_UNAVAILABLE,
});

/** A provider refusal closes the exit; any other failure leaves it unreadable. */
function failedExit(cause: unknown): PlannedWithdrawalExitOutcome {
  if (cause instanceof StrategyOutputTooSmallError)
    return { status: "closed", reason: cause.message };
  const refusal = vaultProviderRefusal(cause);
  if (refusal) return { status: "closed", reason: refusal.message, refusal: refusal.reason };
  return { status: "unreadable", cause };
}

/** A route its provider reports closed, with the provider's own first reason. */
function blocked(issues: readonly EarnVaultDepositQuoteIssue[]): PlannedWithdrawalExitOutcome {
  const issue = issues[0];
  if (issue?.code === INSUFFICIENT_WITHDRAWAL_LIQUIDITY) return unavailable(issue.message);
  return closed(issue?.message ?? null);
}

/** The par redemption a withdrawal asks for, when it meets the provider's minimum. */
function parRedemptionTerms(
  input: { shares?: string; intermediateAmount?: string },
  par: { minimumIntermediateAmount: string; minimumShares: string | null }
): { terms: ParRedemptionTermsInput; minimumRemainingShares?: string } | { reason: string } {
  if (input.intermediateAmount !== undefined)
    return compareDecimalAmounts(input.intermediateAmount, par.minimumIntermediateAmount) >= 0
      ? {
          terms: { mechanism: "operator_redemption", intermediateAmount: input.intermediateAmount },
        }
      : { reason: `Redeem at least ${par.minimumIntermediateAmount} intermediate tokens.` };
  if (par.minimumShares === null) return { reason: "The redemption rate is unavailable." };
  if (input.shares === undefined || compareDecimalAmounts(input.shares, par.minimumShares) < 0)
    return { reason: `Redeem at least ${shareQuantity(par.minimumShares)}.` };
  return {
    terms: { mechanism: "operator_redemption", shares: input.shares },
    minimumRemainingShares: par.minimumShares,
  };
}

const NO_ADAPTER = "This strategy has no supported withdrawal adapter";

/** How long solvers get to fill a queued request once it matures: days, so one can find it. */
const QUEUE_FILL_WINDOW_SECONDS = 3 * 24 * 60 * 60;

/**
 * The queued request's window after maturity: three days, inside what the vault's queue accepts.
 * Its minimum (often a minute) would let the request expire before any solver could fill it.
 */
function queueFillWindowSeconds(terms: {
  minimumSecondsToDeadline: number;
  maximumSecondsToDeadline: number;
}): number {
  return Math.min(
    Math.max(QUEUE_FILL_WINDOW_SECONDS, terms.minimumSecondsToDeadline),
    terms.maximumSecondsToDeadline
  );
}

/**
 * Read the strategy's independent route state once, then quote each eligible exit once, in
 * parallel. Nothing is selected or built here; `selectStrategyWithdrawal` decides.
 */
export async function planStrategyWithdrawal(
  env: Env,
  input: {
    position: QueuedWithdrawalPosition;
    shares?: string;
    intermediateAmount?: string;
    slippageBps?: number;
  }
): Promise<StrategyWithdrawalPlan> {
  requireWithdrawalQuantity(input);
  const { provider, tokenMint } = input.position;
  if (!isEarnProviderId(provider)) throw badRequest(NO_ADAPTER);
  const client = resolveEarnExecutionClient(env, provider, createVaultDeadline());
  if (client === null) throw badRequest(NO_ADAPTER);
  const runtime = earnRuntime(env);
  const reference = { providerReference: input.position.vaultAddress };
  const queueClient = supportsVaultQueuedWithdraw(client) ? client : null;
  const parClient = supportsVaultParRedemption(client) ? client : null;
  const { shares } = input;
  const [queueRead, parRead] = await Promise.allSettled([
    shares === undefined ? null : (queueClient?.getWithdrawalOptions(runtime, reference) ?? null),
    parClient?.getParRedemptionOptions(runtime, reference) ?? null,
  ]);

  const exits: Array<Promise<PlannedWithdrawalExit>> = [];
  // A thrown quote becomes that exit's outcome, so one exit's failure never sinks the others.
  const plan = (
    route: EarnWithdrawalRoute,
    outcome: () => Promise<PlannedWithdrawalExitOutcome>
  ): void => {
    exits.push(
      outcome().then(
        (resolved) => ({ route, outcome: resolved }),
        (cause: unknown) => ({ route, outcome: failedExit(cause) })
      )
    );
  };

  if (
    shares !== undefined &&
    isEarnDirectWithdrawalConfigured(env, provider) &&
    supportsVaultWithdraw(client)
  ) {
    const providerOrder = supportsVaultProviderOrderWithdraw(client);
    const route = EARN_WITHDRAWAL_ROUTE_BY_ID[providerOrder ? "provider_order" : "direct"];
    plan(route, async () => {
      // A queue-capable vault states separately whether its own exit is open.
      if (queueClient !== null && !providerOrder) {
        if (queueRead.status === "rejected") return failedExit(queueRead.reason);
        if (queueRead.value?.instant !== true)
          return unavailable("Instant withdrawals are unavailable.");
      }
      const quote = supportsVaultWithdrawQuote(client)
        ? await client.quoteVaultWithdrawal(runtime, { ...reference, shares })
        : null;
      if (quote !== null && quote.blockingIssues.length > 0) return blocked(quote.blockingIssues);
      // A floor only where the exit's program enforces one, and only at the
      // caller's tolerance or the provider's default; a vault exit has none.
      const policy = earnWithdrawSlippageFloor(provider);
      const toleranceBps =
        policy === null ? null : (input.slippageBps ?? policy.defaultToleranceBps);
      return open({
        id: route.id,
        kind: "direct",
        providerFee: quote?.providerFee,
        minimumRemainingShares: quote?.minimumRemainingShares,
        option: routeOption(
          route,
          route.id,
          quote === null
            ? { estimatedSeconds: null }
            : {
                estimatedSeconds: null,
                amount: { mint: tokenMint, value: quote.assetsOut },
                minimum:
                  toleranceBps === null
                    ? null
                    : {
                        mint: tokenMint,
                        value: strategyOutputFloor(
                          quote.assetsOut,
                          quote.assetDecimals,
                          toleranceBps
                        ),
                      },
              }
        ),
      });
    });
  }

  if (shares !== undefined && queueClient !== null) {
    const route = EARN_WITHDRAWAL_ROUTE_BY_ID.solver_queue;
    plan(route, async () => {
      if (queueRead.status === "rejected") return failedExit(queueRead.reason);
      const queueAsset = queueRead.value?.queueAsset;
      if (!queueRead.value?.queued || !queueAsset?.allowWithdrawals)
        return unavailable("The withdrawal queue is closed.");
      if (compareDecimalAmounts(shares, queueAsset.minimumShares) < 0)
        return closed(
          `Queued withdrawals require at least ${shareQuantity(queueAsset.minimumShares)}.`
        );
      const terms: AsyncWithdrawalTermsInput = {
        mechanism: "solver_queue",
        shares,
        discountBps: queueAsset.minimumDiscountBps,
        deadlineSeconds: queueFillWindowSeconds(queueAsset),
      };
      const quote = await queueClient.quoteQueuedWithdrawal(runtime, {
        ...reference,
        shares,
        discountBps: terms.discountBps,
        deadlineSeconds: terms.deadlineSeconds,
      });
      if (quote.assetMint !== tokenMint) return closed("The withdrawal queue pays another token");
      if (quote.blockingIssues.length > 0) return blocked(quote.blockingIssues);
      return open({
        id: route.id,
        kind: "queued",
        queued: {
          terms,
          scale: { shareDecimals: quote.shareDecimals, assetDecimals: quote.assetDecimals },
        },
        minimumRemainingShares: queueAsset.minimumShares,
        option: {
          ...routeOption(route, route.id, {
            // A solver can fill the request once it matures; that is the soonest it pays.
            estimatedSeconds: queueAsset.secondsToMaturity,
            amount: { mint: quote.assetMint, value: quote.assets },
            minimum: null,
          }),
          // The request's own terms, the ones its build commits to.
          discountBps: terms.discountBps,
          fillWindowSeconds: terms.deadlineSeconds,
        },
      });
    });
  }

  if (parClient !== null) {
    const route = EARN_WITHDRAWAL_ROUTE_BY_ID.operator_redemption;
    plan(route, async () => {
      if (parRead.status === "rejected") return failedExit(parRead.reason);
      const par = parRead.value;
      if (par === null || par.assetMint !== tokenMint)
        return closed("Redemption at par pays another token");
      const redemption = parRedemptionTerms(input, par);
      if ("reason" in redemption) return closed(redemption.reason);
      const { terms, ...remaining } = redemption;
      const quote = await parClient.quoteParRedemption(
        runtime,
        terms.intermediateAmount === undefined
          ? { ...reference, shares: terms.shares }
          : { ...reference, intermediateAmount: terms.intermediateAmount }
      );
      if (quote.assetMint !== tokenMint || quote.intermediateMint !== par.intermediateMint)
        return closed("Redemption at par pays another token");
      if (quote.blockingIssues.length > 0) return blocked(quote.blockingIssues);
      return open({
        id: route.id,
        kind: "queued",
        queued: {
          terms,
          scale: { shareDecimals: quote.shareDecimals, assetDecimals: quote.assetDecimals },
        },
        ...remaining,
        option: routeOption(route, route.id, {
          estimatedSeconds: null,
          amount: { mint: quote.assetMint, value: quote.assets },
          minimum: null,
        }),
      });
    });
  }

  const planned = await Promise.all(exits);
  return {
    provider,
    exits: planned.sort(
      (left, right) =>
        earnWithdrawalRouteRank(left.route.id) - earnWithdrawalRouteRank(right.route.id)
    ),
  };
}

const openChoices = (plan: StrategyWithdrawalPlan): PreparedStrategyWithdrawalChoice[] =>
  plan.exits.flatMap(({ outcome }) => (outcome.status === "open" ? [outcome.choice] : []));

function prepareChoice(
  plan: StrategyWithdrawalPlan,
  choice: PreparedStrategyWithdrawalChoice
): StrategyWithdrawalSelection {
  const others = openChoices(plan).filter((other) => other.id !== choice.id);
  return { choice, options: [choice.option, ...others.map((o) => o.option)] };
}

/** A liquidity refusal is actionable even before simulation. Only list live, open exits. */
function closedRouteDetails(plan: StrategyWithdrawalPlan, exit: PlannedWithdrawalExit) {
  if (exit.outcome.status !== "closed" || !exit.outcome.refusal) return undefined;
  if (exit.route.purpose === "exit" && exit.outcome.refusal === EARN_WITHDRAWAL_ROUTE_UNAVAILABLE) {
    return {
      reason: EARN_WITHDRAWAL_ROUTE_UNAVAILABLE,
      route: exit.route.id,
      routes: plan.exits.flatMap(({ route, outcome }) =>
        route.purpose === "exit" && outcome.status === "open" ? [route.id] : []
      ),
    } satisfies EarnWithdrawalRouteUnavailable;
  }
  return { reason: exit.outcome.refusal };
}

/** A silent exit must not label another exit's explanation. A combined message
 * can carry a single remedy only when every contributing exit agrees. */
function combinedRouteDetails(plan: StrategyWithdrawalPlan) {
  const explained = plan.exits.filter(
    ({ outcome }) => outcome.status === "closed" && outcome.reason !== null
  );
  const exits = explained.length === 0 ? plan.exits : explained;
  const first = exits[0];
  if (!first) return undefined;
  const details = closedRouteDetails(plan, first);
  if (!details) return undefined;
  return exits.every(
    ({ outcome }) => outcome.status === "closed" && outcome.refusal === details.reason
  )
    ? details
    : undefined;
}

/** Prepare the route a caller named, or say why it can't be taken now. */
function prepareNamedRoute(
  plan: StrategyWithdrawalPlan,
  wanted: WithdrawalRouteRequest
): StrategyWithdrawalSelection {
  const route = earnWithdrawalRouteOf(wanted);
  if (route === null) throw badRequest("Choose one of the reviewed withdrawal options");
  const exit = plan.exits.find((planned) => planned.route.id === route.id);
  if (exit === undefined)
    throw badRequest(`This strategy has no ${route.label.toLowerCase()} route`);
  switch (exit.outcome.status) {
    case "open":
      return prepareChoice(plan, exit.outcome.choice);
    case "closed":
      throw badRequest(
        exit.outcome.reason ?? `${route.label} isn't available right now`,
        closedRouteDetails(plan, exit)
      );
    case "unreadable":
      return rethrowVaultProviderFailure(exit.outcome.cause);
    default: {
      const unknownOutcome: never = exit.outcome;
      throw internalError(`Unknown withdrawal route outcome: ${JSON.stringify(unknownOutcome)}`);
    }
  }
}

const NO_OPEN_ROUTE = "Withdrawals are unavailable right now.";

function shareQuantity(value: string): string {
  return `${value} ${compareDecimalAmounts(value, "1") === 0 ? "share" : "shares"}`;
}

/**
 * SDP's one withdrawal routing rule, for every provider and every caller.
 *
 * 1. A route the caller names (the request's `route`, a refresh's `optionId`, or the route a
 *    refresh keeps) is prepared when it's open, and answered with its reason when it isn't.
 * 2. Otherwise SDP prepares the first open exit, instant before delayed. A closed exit is
 *    passed over and logged. An exit SDP couldn't read stops here with its 503, so an outage
 *    never moves anyone onto a slower route.
 *
 * A withdrawal a provider already holds is never offered here: cancelling it is its own
 * transaction (`prepareQueuedStrategyCancel`).
 *
 * @param plan - What `planStrategyWithdrawal` found.
 * @param wanted - The option the caller named, when it named one.
 * @return The route to prepare with the options its terms list.
 * @throws 400 when the named route, or every route, is closed; 503 when the route SDP would
 *   take is unreadable.
 */
export function selectStrategyWithdrawal(
  plan: StrategyWithdrawalPlan,
  wanted?: WithdrawalRouteRequest
): StrategyWithdrawalSelection {
  if (wanted !== undefined) return prepareNamedRoute(plan, wanted);
  const reasons = new Set<string>();
  for (const { route, outcome } of plan.exits) {
    switch (outcome.status) {
      case "open":
        return prepareChoice(plan, outcome.choice);
      case "unreadable":
        return rethrowVaultProviderFailure(outcome.cause);
      case "closed":
        if (outcome.reason !== null) reasons.add(outcome.reason);
        logEvent("info", {
          event: EARN_WITHDRAWAL_ROUTE_CLOSED_EVENT,
          provider: plan.provider,
          route: route.id,
          reason: outcome.reason,
        });
        break;
      default: {
        const unknownOutcome: never = outcome;
        throw internalError(`Unknown withdrawal route outcome: ${JSON.stringify(unknownOutcome)}`);
      }
    }
  }
  // Keep each distinct reason. A lone refusal already tells the caller what to fix.
  const details = combinedRouteDetails(plan);
  if (reasons.size <= 1) throw badRequest([...reasons][0] ?? NO_OPEN_ROUTE, details);
  throw badRequest(
    [...reasons].map((reason) => (/[.!?]$/.test(reason) ? reason : `${reason}.`)).join(" "),
    details
  );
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
  if (input.fee !== undefined && input.feePayer !== undefined)
    throw conflict("A withdrawal cannot override its resolved fee payer");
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
  input: QueuedStrategyPreparation & {
    terms: AsyncWithdrawalTermsInput;
    scale: AsyncWithdrawalQuoteScale;
  }
): Promise<PreparedQueuedStrategyTransaction> {
  requirePreparationSource(input);
  return prepared(await buildWalletQueuedWithdrawalRequest(env, input));
}

/**
 * Build the transaction that takes back a withdrawal its provider still holds, and the option
 * its review lists. The request's own mechanism decides which, so every caller cancels the same
 * way; the original operation ends once this one lands.
 */
export async function prepareQueuedStrategyCancel(
  env: Env,
  input: QueuedStrategyPreparation & { requestId: string }
): Promise<PreparedQueuedStrategyTransaction & { option: OperationOption; description: string }> {
  requirePreparationSource(input);
  const request = await createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env)).getById({
    organizationId: input.actor.organizationId,
    environment: currentClusterScope().environment,
    withdrawalRequestId: input.requestId,
  });
  if (request === null) throw notFound("Withdrawal request");
  const row = await buildWalletQueuedWithdrawalCancel(env, { ...input, request });
  if (request.mechanism === "solver_queue") {
    const route = EARN_WITHDRAWAL_ROUTE_BY_ID.recover_expired_escrow;
    const shares = { mint: request.share_mint, value: request.shares };
    return {
      ...prepared(row),
      description: `Cancel the expired withdrawal of ${request.shares} shares. The shares return to the wallet and nothing is paid out.`,
      option: routeOption(route, escrowRecoveryOptionId(request.id), {
        estimatedSeconds: null,
        amount: shares,
        minimum: shares,
      }),
    };
  }
  if (!row.release_created_at || !row.release_amount || !row.release_creation_signature)
    throw conflict("The pending redemption has no reviewable creation evidence");
  const route = EARN_WITHDRAWAL_ROUTE_BY_ID.release_current_redemption;
  return {
    ...prepared(row),
    description: `Cancel the pending redemption of ${row.release_amount} wYLDS created at ${row.release_created_at}. The wYLDS stays in the wallet and no USDC is paid.`,
    // The provider guarantees no unlocked amount, so none is quoted.
    option: routeOption(route, route.id, { estimatedSeconds: null, minimum: null }),
  };
}

/**
 * The request a reviewed cancellation takes back, read from the build under review, so refreshing
 * it can only ever cancel that same one.
 */
export async function reviewedCancelRequestId(
  env: Env,
  { actor, position }: Pick<QueuedStrategyPreparation, "actor" | "position">,
  reviewed: OperationReference | null
): Promise<string> {
  const { organizationId, projectId } = actor;
  const custodyWalletId = position.custodyWalletId ?? null;
  if (reviewed?.kind !== "earn.queued_transaction") throw withdrawalNotCancellable();
  const build = await requirePreparedQueuedStrategyTransaction(
    env,
    { organizationId, projectId, custodyWalletId },
    reviewed.id
  );
  if (build.withdrawal_request_id !== null) return build.withdrawal_request_id;
  // A redemption's build names the live one by its creation. The wallet can have a newer one
  // pending by now, and nobody reviewed that.
  if (!build.release_creation_signature) throw withdrawalNotCancellable();
  const request = await createPostgresEarnVaultWithdrawalRequestsRepository(
    getDb(env)
  ).findOpenRedemptionRequest({
    organizationId,
    projectId,
    environment: currentClusterScope().environment,
    positionId: position.id,
    ownerAddress: position.ownerAddress,
    custodyWalletId,
    creationSignature: build.release_creation_signature,
  });
  if (request === null) throw withdrawalNotCancellable();
  return request.id;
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
    asyncExecutionId?: string;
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
