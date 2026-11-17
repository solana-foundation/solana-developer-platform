import { createClusterRpc } from "@sdp/rpc/factory";
import { confirmTransaction, getChainHeight, type SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import {
  type Address,
  address,
  createNoopSigner,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type Instruction,
  type Signature,
  type SignatureBytes,
  verifySignature,
} from "@solana/kit";
import {
  fetchMaybeSubscriptionAuthority,
  fetchMaybeSubscriptionDelegation,
  findSubscriptionAuthorityPda,
  findSubscriptionDelegationPda,
  getInitSubscriptionAuthorityOverlayInstructionAsync,
  getSubscribeOverlayInstructionAsync,
  UNKNOWN_INIT_ID,
} from "@solana/subscriptions";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedOperation,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { badRequest, conflict, internalError } from "@/lib/errors";
import { enforceRateLimit } from "@/middleware/rate-limit";
import { logEvent } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import {
  buildPreparedSubscriptionTransaction,
  derivePlanAddresses,
  resolvePlanRuntime,
} from "@/services/payments/recurring-payments/shared";
import {
  createSponsorshipFeePayment,
  resolveProjectSponsorshipScope,
} from "@/services/sponsorship.service";
import { submitSponsoredTransaction } from "@/services/sponsorship-submission";
import type { Env } from "@/types/env";

/** Sponsor signatures one subscription may spend per hour, across every operation. */
const SPONSOR_SIGNATURES_PER_HOUR = 10;
const SPONSOR_SIGNATURE_WINDOW_MS = 3_600_000;
/** How long a submit waits for its transaction to confirm before the reconciler takes over. */
const SUBMIT_CONFIRMATION_TIMEOUT_MS = 20_000;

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
  let subscription = input.subscription;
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
  const feePayer = await (await createSponsor(env, subscription, "authorize")).getFeePayer();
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

  subscription = await saveAuthorizationAddresses(repo, subscription, {
    subscriberTokenAccount,
    subscriptionPda,
    subscriptionAuthorityAddress: authorityAddress,
  });
  return storeBuild({
    repo,
    subscription,
    operation: "authorize",
    feePayer,
    instructions,
    createdBy: input.createdBy,
    initiatedByKeyId: input.initiatedByKeyId,
  });
}

/**
 * The sponsor for a subscriber operation, scoped to the subscription so each has its own quota.
 * The subscriber signs; no custody wallet does.
 */
export async function createSponsor(
  env: Env,
  subscription: PaymentSubscriptionRow,
  operation: PaymentSubscriptionPreparedOperation
) {
  return createSponsorshipFeePayment<"subscriptions">(
    env,
    await resolveProjectSponsorshipScope(env, {
      ...tenantOf(subscription),
      actor: { type: "subscription", id: subscription.id },
    }),
    SPONSOR_MOVEMENTS[operation],
    { custodyWalletId: null }
  );
}

/** Compiles a subscriber build with the sponsor as fee payer and stores it as the live one. */
export async function storeBuild(input: {
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  operation: PaymentSubscriptionPreparedOperation;
  feePayer: Address;
  instructions: Instruction[];
  createdBy: string | null;
  initiatedByKeyId: string | null;
}): Promise<PreparedSubscriptionOperation> {
  const { repo, subscription, operation } = input;
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const prepared = await buildPreparedSubscriptionTransaction(input.feePayer, input.instructions, [
    subscriber,
  ]);
  const created = await repo.createPreparedTransaction({
    id: `pspt_${crypto.randomUUID()}`,
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    operation,
    subscriberAddress: subscriber,
    feePayer: input.feePayer,
    unsignedTransaction: prepared.serialized,
    lastValidBlockHeight: prepared.lastValidBlockHeight ?? "0",
    createdBy: input.createdBy,
    initiatedByKeyId: input.initiatedByKeyId,
    createdAt: new Date().toISOString(),
  });
  if (created) return { subscription, transaction: created };
  // A concurrent build won the live slot: answer with it.
  const winner = await repo.getLivePreparedTransaction({
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    operation,
  });
  if (!winner) throw conflict("Subscription changed concurrently");
  return { subscription, transaction: winner };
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
    updatedAt: new Date().toISOString(),
  });
  return null;
}

