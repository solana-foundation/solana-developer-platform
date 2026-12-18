import { createClusterRpc } from "@sdp/rpc/factory";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import {
  isPaymentSubscriptionPlanTransition,
  PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES,
} from "@sdp/types/payments";
import { type Address, type Signature, signature, type TransactionSigner } from "@solana/kit";
import {
  fetchMaybePlan,
  getCreatePlanOverlayInstructionAsync,
  type Plan,
  PlanStatus,
  ZERO_ADDRESS,
} from "@solana/subscriptions";
import { getDb } from "@/db/client";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { AppError, badRequest, conflict, internalError, serviceUnavailable } from "@/lib/errors";
import { logEvent } from "@/runtime/money-path-events";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import {
  confirmSubscriptionSignature,
  derivePlanAddresses,
  readSavedSend,
  resolvePlanRuntime,
  sendCustodySignedSubscriptionInstructions,
  subscriptionProgramMetadataUri,
} from "@/services/payments/recurring-payments/shared";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

const ACTIVATION_IN_FLIGHT =
  "This plan's activation was sent and has not landed yet. Retry once it settles.";
const DESTINATION_NOT_LIVE =
  "The plan's destination is no longer active. Set a live destination before activating it.";
const ACTIVATION_CLAIMED = "This plan is being activated. Retry once that activation settles.";
/**
 * How long an activation holds its claim before another may take it over, or the reconciler
 * settle it. It outlasts the custody signing bound, so a claim is only taken from an activation
 * that died holding it.
 */
export const ACTIVATION_CLAIM_TTL_MS =
  PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES.activating.staleAfterMs;

/**
 * Activates a direct subscription plan (PRO-2493): SDP signs `createPlan` with the plan's owner
 * wallet, sponsors it, and turns the plan `active` only after it reads the plan account back with
 * the terms, destination and puller the row holds. The send is saved before it leaves, so a
 * retry after a crash or a lost reply settles that send instead of sending a second one.
 *
 * @param input.plan - The plan, loaded in the caller's project.
 * @param input.ownerWallet - The plan's owner wallet, resolved from the caller's wallet scope.
 * The plan is `activating` from its claim, just before custody signs, and `activation_sent` once
 * the send is saved, until the plan account reads back (`active`) or the activation ends without
 * a send that may land (`draft`).
 *
 * @returns The plan, `active`.
 * @throws AppError `CONFLICT` when the plan is archived, another activation holds it, or its
 *   saved send has not settled yet; `BAD_REQUEST` when it has no destination, no puller, or a
 *   puller that is its owner wallet.
 */
