import { createClusterRpc } from "@sdp/rpc/factory";
import {
  confirmTransaction,
  getChainHeight,
  getSignatureStatuses,
  getSignaturesForAddress,
  type SolanaRpc,
} from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import {
  isAwaitingDelegationPaymentSubscriptionStatus,
  isPaymentSubscriptionPreparedOperationAllowed,
  PAYMENT_SUBSCRIPTION_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import {
  type Address,
  address,
  bytesEqual,
  createNoopSigner,
  getBase64Encoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  type Instruction,
  type MaybeAccount,
  type Signature,
  type SignatureBytes,
  signature,
  verifySignature,
} from "@solana/kit";
import {
  fetchMaybeSubscriptionAuthority,
  fetchMaybeSubscriptionDelegation,
  findSubscriptionAuthorityPda,
  findSubscriptionDelegationPda,
  getInitSubscriptionAuthorityOverlayInstructionAsync,
  getSubscribeOverlayInstructionAsync,
  type SubscriptionDelegation,
  UNKNOWN_INIT_ID,
} from "@solana/subscriptions";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import type {
  CreatePreparedTransactionInput,
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedOperation,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
  PreparedTransactionKey,
  SubscriptionStatusMove,
  UpdatePaymentSubscriptionInput,
} from "@/db/repositories/payment-subscriptions.repository";
import { badRequest, conflict, internalError } from "@/lib/errors";
import { enforceRateLimit } from "@/middleware/rate-limit";
import { logEvent } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import {
  buildPreparedSubscriptionTransaction,
  derivePlanAddresses,
  resolvePlanRuntime,
  type SavedSendOutcome,
  savedSendStatusOutcome,
} from "@/services/payments/recurring-payments/shared";
import {
  createSponsorshipFeePayment,
  resolveProjectSponsorshipScope,
  resolveSponsoredFeePayer,
} from "@/services/sponsorship.service";
import { submitSponsoredTransaction } from "@/services/sponsorship-submission";
import type { Env } from "@/types/env";

/** Sponsor signatures one subscription may spend per hour, across every operation. */
const SPONSOR_SIGNATURES_PER_HOUR = 10;
const SPONSOR_SIGNATURE_WINDOW_MS = 3_600_000;
/** How long a submit waits for its transaction to confirm before the reconciler takes over. */
const SUBMIT_CONFIRMATION_TIMEOUT_MS = 20_000;
/**
 * How long a submit holds its claim on a build before another may take it over. It covers the
 * sponsor's signature and the save; a submit that died holding it frees the build after this.
 */
const SUBMIT_CLAIM_TTL_MS =
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES.submitting.staleAfterMs;

/** An authorize submitted through SDP holds its subscription `authorizing` until it settles. */
const AUTHORIZE_SUBMITTED = {
  from: "pending_authorization",
  to: "authorizing",
} as const satisfies SubscriptionStatusMove;
/** An authorize that failed, expired or was refused leaves its subscription pending again. */
export const AUTHORIZE_UNDONE = {
  from: "authorizing",
  to: "pending_authorization",
} as const satisfies SubscriptionStatusMove;

/**
 * How long a subscription may stay `authorizing` after its authorize submit before the
 * reconciler, its owner, returns it to `pending_authorization`.
 */
const AUTHORIZING_STALE_AFTER_MS = PAYMENT_SUBSCRIPTION_IN_FLIGHT_STATUSES.authorizing.staleAfterMs;

/** The subscription move a build's submit makes, for an operation; null when it makes none. */
function submitMove(
  operation: PaymentSubscriptionPreparedOperation
): SubscriptionStatusMove | null {
  return operation === "authorize" ? AUTHORIZE_SUBMITTED : null;
}

/** The subscription move a build's failure makes, for an operation; null when it makes none. */
export function failureMove(
  operation: PaymentSubscriptionPreparedOperation
): SubscriptionStatusMove | null {
  return operation === "authorize" ? AUTHORIZE_UNDONE : null;
}

/** How a submitted build finishes: its status, its error, and the subscription move it makes. */
export type PreparedTransactionFinish = {
  status: "confirmed" | "failed";
  error: string | null;
  subscriptionMove: SubscriptionStatusMove | null;
};

/**
 * How a submitted build finishes for each outcome its saved send can have: the one mapping submit
 * and the reconciler share. Null while the send may still land.
 */
export function preparedTransactionFinish(
  outcome: SavedSendOutcome,
  operation: PaymentSubscriptionPreparedOperation
): PreparedTransactionFinish | null {
  switch (outcome) {
    case "succeeded":
      return { status: "confirmed", error: null, subscriptionMove: null };
    case "failed":
      return {
        status: "failed",
        error: "The transaction failed on chain",
        subscriptionMove: failureMove(operation),
      };
    case "expired":
      return {
        status: "failed",
        error: "The transaction expired without landing",
        subscriptionMove: failureMove(operation),
      };
    case "pending":
      return null;
    default: {
      const exhaustive: never = outcome;
      throw internalError(`Unknown saved send outcome: ${exhaustive}`);
    }
  }
}

/** Whether a build still holds its operation's live slot: `built`, or claimed by a submit. */
function isLiveBuild(build: PaymentSubscriptionPreparedTransactionRow): boolean {
  return PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES.some(
    (status) => status === build.status
  );
}

/** The movement each subscriber operation's sponsor signature serves. */
const SPONSOR_MOVEMENTS = {
  authorize: "subscriptions.authorize",
  cancel: "subscriptions.cancel",
  resume: "subscriptions.resume",
} as const satisfies Record<PaymentSubscriptionPreparedOperation, string>;

export interface PreparedSubscriptionOperation {
  subscription: PaymentSubscriptionRow;
  transaction: PaymentSubscriptionPreparedTransactionRow;
}

export function tenantOf(subscription: PaymentSubscriptionRow) {
  return { organizationId: subscription.organization_id, projectId: subscription.project_id };
}

async function chainHeight(rpc: SolanaRpc): Promise<bigint> {
  return (await getChainHeight(rpc, "confirmed")).blockHeight;
}

/**
 * The plan terms a subscription delegates against. Only an `active` direct plan has the chain's
 * `terms.createdAt`, which the program checks on subscribe.
 */
function requireActivePlanTerms(plan: PaymentSubscriptionPlanRow): { createdAt: bigint } {
  if (plan.status !== "active" || plan.program_plan_created_at === null) {
    throw conflict("The subscription's plan must be active");
  }
  return { createdAt: BigInt(plan.program_plan_created_at) };
}

/**
 * Builds the transaction the subscriber signs to authorize a direct subscription (PRO-2493):
 * the per-mint authority setup when the subscriber has none, then subscribe, with SDP's sponsor as
 * fee and rent payer. SDP keeps the unsigned bytes; submit accepts only those bytes, signed. A live
 * build is answered again until its blockhash expires.
 *
 * @returns The subscription with its derived addresses saved, and the build.
 * @throws AppError `CONFLICT` when the plan is not active or the subscription is not pending.
 */
export async function buildSubscriptionAuthorization(input: {
  env: Env;
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  createdBy: string | null;
  initiatedByKeyId: string | null;
}): Promise<PreparedSubscriptionOperation> {
  const { env, repo, plan } = input;
  const subscription = input.subscription;
  const terms = requireActivePlanTerms(plan);
  if (subscription.status !== "pending_authorization") {
    throw conflict("Only a subscription pending authorization can be authorized");
  }
  const rpc = createClusterRpc();
  const live = await answerLiveBuild(repo, rpc, subscription, "authorize");
  if (live) return { subscription, transaction: live };

  const { owner, planId, planPda } = await derivePlanAddresses(plan);
  const { amountBaseUnits, mint, tokenProgram } = await resolvePlanRuntime(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [subscriberTokenAccount] = await findAssociatedTokenPda({
    owner: subscriber,
    mint,
    tokenProgram,
  });
  const [authorityAddress] = await findSubscriptionAuthorityPda({
    user: subscriber,
    tokenMint: mint,
  });
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const feePayer = await sponsorFeePayer(env, subscription);
  // The sponsor pays for the subscriber, so it can never be the subscriber.
  if (feePayer === subscriber) {
    throw badRequest("subscriberAddress cannot be SDP's fee payer");
  }
  // The subscriber and the sponsor sign later: a build only names them as signers.
  const payer = createNoopSigner(feePayer);
  const subscriberSigner = createNoopSigner(subscriber);

  // An authority the subscriber already holds for this mint (another plan's) is named by its
  // initId; a new one is set up in the same transaction (UNKNOWN_INIT_ID).
  const authority = await fetchMaybeSubscriptionAuthority(rpc, authorityAddress, {
    commitment: "confirmed",
  });
  const instructions: Instruction[] = [];
  if (!authority.exists) {
    instructions.push(
      await getInitSubscriptionAuthorityOverlayInstructionAsync({
        owner: subscriberSigner,
        payer: payer,
        tokenMint: mint,
        tokenProgram,
        userAta: subscriberTokenAccount,
      })
    );
  }
  instructions.push(
    await getSubscribeOverlayInstructionAsync({
      expectedAmount: amountBaseUnits,
      expectedCreatedAt: terms.createdAt,
      expectedPeriodHours: BigInt(plan.period_hours),
      expectedSubscriptionAuthorityInitId: authority.exists
        ? authority.data.initId
        : UNKNOWN_INIT_ID,
      merchant: owner,
      payer: payer,
      planId,
      subscriber: subscriberSigner,
      tokenMint: mint,
    })
  );

  // The bytes are built before anything is written, and both writes commit together.
  const preparedTransaction = await preparedBuildInput({
    subscription,
    operation: "authorize",
    feePayer,
    instructions,
    createdBy: input.createdBy,
    initiatedByKeyId: input.initiatedByKeyId,
  });
  const addresses = {
    subscriberTokenAccount,
    subscriptionPda,
    subscriptionAuthorityAddress: authorityAddress,
  };
  const unchanged =
    subscription.subscriber_token_account === addresses.subscriberTokenAccount &&
    subscription.subscription_pda === addresses.subscriptionPda &&
    subscription.subscription_authority_address === addresses.subscriptionAuthorityAddress;
  const saved = await repo.saveAuthorizationBuild({
    subscriptionUpdate: unchanged
      ? null
      : {
          subscriptionId: subscription.id,
          ...tenantOf(subscription),
          ...addresses,
          expectedStatus: "pending_authorization",
          updatedAt: new Date().toISOString(),
        },
    preparedTransaction,
  });
  if (saved === null) throw conflict("Subscription changed concurrently");
  return answerStoredBuild(
    repo,
    saved.subscription ?? subscription,
    "authorize",
    saved.transaction
  );
}

function sponsorshipScope(env: Env, subscription: PaymentSubscriptionRow) {
  return resolveProjectSponsorshipScope(env, {
    ...tenantOf(subscription),
    actor: { type: "subscription", id: subscription.id },
  });
}

/** The fee payer a subscriber build names: the subscription's sponsor, by address only. */
export async function sponsorFeePayer(
  env: Env,
  subscription: PaymentSubscriptionRow
): Promise<Address> {
  return resolveSponsoredFeePayer(env, await sponsorshipScope(env, subscription));
}

/**
 * The sponsor for a subscriber operation, scoped to the subscription so each has its own quota.
 * The subscriber signs; no custody wallet does.
 */
async function createSponsor(
  env: Env,
  subscription: PaymentSubscriptionRow,
  operation: PaymentSubscriptionPreparedOperation
) {
  return createSponsorshipFeePayment<"subscriptions">(
    env,
    await sponsorshipScope(env, subscription),
    SPONSOR_MOVEMENTS[operation],
    { custodyWalletId: null }
  );
}

/** Compiles a subscriber build with the sponsor as fee payer and stores it as the live one. */
/** The stored row for a subscriber build, from bytes built before anything is written. */
async function preparedBuildInput(input: {
  subscription: PaymentSubscriptionRow;
  operation: PaymentSubscriptionPreparedOperation;
  feePayer: Address;
  instructions: Instruction[];
  createdBy: string | null;
  initiatedByKeyId: string | null;
}): Promise<CreatePreparedTransactionInput> {
  const { subscription, operation } = input;
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const prepared = await buildPreparedSubscriptionTransaction(input.feePayer, input.instructions, [
    subscriber,
  ]);
  if (prepared.lastValidBlockHeight === undefined) {
    throw internalError("A subscriber build has no blockhash window");
  }
  return {
    id: `pspt_${crypto.randomUUID()}`,
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    operation,
    subscriberAddress: subscriber,
    feePayer: input.feePayer,
    unsignedTransaction: prepared.serialized,
    lastValidBlockHeight: prepared.lastValidBlockHeight,
    createdBy: input.createdBy,
    initiatedByKeyId: input.initiatedByKeyId,
    createdAt: new Date().toISOString(),
  };
}

/** The saved build, or the one a concurrent build saved in the live slot first. */
async function answerStoredBuild(
  repo: PaymentSubscriptionsRepository,
  subscription: PaymentSubscriptionRow,
  operation: PaymentSubscriptionPreparedOperation,
  created: PaymentSubscriptionPreparedTransactionRow | null
): Promise<PreparedSubscriptionOperation> {
  if (created) return { subscription, transaction: created };
  const winner = await repo.getLivePreparedTransaction({
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    operation,
  });
  if (!winner) throw conflict("Subscription changed concurrently");
  return { subscription, transaction: winner };
}

/** Builds and saves a subscriber build that writes nothing else. */
export async function storeBuild(input: {
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  operation: PaymentSubscriptionPreparedOperation;
  feePayer: Address;
  instructions: Instruction[];
  createdBy: string | null;
  initiatedByKeyId: string | null;
}): Promise<PreparedSubscriptionOperation> {
  const created = await input.repo.createPreparedTransaction(await preparedBuildInput(input));
  return answerStoredBuild(input.repo, input.subscription, input.operation, created);
}

/**
 * The subscription's live build for `operation`, while its blockhash can still land; an expired
 * one is marked `expired` so a new build can take its place.
 */
export async function answerLiveBuild(
  repo: PaymentSubscriptionsRepository,
  rpc: SolanaRpc,
  subscription: PaymentSubscriptionRow,
  operation: PaymentSubscriptionPreparedOperation
): Promise<PaymentSubscriptionPreparedTransactionRow | null> {
  const live = await repo.getLivePreparedTransaction({
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    operation,
  });
  if (!live) return null;
  if ((await chainHeight(rpc)) <= BigInt(live.last_valid_block_height)) return live;
  await repo.expirePreparedTransaction({
    id: live.id,
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    updatedAt: new Date().toISOString(),
  });
  return null;
}

/**
 * Checks a signed transaction is exactly the stored build with the subscriber's valid signature
 * added and the sponsor's slot left empty for SDP: the signer cannot change the fee payer,
 * blockhash or instructions, and a bad signature is refused now, not minutes later on chain.
 *
 * @returns The signed bytes, re-encoded from the decoded transaction.
 * @throws AppError `BAD_REQUEST` naming what differs.
 */
export async function verifySubscriberSignedTransaction(
  build: Pick<
    PaymentSubscriptionPreparedTransactionRow,
    "id" | "subscriber_address" | "fee_payer" | "unsigned_transaction"
  >,
  signedTransactionBase64: string
): Promise<Uint8Array> {
  let signedBytes: Uint8Array;
  let decoded: ReturnType<ReturnType<typeof getTransactionDecoder>["decode"]>;
  try {
    signedBytes = Uint8Array.from(getBase64Encoder().encode(signedTransactionBase64));
    decoded = getTransactionDecoder().decode(signedBytes);
  } catch {
    throw badRequest("signedTransaction is not a decodable Solana transaction");
  }
  const unsigned = getTransactionDecoder().decode(
    getBase64Encoder().encode(build.unsigned_transaction)
  );
  if (!bytesEqual(decoded.messageBytes, unsigned.messageBytes)) {
    throw badRequest(
      "signedTransaction does not match the built transaction; sign the exact bytes SDP returned"
    );
  }
  const slots = Object.keys(decoded.signatures);
  const subscriber = address(build.subscriber_address);
  const feePayer = address(build.fee_payer);
  if (slots.length !== 2 || !slots.includes(subscriber) || !slots.includes(feePayer)) {
    throw internalError(`Subscription build ${build.id} does not name its two signers`);
  }
  if (decoded.signatures[feePayer] != null) {
    throw badRequest("signedTransaction carries a fee-payer signature; SDP signs as fee payer");
  }
  const signature = decoded.signatures[subscriber];
  if (signature == null) {
    throw badRequest("signedTransaction is missing the subscriber's signature");
  }
  const valid = await verifySignature(
    await getPublicKeyFromAddress(subscriber),
    signature as SignatureBytes,
    decoded.messageBytes
  );
  if (!valid) throw badRequest("signedTransaction carries an invalid subscriber signature");
  return signedBytes;
}

/**
 * Submits a build the subscriber signed: SDP verifies the bytes, adds the sponsor's fee-payer
 * signature, saves the fully signed transaction, broadcasts it and waits briefly for it to
 * confirm. A transaction still landing when the wait ends is finished by the reconciler. An
 * authorize holds its subscription `authorizing` from the save until it settles, and returns it to
 * `pending_authorization` if it fails. Safe to retry with the same bytes: a submitted build
 * answers as it stands.
 *
 * @returns The subscription, settled when the transaction confirmed, and the build.
 * @throws AppError `CONFLICT` when the build expired or was submitted with other bytes.
 */
export async function submitSubscriptionPreparedTransaction(input: {
  c: Context<{ Bindings: Env }>;
  env: Env;
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  build: PaymentSubscriptionPreparedTransactionRow;
  signedTransaction: string;
  requestId: string | null;
  /** The confirmed transaction's effect, read back from chain; `signature` is the one that landed. */
  settle: (
    rpc: SolanaRpc,
    subscription: PaymentSubscriptionRow,
    signature: Signature
  ) => Promise<PaymentSubscriptionRow>;
}): Promise<PreparedSubscriptionOperation> {
  const { c, env, repo, plan, build } = input;
  const key = {
    id: build.id,
    ...tenantOf(input.subscription),
    subscriptionId: input.subscription.id,
  };
  if (!isLiveBuild(build)) {
    if (build.status === "expired") {
      throw conflict("This build expired; build the transaction again");
    }
    const replayed = await verifySubscriberSignedTransaction(build, input.signedTransaction).then(
      () => true,
      () => false
    );
    if (!replayed) throw conflict("This build was already submitted");
    return { subscription: input.subscription, transaction: build };
  }
  // An archived plan takes no new subscriber and no resume; a cancel always goes through.
  if (build.operation !== "cancel" && plan.status !== "active") {
    throw conflict("The subscription's plan must be active");
  }
  if (!isPaymentSubscriptionPreparedOperationAllowed(build.operation, input.subscription.status)) {
    throw conflict(
      `The subscription is ${input.subscription.status}; build again if it still applies`
    );
  }
  const rpc = createClusterRpc();
  if ((await chainHeight(rpc)) > BigInt(build.last_valid_block_height)) {
    await repo.expirePreparedTransaction({ ...key, updatedAt: new Date().toISOString() });
    throw conflict("This build expired; build the transaction again");
  }
  const signedBytes = await verifySubscriberSignedTransaction(build, input.signedTransaction);

  await enforceRateLimit(
    c,
    `subscription-sponsor-signature:${input.subscription.id}`,
    SPONSOR_SIGNATURES_PER_HOUR,
    { failClosed: true, windowMs: SPONSOR_SIGNATURE_WINDOW_MS, metricTier: "subscription_sponsor" }
  );
  // Claimed before the sponsor is asked to sign, so concurrent submits never both spend a sponsor
  // signature: the loser answers with the build as the winner left it.
  const claimedAt = new Date();
  const claimToken = claimedAt.toISOString();
  const claimed = await repo.claimPreparedTransactionSubmission({
    ...key,
    claimedAt: claimToken,
    staleBefore: new Date(claimedAt.getTime() - SUBMIT_CLAIM_TTL_MS).toISOString(),
  });
  if (!claimed) {
    const current = await repo.getPreparedTransactionById(key);
    if (!current) throw conflict("This build changed concurrently");
    return { subscription: input.subscription, transaction: current };
  }
  const releaseClaim = () =>
    repo.releasePreparedTransactionClaim({
      ...key,
      claimedAt: claimToken,
    });
  let feePayment: Awaited<ReturnType<typeof createSponsor>>;
  try {
    feePayment = await createSponsor(env, input.subscription, build.operation);
  } catch (error) {
    await releaseClaim();
    throw error;
  }
  const audit = new AuditService(getDb(env));
  // A failed audit write sends nothing, so it frees the claim for an immediate retry.
  const intent = await audit
    .beginCritical(c, {
      organizationId: input.subscription.organization_id,
      action: "sign",
      resourceType: "payment_subscription",
      resourceId: input.subscription.id,
      metadata: {
        projectId: input.subscription.project_id,
        planId: plan.id,
        operation: build.operation,
        preparedTransactionId: build.id,
        subscriber: build.subscriber_address,
      },
    })
    .catch(async (error: unknown) => {
      await releaseClaim();
      throw error;
    });
  let signature: Signature;
  try {
    signature = await submitSponsoredTransaction({
      feePayment,
      rpc,
      transaction: signedBytes,
      lastValidBlockHeight: BigInt(build.last_valid_block_height),
      store: {
        persistSigned: async ({ signature: sent, signedTransaction }) => {
          // An authorize turns its subscription `authorizing` in the same transaction.
          const saved = await repo.recordPreparedTransactionSubmission({
            ...key,
            subscriptionMove: submitMove(build.operation),
            claimedAt: claimToken,
            signedTransaction,
            signature: sent,
            requestId: input.requestId,
            submittedAt: new Date().toISOString(),
          });
          if (!saved) throw conflict("This build was submitted concurrently");
        },
        markStarted: async () => {},
        hasStarted: async () => false,
        clearSigned: async (refused) => {
          await repo.clearPreparedTransactionSubmission({
            ...key,
            subscriptionMove: failureMove(build.operation),
            signature: refused,
            updatedAt: new Date().toISOString(),
          });
        },
      },
    });
  } catch (error) {
    // A claim the send never saved over is freed now; a saved send keeps its row.
    await releaseClaim();
    await audit.completeCritical(c, intent, {
      status: "failure",
      metadata: { errorCode: error instanceof Error ? error.name : "UNCLASSIFIED_ERROR" },
    });
    throw error;
  }
  await audit.completeCritical(c, intent, { metadata: { signature } });

  const finished = await finishIfConfirmed(repo, rpc, key, build.operation, signature);
  // The submit or a failed finish may have moved the subscription, so it is read again.
  const recorded =
    (await repo.getSubscriptionById({
      subscriptionId: input.subscription.id,
      ...tenantOf(input.subscription),
    })) ?? input.subscription;
  const subscription =
    finished?.status === "confirmed" ? await input.settle(rpc, recorded, signature) : recorded;
  const current = finished ?? (await repo.getPreparedTransactionById(key));
  if (current === null) {
    throw internalError(`Prepared transaction ${build.id} is missing after it was submitted`);
  }
  return { subscription, transaction: current };
}

/**
 * Waits briefly for a submitted transaction and records its outcome. A timeout leaves the build
 * `submitted` for the reconciler.
 */
async function finishIfConfirmed(
  repo: PaymentSubscriptionsRepository,
  rpc: SolanaRpc,
  key: PreparedTransactionKey,
  operation: PaymentSubscriptionPreparedOperation,
  signature: Signature
): Promise<PaymentSubscriptionPreparedTransactionRow | null> {
  let confirmation: Awaited<ReturnType<typeof confirmTransaction>>;
  try {
    confirmation = await confirmTransaction(rpc, signature, {
      commitment: "confirmed",
      timeoutMs: SUBMIT_CONFIRMATION_TIMEOUT_MS,
    });
  } catch (error) {
    logEvent("info", {
      event: "sdp_api_subscription_prepared_transaction_unconfirmed",
      prepared_transaction_id: key.id,
      reason: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
  const finish = preparedTransactionFinish(savedSendStatusOutcome(confirmation), operation);
  if (finish === null) return null;
  return repo.finishPreparedTransaction({
    ...key,
    ...finish,
    finishedAt: new Date().toISOString(),
  });
}

/**
 * Whether an authorize build was submitted longer ago than `authorizing` may last. An unreadable
 * `submitted_at` is never past the timeout, so the subscription stays `authorizing` for the
 * delegation read rather than returning to `pending_authorization`.
 */
export function isAuthorizationPastTimeout(
  build: Pick<PaymentSubscriptionPreparedTransactionRow, "operation" | "submitted_at">,
  now: Date
): boolean {
  return (
    build.operation === "authorize" &&
    build.submitted_at !== null &&
    parseStoredTimestamp(build.submitted_at) < now.getTime() - AUTHORIZING_STALE_AFTER_MS
  );
}

/** Why the reconciler gave up on an `authorizing` subscription. */
export type AuthorizationTimeoutReason =
  /** Its authorize send has no verdict yet; the reconciler keeps reading it. */
  | "send_unproven"
  /** Its authorize landed, but the delegation on chain does not settle it (other terms). */
  | "delegation_unsettled"
  /** Its authorize build finished without landing, or none recorded a send. */
  | "no_live_send";

/**
 * Returns an `authorizing` subscription to `pending_authorization` once it is past
 * {@link AUTHORIZING_STALE_AFTER_MS} without settling (the reconciler's call, as the status's
 * owner), and logs an error when it moved. Its build is left as it is: the build saved the delegation's
 * address, so a delegation that lands later is still read, and settles the subscription then.
 *
 * @returns The subscription as written; null when it had already moved on.
 */
export async function returnTimedOutAuthorization(input: {
  repo: PaymentSubscriptionsRepository;
  subscription: Pick<PaymentSubscriptionRow, "id" | "organization_id" | "project_id">;
  /** The authorize build that timed out; a newer authorize leaves the subscription alone. */
  buildId: string | null;
  reason: AuthorizationTimeoutReason;
  now: Date;
}): Promise<PaymentSubscriptionRow | null> {
  const { repo, subscription, now } = input;
  const returned = await repo.updateSubscription({
    subscriptionId: subscription.id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
    status: AUTHORIZE_UNDONE.to,
    expectedStatus: AUTHORIZE_UNDONE.from,
    forAuthorizeBuildId: input.buildId ?? undefined,
    lastReconciledAt: now.toISOString(),
    updatedAt: now.toISOString(),
  });
  if (returned !== null) {
    logEvent("error", {
      event: "sdp_api_subscription_authorization_timed_out",
      organization_id: subscription.organization_id,
      project_id: subscription.project_id,
      subscription_id: subscription.id,
      reason: input.reason,
    });
  }
  return returned;
}

/**
 * The timeout on an `authorizing` subscription the delegation read left unsettled. A build
 * still `submitted` is the reconciler's submitted pass to time out, from its saved send's read;
 * this covers the rest: an authorize that landed past the timeout with a delegation that does
 * not settle it, and one whose build finished without landing.
 *
 * @returns The subscription as written; unchanged inside the timeout.
 */
export async function timeOutUnsettledAuthorization(input: {
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  now: Date;
}): Promise<PaymentSubscriptionRow> {
  const { repo, subscription, now } = input;
  if (subscription.status !== "authorizing") return subscription;
  const build = await repo.getLatestSentPreparedTransaction({
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    operation: "authorize",
  });
  if (build?.status === "submitted") return subscription;
  if (build?.status === "confirmed" && !isAuthorizationPastTimeout(build, now)) {
    return subscription;
  }
  const returned = await returnTimedOutAuthorization({
    repo,
    subscription,
    buildId: build?.id ?? null,
    reason: build?.status === "confirmed" ? "delegation_unsettled" : "no_live_send",
    now,
  });
  return returned ?? subscription;
}

/**
 * Re-reads a delegation from a node at least as far as the latest lifecycle transaction known for
 * it: the authorization and any confirmed cancel or resume SDP saw land, and the latest
 * transaction touching the delegation account itself, which covers a build the subscriber
 * broadcast from their own wallet and a cancel or resume made outside SDP. A lagging node can
 * answer "no account" for a live delegation, or an old `expiresAtTs` after a resume. Null when
 * there is no such transaction, or one SDP saw has no status on the node asked, so no read can be
 * shown to be recent; a node behind the slot throws, and the caller retries on its next run.
 */
export async function readDelegationPastLifecycle(
  rpc: SolanaRpc,
  repo: PaymentSubscriptionsRepository,
  subscription: PaymentSubscriptionRow,
  subscriptionPda: Address
): Promise<MaybeAccount<SubscriptionDelegation> | null> {
  const key = { ...tenantOf(subscription), subscriptionId: subscription.id };
  const builds = await Promise.all(
    (["cancel", "resume"] as const).map((operation) =>
      repo.getConfirmedPreparedTransactionSignature({ ...key, operation })
    )
  );
  const signatures = [subscription.authorization_signature, ...builds].filter(
    (sent): sent is string => sent !== null
  );
  const [landed, [latest]] = await Promise.all([
    signatures.length === 0
      ? Promise.resolve([])
      : getSignatureStatuses(rpc, signatures.map(signature), { searchTransactionHistory: true }),
    getSignaturesForAddress(rpc, subscriptionPda, { limit: 1 }),
  ]);
  let floor = latest?.slot ?? null;
  for (const status of landed) {
    if (status === null) return null;
    if (floor === null || status.slot > floor) floor = status.slot;
  }
  if (floor === null) return null;
  return fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
    minContextSlot: floor,
  });
}

/**
 * The activation rule, shared by submit and the reconciler: a pending or authorizing subscription
 * becomes `active` once its delegation exists on chain for this subscriber and plan, with the
 * plan's terms, not canceled. The period clock comes from the chain, which enforces it; the first
 * collection is due at once (charge at signup). A delegation the subscriber already canceled
 * from their wallet records `canceling` until its end, then `canceled`. Every read is stamped, so
 * a build nobody submitted does not hold the reconciler's queue.
 *
 * @param input.authorizationSignature - The authorization that landed; when the caller does not
 *   know it (the reconciler), it is read from the subscription's confirmed authorization build.
 * @returns The subscription as written.
 */
export async function settleSubscriptionAuthorization(input: {
  repo: PaymentSubscriptionsRepository;
  rpc: SolanaRpc;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  authorizationSignature: string | null;
}): Promise<PaymentSubscriptionRow> {
  const { repo, rpc, subscription, plan } = input;
  if (!isAwaitingDelegationPaymentSubscriptionStatus(subscription.status)) return subscription;
  const now = new Date();
  const stampRead = async () =>
    (await repo.updateSubscription({
      subscriptionId: subscription.id,
      ...tenantOf(subscription),
      lastReconciledAt: now.toISOString(),
      expectedStatus: subscription.status,
      updatedAt: now.toISOString(),
    })) ?? subscription;
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  let delegation = await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
  });
  if (!delegation.exists) return stampRead();
  if (delegation.data.expiresAtTs !== 0n) {
    // A cancel is adopted only from a read past every lifecycle transaction, as for a running
    // subscription: a lagging node can show a cancel the subscriber has since resumed, and
    // `canceled` is never reconciled again. Without such a read the subscription waits.
    const confirmed = await readDelegationPastLifecycle(rpc, repo, subscription, subscriptionPda);
    if (confirmed === null || !confirmed.exists) return stampRead();
    delegation = confirmed;
  }
  const { header, terms, currentPeriodStartTs, expiresAtTs } = delegation.data;
  const { amountBaseUnits } = await resolvePlanRuntime(plan);
  const matches =
    header.delegator === subscriber &&
    header.delegatee === planPda &&
    terms.amount === amountBaseUnits &&
    terms.periodHours === BigInt(plan.period_hours) &&
    plan.program_plan_created_at !== null &&
    terms.createdAt === BigInt(plan.program_plan_created_at);
  if (!matches) {
    logEvent("error", {
      event: "sdp_api_subscription_delegation_terms_mismatch",
      organization_id: subscription.organization_id,
      project_id: subscription.project_id,
      subscription_id: subscription.id,
      plan_id: plan.id,
    });
    return stampRead();
  }
  const authorizationSignature =
    input.authorizationSignature ??
    subscription.authorization_signature ??
    (await repo.getConfirmedPreparedTransactionSignature({
      ...tenantOf(subscription),
      subscriptionId: subscription.id,
      operation: "authorize",
    }));
  const periodStart = new Date(Number(currentPeriodStartTs) * 1000).toISOString();
  const nowSeconds = BigInt(Math.floor(now.getTime() / 1000));
  const settled = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    subscriptionPda,
    authorizationSignature,
    currentPeriodStartAt: periodStart,
    lastReconciledAt: now.toISOString(),
    expectedStatus: subscription.status,
    updatedAt: now.toISOString(),
    ...pendingDelegationOutcome(expiresAtTs, nowSeconds, periodStart),
  });
  return settled ?? subscription;
}

/**
 * Where a pending subscription goes once its delegation is on chain: `active` and due at once; or,
 * when the subscriber canceled it before SDP first read it, `canceling` (collectable until the
 * cancel's end) or `canceled` once that end passed.
 */
function pendingDelegationOutcome(
  expiresAtTs: bigint,
  nowSeconds: bigint,
  periodStart: string
): Pick<
  UpdatePaymentSubscriptionInput,
  "status" | "cancelAt" | "canceledAt" | "nextCollectionDueAt"
> {
  if (expiresAtTs === 0n) {
    return { status: "active", nextCollectionDueAt: periodStart };
  }
  const endsAt = new Date(Number(expiresAtTs) * 1000).toISOString();
  if (expiresAtTs > nowSeconds) {
    return { status: "canceling", cancelAt: endsAt, nextCollectionDueAt: periodStart };
  }
  return { status: "canceled", cancelAt: endsAt, canceledAt: endsAt, nextCollectionDueAt: null };
}