async function saveAuthorizationAddresses(
  repo: PaymentSubscriptionsRepository,
  subscription: PaymentSubscriptionRow,
  addresses: {
    subscriberTokenAccount: Address;
    subscriptionPda: Address;
    subscriptionAuthorityAddress: Address;
  }
): Promise<PaymentSubscriptionRow> {
  if (
    subscription.subscriber_token_account === addresses.subscriberTokenAccount &&
    subscription.subscription_pda === addresses.subscriptionPda &&
    subscription.subscription_authority_address === addresses.subscriptionAuthorityAddress
  ) {
    return subscription;
  }
  const updated = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    ...addresses,
    expectedStatus: "pending_authorization",
    updatedAt: new Date().toISOString(),
  });
  if (!updated) throw conflict("Subscription changed concurrently");
  return updated;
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
    signedBytes = Uint8Array.from(Buffer.from(signedTransactionBase64, "base64"));
    decoded = getTransactionDecoder().decode(signedBytes);
  } catch {
    throw badRequest("signedTransaction is not a decodable Solana transaction");
  }
  const unsigned = getTransactionDecoder().decode(
    Uint8Array.from(Buffer.from(build.unsigned_transaction, "base64"))
  );
  if (Buffer.compare(Buffer.from(decoded.messageBytes), Buffer.from(unsigned.messageBytes)) !== 0) {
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
 * confirm. A transaction still landing when the wait ends is finished by the reconciler. Safe to
 * retry with the same bytes: a submitted build answers as it stands.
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
  settle: (rpc: SolanaRpc, subscription: PaymentSubscriptionRow) => Promise<PaymentSubscriptionRow>;
}): Promise<PreparedSubscriptionOperation> {
  const { c, env, repo, plan, build } = input;
  const key = { id: build.id, ...tenantOf(input.subscription) };
  if (build.status !== "built") {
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
  const allowed: Record<PaymentSubscriptionPreparedOperation, readonly string[]> = {
    authorize: ["pending_authorization"],
    cancel: ["active", "paused"],
    resume: ["canceling"],
  };
  if (!allowed[build.operation].includes(input.subscription.status)) {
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
  const feePayment = await createSponsor(env, input.subscription, build.operation);
  const audit = new AuditService(getDb(env));
  const intent = await audit.beginCritical(c, {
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
          const saved = await repo.recordPreparedTransactionSubmission({
            ...key,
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
            signature: refused,
            updatedAt: new Date().toISOString(),
          });
        },
      },
    });
  } catch (error) {
    await audit.completeCritical(c, intent, {
      status: "failure",
      metadata: { errorCode: error instanceof Error ? error.name : "UNCLASSIFIED_ERROR" },
    });
    throw error;
  }
  await audit.completeCritical(c, intent, { metadata: { signature } });

  const finished = await finishIfConfirmed(repo, rpc, key, signature);
  const subscription =
    finished?.status === "confirmed"
      ? await input.settle(rpc, input.subscription)
      : input.subscription;
  const current =
    finished ??
    (await repo.getPreparedTransactionById({ ...key, subscriptionId: input.subscription.id })) ??
    build;
  return { subscription, transaction: current };
}

/**
 * Waits briefly for a submitted transaction and records its outcome. A timeout leaves the build
 * `submitted` for the reconciler.
 */
async function finishIfConfirmed(
  repo: PaymentSubscriptionsRepository,
  rpc: SolanaRpc,
  key: { id: string; organizationId: string; projectId: string },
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
  return repo.finishPreparedTransaction({
    ...key,
    status: confirmation.err ? "failed" : "confirmed",
    error: confirmation.err ? "The transaction failed on chain" : null,
    finishedAt: new Date().toISOString(),
  });
}

/**
 * The activation rule, shared by submit and the reconciler: a pending subscription becomes
 * `active` once its delegation exists on chain for this subscriber and plan, with the plan's
 * terms, not canceled. The period clock comes from the chain, which enforces it; the first
 * collection is due at once (charge at signup).
 *
 * @returns The subscription, `active` when the delegation was found, otherwise as it was.
 */
export async function settleSubscriptionAuthorization(input: {
  repo: PaymentSubscriptionsRepository;
  rpc: SolanaRpc;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  authorizationSignature: string | null;
}): Promise<PaymentSubscriptionRow> {
  const { repo, rpc, subscription, plan } = input;
  if (subscription.status !== "pending_authorization") return subscription;
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const delegation = await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
  });
  if (!delegation.exists) return subscription;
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
    return subscription;
  }
  if (expiresAtTs !== 0n) {
    // Canceled before SDP saw it active: the reconciler records the cancel.
    return subscription;
  }
  const periodStart = new Date(Number(currentPeriodStartTs) * 1000).toISOString();
  const activated = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    status: "active",
    subscriptionPda,
    authorizationSignature: input.authorizationSignature ?? subscription.authorization_signature,
    currentPeriodStartAt: periodStart,
    nextCollectionDueAt: periodStart,
    expectedStatus: "pending_authorization",
    updatedAt: new Date().toISOString(),
  });
  return activated ?? subscription;
}