export async function activateSubscriptionPlan(input: {
  env: Env;
  repo: PaymentSubscriptionsRepository;
  plan: PaymentSubscriptionPlanRow;
  ownerWallet: CustodyWallet;
  /** The plan's puller wallet; null when the plan names none, which activation refuses. */
  pullerWallet: CustodyWallet | null;
}): Promise<PaymentSubscriptionPlanRow> {
  const { env, repo, ownerWallet } = input;
  let plan = input.plan;
  if (plan.status === "active") {
    return plan;
  }
  const terms = await activationTerms(plan, ownerWallet, input.pullerWallet);
  const rpc = createClusterRpc();

  // The row whose terms this activation reads back. A PATCH that lands after this read changes
  // `updated_at`, so the send and the activation below match nothing instead of adopting it.
  let expectedUpdatedAt = plan.updated_at;
  let onChain = await fetchMaybePlan(rpc, terms.planPda, { commitment: "confirmed" });
  if (!onChain.exists && plan.status === "activation_sent") {
    onChain = await settleSavedActivationSend(rpc, plan, terms.planPda);
  }

  if (!onChain.exists) {
    // The custody signer decides before anything is written, a cleared send included.
    const ownerSigner = await new CustodyRuntimeTargets(getDb(env), env).signer<"subscriptions">(
      {
        organizationId: plan.organization_id,
        projectId: plan.project_id,
        custodyWalletId: ownerWallet.id,
      },
      "subscriptions.plan_activate"
    );
    if (plan.status === "activation_sent") {
      // The chain proved that send never landed, or landed and failed.
      const cleared = await repo.clearPlanActivationSend({
        ...planKey(plan),
        signature: savedActivationSend(plan).signature,
        updatedAt: new Date().toISOString(),
      });
      if (cleared === null) {
        throw conflict("Subscription plan changed concurrently");
      }
      plan = cleared;
      expectedUpdatedAt = cleared.updated_at;
    }
    const sent = await sendCreatePlan({
      env,
      repo,
      plan,
      ownerWallet,
      ownerSigner,
      terms,
      expectedUpdatedAt,
    });
    expectedUpdatedAt = sent.expectedUpdatedAt;
    await confirmSubscriptionSignature(
      sent.signature,
      "Subscription plan creation failed on chain"
    );
    onChain = await fetchMaybePlan(rpc, terms.planPda, { commitment: "confirmed" });
    if (!onChain.exists) {
      throw serviceUnavailable(ACTIVATION_IN_FLIGHT);
    }
  }

  assertOnChainPlanMatches(onChain.data, {
    owner: terms.owner,
    mint: terms.runtime.mint,
    amount: terms.runtime.amountBaseUnits,
    periodHours: BigInt(plan.period_hours),
    destination: terms.destination,
    puller: terms.puller,
  });
  const activated = await repo.markPlanActive({
    ...planKey(plan),
    expectedUpdatedAt,
    planPda: terms.planPda,
    programPlanCreatedAt: onChain.data.data.terms.createdAt.toString(),
    pullerCustodyWalletId: terms.pullerWallet.id,
    activatedAt: new Date().toISOString(),
  });
  if (activated === null) {
    // A concurrent activation of the same send may have won: its answer is this one's too.
    const current = await repo.getPlanById(planKey(plan));
    if (current?.status === "active" && current.plan_pda === terms.planPda) return current;
    throw conflict("Subscription plan changed concurrently");
  }
  return activated;
}

function planKey(plan: PaymentSubscriptionPlanRow) {
  return { planId: plan.id, organizationId: plan.organization_id, projectId: plan.project_id };
}

type ActivationTerms = Awaited<ReturnType<typeof activationTerms>>;

/** The draft's on-chain terms, after the checks that refuse it before anything is read. */
async function activationTerms(
  plan: PaymentSubscriptionPlanRow,
  ownerWallet: CustodyWallet,
  pullerWallet: CustodyWallet | null
) {
  // A draft, or one an activation holds: a retry settles that activation's send.
  if (!isPaymentSubscriptionPlanTransition(plan.status, "active")) {
    throw conflict("Only a draft subscription plan can be activated");
  }
  if (plan.destination_address === null) {
    throw badRequest("Set the plan's destination before activating it");
  }
  // The owner can change the plan's pullers, so its custody approval stays with people; the puller
  // only pulls, so its custody can sign on a standing rule. One wallet cannot be both.
  if (pullerWallet === null || plan.puller_address === null) {
    throw badRequest("Set a puller wallet before activating the plan");
  }
  if (plan.puller_address === plan.owner_address || pullerWallet.id === ownerWallet.id) {
    throw badRequest("The plan's puller wallet must be a different wallet from its owner");
  }
  const { owner, planId, planPda } = await derivePlanAddresses(plan);
  if (ownerWallet.publicKey !== owner) {
    throw conflict("The plan's owner wallet no longer matches its owner address");
  }
  const puller = assertValidAddress(plan.puller_address, "pullerAddress");
  if (pullerWallet.publicKey !== puller) {
    throw conflict("The plan's collector wallet no longer matches its address");
  }
  return {
    owner,
    planId,
    planPda,
    pullerWallet,
    destination: assertValidAddress(plan.destination_address, "destinationAddress"),
    puller,
    runtime: await resolvePlanRuntime(plan),
  };
}

/** What the reconciler did with a plan an activation left in flight. */
export type StaleActivationOutcome =
  | "released"
  | "activated"
  | "cleared"
  | "returned"
  | "pending"
  | "changed";

