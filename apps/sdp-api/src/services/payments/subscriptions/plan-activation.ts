import { createClusterRpc } from "@sdp/rpc/factory";
import { getChainHeight } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import type { Address, Signature } from "@solana/kit";
import {
  fetchMaybePlan,
  getCreatePlanOverlayInstructionAsync,
  type Plan,
  PlanStatus,
  ZERO_ADDRESS,
} from "@solana/subscriptions";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { badRequest, conflict, internalError, serviceUnavailable } from "@/lib/errors";
import {
  confirmSubscriptionSignature,
  derivePlanAddresses,
  resolvePlanRuntime,
  sendCustodySignedSubscriptionInstructions,
  subscriptionProgramMetadataUri,
} from "@/services/payments/recurring-payments/shared";
import { createOrgSignerForCustodyWallet } from "@/services/solana/signer";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

const ACTIVATION_IN_FLIGHT =
  "This plan's activation was sent and has not landed yet. Retry once it settles.";
const ACTIVATION_CLAIMED = "This plan is being activated. Retry once that activation settles.";
/**
 * How long an activation holds its claim before another may take it over. It outlasts the
 * custody signing bound, so a claim is only taken from an activation that died holding it.
 */
const ACTIVATION_CLAIM_TTL_MS = 15 * 60 * 1000;

/**
 * Activates a direct subscription plan (PRO-2493): SDP signs `createPlan` with the plan's owner
 * wallet, sponsors it, and turns the plan `active` only after it reads the plan account back with
 * the terms, destination and puller the row holds. The send is saved before it leaves, so a
 * retry after a crash or a lost reply settles that send instead of sending a second one.
 *
 * @param input.plan - The plan, loaded in the caller's project.
 * @param input.ownerWallet - The plan's owner wallet, resolved from the caller's wallet scope.
 * @returns The plan, `active`.
 * @throws AppError `CONFLICT` when the plan is archived, a recurring payment uses it, or its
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
  const { env, repo, ownerWallet, pullerWallet } = input;
  let plan = input.plan;
  if (plan.status === "active") {
    return plan;
  }
  if (plan.status !== "draft") {
    throw conflict("Only a draft subscription plan can be activated");
  }
  const key = {
    planId: plan.id,
    organizationId: plan.organization_id,
    projectId: plan.project_id,
  };
  if (await repo.isRecurringPaymentPlan(key)) {
    throw conflict("A recurring payment uses this plan; it cannot be activated directly");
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
  const destination = assertValidAddress(plan.destination_address, "destinationAddress");
  const puller = assertValidAddress(plan.puller_address, "pullerAddress");
  if (pullerWallet.publicKey !== puller) {
    throw conflict("The plan's collector wallet no longer matches its address");
  }
  const runtime = await resolvePlanRuntime(plan);
  const rpc = createClusterRpc();

  // The row whose terms this activation reads back. A PATCH that lands after this read changes
  // `updated_at`, so the send and the activation below match nothing instead of adopting it.
  let expectedUpdatedAt = plan.updated_at;
  let onChain = await fetchMaybePlan(rpc, planPda, { commitment: "confirmed" });
  if (!onChain.exists && plan.activation_signature !== null) {
    // A saved send may still land: wait for its blockhash to expire before sending another.
    if (plan.activation_last_valid_block_height === null) {
      throw internalError(`Subscription plan ${plan.id} saved a send without its blockhash window`);
    }
    const lastValid = BigInt(plan.activation_last_valid_block_height);
    if ((await getChainHeight(rpc, "confirmed")).blockHeight <= lastValid) {
      throw conflict(ACTIVATION_IN_FLIGHT);
    }
    onChain = await fetchMaybePlan(rpc, planPda, { commitment: "confirmed" });
  }

  if (!onChain.exists) {
    // The custody signer decides before anything is written, a cleared send included.
    const ownerSigner = await createOrgSignerForCustodyWallet<"subscriptions">(
      env,
      plan.organization_id,
      plan.project_id,
      ownerWallet.id,
      "subscriptions.plan_activate"
    );
    if (plan.activation_signature !== null) {
      // Its blockhash expired and the plan never appeared: that send never landed.
      const cleared = await repo.clearPlanActivationSend({
        ...key,
        signature: plan.activation_signature,
        updatedAt: new Date().toISOString(),
      });
      if (cleared === null) {
        throw conflict("Subscription plan changed concurrently");
      }
      plan = cleared;
      expectedUpdatedAt = cleared.updated_at;
    }
    const instruction = await getCreatePlanOverlayInstructionAsync({
      amount: runtime.amountBaseUnits,
      destinations: [destination],
      endTs: 0n,
      metadataUri: subscriptionProgramMetadataUri(plan.metadata_uri),
      mint: runtime.mint,
      owner: ownerSigner,
      periodHours: BigInt(plan.period_hours),
      planId,
      pullers: [puller],
      tokenProgram: runtime.tokenProgram,
    });
    // One activation at a time asks custody to sign: a second request meets the claim and
    // stops here, so the provider never sees two approvals for one plan.
    const claimedAt = new Date();
    const claimToken = claimedAt.toISOString();
    const claimed = await repo.claimPlanActivation({
      ...key,
      expectedUpdatedAt,
      claimedAt: claimToken,
      staleBefore: new Date(claimedAt.getTime() - ACTIVATION_CLAIM_TTL_MS).toISOString(),
    });
    if (claimed === null) {
      throw conflict(ACTIVATION_CLAIMED);
    }
    expectedUpdatedAt = claimed.updated_at;
    let sendSaved = false;
    const sendInstructions = () =>
      sendCustodySignedSubscriptionInstructions<"subscriptions">({
        env,
        movement: "subscriptions.plan_activate",
        organizationId: plan.organization_id,
        projectId: plan.project_id,
        sourceWallet: ownerWallet,
        sourceSigner: ownerSigner,
        instructions: [instruction],
        submissionStore: {
          persistSigned: async ({ signature: sent, lastValidBlockHeight }) => {
            const saved = await repo.recordPlanActivationSend({
              ...key,
              signature: sent,
              lastValidBlockHeight,
              claimedAt: claimToken,
              expectedUpdatedAt,
              updatedAt: new Date().toISOString(),
            });
            if (saved === null) {
              throw conflict("Subscription plan changed concurrently");
            }
            expectedUpdatedAt = saved.updated_at;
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
    let signature: Signature;
    try {
      signature = await sendInstructions();
    } catch (error) {
      // Ended before a send was saved (a refusal or a failed signing): free the plan now.
      if (!sendSaved) {
        await repo.releasePlanActivationClaim({ ...key, claimedAt: claimToken }).catch(() => null);
      }
      throw error;
    }
    await confirmSubscriptionSignature(signature, "Subscription plan creation failed on chain");
    onChain = await fetchMaybePlan(rpc, planPda, { commitment: "confirmed" });
    if (!onChain.exists) {
      throw serviceUnavailable(ACTIVATION_IN_FLIGHT);
    }
  }

  assertOnChainPlanMatches(onChain.data, {
    owner,
    mint: runtime.mint,
    amount: runtime.amountBaseUnits,
    periodHours: BigInt(plan.period_hours),
    destination,
    puller,
  });
  const activated = await repo.markPlanActive({
    ...key,
    expectedUpdatedAt,
    planPda,
    programPlanCreatedAt: onChain.data.data.terms.createdAt.toString(),
    pullerCustodyWalletId: pullerWallet.id,
    activatedAt: new Date().toISOString(),
  });
  if (activated === null) {
    throw conflict("Subscription plan changed concurrently");
  }
  return activated;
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