/**
 * Settles a plan an activation left in flight past {@link ACTIVATION_CLAIM_TTL_MS} (the
 * reconciler's turn; it signs nothing). An `activating` claim saved no send, so it is released to
 * `draft`. For an `activation_sent` plan the chain decides: a plan account with the row's terms
 * makes it `active`; an account absent once the send provably never landed (or landed and failed)
 * clears the send back to `draft`; a send that may still land is left for a later run. An account
 * that cannot be adopted (other terms, or no collector saved to adopt it with) is never adopted:
 * past the timeout the plan goes back to `draft` with an error logged, so a person can retry or
 * archive it.
 *
 * @returns What it did; `changed` when the row moved on before the write.
 */
export async function recoverStaleActivation(input: {
  repo: PaymentSubscriptionsRepository;
  rpc: SolanaRpc;
  plan: PaymentSubscriptionPlanRow;
}): Promise<StaleActivationOutcome> {
  const { repo, rpc, plan } = input;
  const key = planKey(plan);
  switch (plan.status) {
    case "activating": {
      if (plan.activation_claimed_at === null) {
        throw internalError(`Subscription plan ${plan.id} is activating without a claim`);
      }
      const released = await repo.releasePlanActivationClaim({
        ...key,
        claimedAt: plan.activation_claimed_at,
      });
      return released === null ? "changed" : "released";
    }
    case "activation_sent":
      return recoverSentActivation(repo, rpc, plan);
    default:
      throw internalError(`Subscription plan ${plan.id} is ${plan.status}, not in flight`);
  }
}

async function recoverSentActivation(
  repo: PaymentSubscriptionsRepository,
  rpc: SolanaRpc,
  plan: PaymentSubscriptionPlanRow
): Promise<StaleActivationOutcome> {
  const key = planKey(plan);
  const send = savedActivationSend(plan);
  const { owner, planPda } = await derivePlanAddresses(plan);
  let onChain = await fetchMaybePlan(rpc, planPda, { commitment: "confirmed" });
  if (!onChain.exists) {
    const outcome = await readSavedSend(rpc, send);
    switch (outcome) {
      case "pending":
        return "pending";
      case "succeeded":
        onChain = await fetchMaybePlan(rpc, planPda, { commitment: "confirmed" });
        if (!onChain.exists) return "pending";
        break;
      case "failed":
      case "expired": {
        const cleared = await repo.clearPlanActivationSend({
          ...key,
          signature: send.signature,
          updatedAt: new Date().toISOString(),
        });
        return cleared === null ? "changed" : "cleared";
      }
      default: {
        const exhaustive: never = outcome;
        throw internalError(`Unknown saved send outcome: ${exhaustive}`);
      }
    }
  }
  if (plan.destination_address === null) {
    throw internalError(`Subscription plan ${plan.id} is activating without a destination`);
  }
  // Saved by the claim. A claim made before it was saved has none, and the reconciler cannot
  // resolve a collector: the plan goes back to a person, whose activate retry resolves one and
  // adopts the account from `draft`.
  if (plan.puller_custody_wallet_id === null) {
    return returnUnsettledActivation(repo, plan, "no_collector");
  }
  const runtime = await resolvePlanRuntime(plan);
  try {
    assertOnChainPlanMatches(onChain.data, {
      owner,
      mint: runtime.mint,
      amount: runtime.amountBaseUnits,
      periodHours: BigInt(plan.period_hours),
      destination: assertValidAddress(plan.destination_address, "destinationAddress"),
      puller: assertValidAddress(plan.puller_address ?? plan.owner_address, "pullerAddress"),
    });
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    // An account with other terms is never adopted: the plan goes back to a person.
    return returnUnsettledActivation(repo, plan, "terms_mismatch");
  }
  const activated = await repo.markPlanActive({
    ...key,
    expectedUpdatedAt: plan.updated_at,
    planPda,
    programPlanCreatedAt: onChain.data.data.terms.createdAt.toString(),
    pullerCustodyWalletId: plan.puller_custody_wallet_id,
    activatedAt: new Date().toISOString(),
  });
  return activated === null ? "changed" : "activated";
}

/**
 * Returns an `activation_sent` plan recovery cannot settle to `draft`, past its in-flight
 * timeout, forgetting the send and the claim, and logs an error: a person retries the activation
 * (which refuses an on-chain account with other terms) or archives the plan.
 */
async function returnUnsettledActivation(
  repo: PaymentSubscriptionsRepository,
  plan: PaymentSubscriptionPlanRow,
  reason: "terms_mismatch" | "no_collector"
): Promise<StaleActivationOutcome> {
  logEvent("error", {
    event: "sdp_api_subscription_plan_activation_unsettled",
    organization_id: plan.organization_id,
    project_id: plan.project_id,
    plan_id: plan.id,
    reason,
  });
  const returned = await repo.clearPlanActivationSend({
    ...planKey(plan),
    signature: savedActivationSend(plan).signature,
    updatedAt: new Date().toISOString(),
  });
  return returned === null ? "changed" : "returned";
}

/** The saved `createPlan` send an `activation_sent` plan holds, with its blockhash window. */
function savedActivationSend(plan: PaymentSubscriptionPlanRow) {
  if (plan.activation_signature === null || plan.activation_last_valid_block_height === null) {
    throw internalError(`Subscription plan ${plan.id} saved a send without its blockhash window`);
  }
  return {
    signature: signature(plan.activation_signature),
    lastValidBlockHeight: BigInt(plan.activation_last_valid_block_height),
  };
}

/**
 * Settles a saved `createPlan` send whose plan the chain does not show yet, through the same
 * absence proof recurring payments use: a send that landed answers with the plan account; one
 * that may still land refuses; one the chain proved never landed, or landed and failed, answers
 * with the account absent, so a new send may replace it.
 */
async function settleSavedActivationSend(
  rpc: ReturnType<typeof createClusterRpc>,
  plan: PaymentSubscriptionPlanRow,
  planPda: Address
): Promise<Awaited<ReturnType<typeof fetchMaybePlan>>> {
  const outcome = await readSavedSend(rpc, savedActivationSend(plan));
  switch (outcome) {
    case "pending":
      throw conflict(ACTIVATION_IN_FLIGHT);
    case "succeeded": {
      // It landed: the plan account is there, though this read may trail the node that saw it.
      const landed = await fetchMaybePlan(rpc, planPda, { commitment: "confirmed" });
      if (!landed.exists) throw serviceUnavailable(ACTIVATION_IN_FLIGHT);
      return landed;
    }
    case "failed":
    case "expired":
      return { exists: false, address: planPda };
  }
}

/**
 * Claims the draft, then has its owner wallet sign `createPlan` and sends it, saving the send
 * before it leaves. One activation at a time asks custody to sign: a second request meets the
 * claim and stops before custody, so the provider never sees two approvals for one plan.
 */
async function sendCreatePlan(input: {
  env: Env;
  repo: PaymentSubscriptionsRepository;
  plan: PaymentSubscriptionPlanRow;
  ownerWallet: CustodyWallet;
  ownerSigner: TransactionSigner;
  terms: ActivationTerms;
  expectedUpdatedAt: string;
}): Promise<{ signature: Signature; expectedUpdatedAt: string }> {
  const { env, repo, plan, ownerWallet, ownerSigner, terms } = input;
  const key = planKey(plan);
  const instruction = await getCreatePlanOverlayInstructionAsync({
    amount: terms.runtime.amountBaseUnits,
    destinations: [terms.destination],
    endTs: 0n,
    metadataUri: subscriptionProgramMetadataUri(plan.metadata_uri),
    mint: terms.runtime.mint,
    owner: ownerSigner,
    periodHours: BigInt(plan.period_hours),
    planId: terms.planId,
    pullers: [terms.puller],
    tokenProgram: terms.runtime.tokenProgram,
  });
  // Checked again when the send is saved, so a destination archived while custody signs stops it.
  if (!(await repo.isDirectPlanDestinationLive(key))) {
    throw conflict(DESTINATION_NOT_LIVE);
  }
  const claimedAt = new Date();
  const claimToken = claimedAt.toISOString();
  const claimed = await repo.claimPlanActivation({
    ...key,
    expectedUpdatedAt: input.expectedUpdatedAt,
    claimedAt: claimToken,
    staleBefore: new Date(claimedAt.getTime() - ACTIVATION_CLAIM_TTL_MS).toISOString(),
    pullerCustodyWalletId: terms.pullerWallet.id,
  });
  if (claimed === null) {
    throw conflict(ACTIVATION_CLAIMED);
  }
  let expectedUpdatedAt = claimed.updated_at;
  let sendSaved = false;
  try {
    const sent = await sendCustodySignedSubscriptionInstructions<"subscriptions">({
      env,
      movement: "subscriptions.plan_activate",
      organizationId: plan.organization_id,
      projectId: plan.project_id,
      sourceWallet: ownerWallet,
      sourceSigner: ownerSigner,
      instructions: [instruction],
      submissionStore: {
        persistSigned: async ({ signature: saved, lastValidBlockHeight }) => {
          const row = await repo.recordPlanActivationSend({
            ...key,
            signature: saved,
            lastValidBlockHeight,
            claimedAt: claimToken,
            expectedUpdatedAt,
            updatedAt: new Date().toISOString(),
          });
          if (row === null) {
            throw conflict(
              (await repo.isDirectPlanDestinationLive(key))
                ? "Subscription plan changed concurrently"
                : DESTINATION_NOT_LIVE
            );
          }
          expectedUpdatedAt = row.updated_at;
          sendSaved = true;
        },
        markStarted: async () => {},
        hasStarted: async () => false,
        clearSigned: async (refused) => {
          await repo.clearPlanActivationSend({
            ...key,
            signature: refused,
            updatedAt: new Date().toISOString(),
          });
        },
      },
    });
    return { signature: sent, expectedUpdatedAt };
  } catch (error) {
    // Ended before a send was saved (a refusal or a failed signing): free the plan now. A failed
    // release is reported; the claim then frees itself once it is stale.
    if (!sendSaved) {
      await repo.releasePlanActivationClaim({ ...key, claimedAt: claimToken }).catch((release) => {
        logEvent("error", {
          event: "sdp_api_subscription_plan_activation_claim_release_failed",
          organization_id: plan.organization_id,
          project_id: plan.project_id,
          plan_id: plan.id,
          reason: release instanceof Error ? release.name : "unknown",
        });
      });
    }
    throw error;
  }
}

/**
 * The plan account must carry exactly what the row holds: SDP pulls only into the row's
 * destination and only with the row's puller, so an account at the same address with other
 * terms is never adopted.
 *
 * @throws AppError `CONFLICT` naming the first field that differs.
 */
export function assertOnChainPlanMatches(
  onChain: Plan,
  expected: {
    owner: Address;
    mint: Address;
    amount: bigint;
    periodHours: bigint;
    destination: Address;
    puller: Address;
  }
): void {
  const listed = (addresses: readonly Address[]) =>
    addresses.filter((entry) => entry !== ZERO_ADDRESS);
  const mismatch = (field: string) =>
    conflict(`The on-chain plan's ${field} does not match this plan`, { field });
  if (onChain.owner !== expected.owner) throw mismatch("owner");
  if (onChain.status !== PlanStatus.Active) throw mismatch("status");
  if (onChain.data.mint !== expected.mint) throw mismatch("mint");
  if (onChain.data.terms.amount !== expected.amount) throw mismatch("amount");
  if (onChain.data.terms.periodHours !== expected.periodHours) throw mismatch("periodHours");
  if (onChain.data.endTs !== 0n) throw mismatch("endTs");
  const destinations = listed(onChain.data.destinations);
  if (destinations.length !== 1 || destinations[0] !== expected.destination) {
    throw mismatch("destinations");
  }
  const pullers = listed(onChain.data.pullers);
  if (pullers.length !== 1 || pullers[0] !== expected.puller) {
    throw mismatch("pullers");
  }
}
