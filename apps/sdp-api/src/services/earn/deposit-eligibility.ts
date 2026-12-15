import { supportsDepositEligibility } from "@sdp/earn/capabilities";
import type {
  EarnDepositEligibilityInput,
  EarnRuntimeContext,
  EarnVaultProvider,
} from "@sdp/earn/types";
import { RpcUnavailableError } from "@sdp/rpc/errors";
import { isRpcUpstreamUnavailable } from "@sdp/rpc/transient";
import {
  EARN_DEPOSIT_INELIGIBLE,
  EARN_DEPOSIT_INELIGIBLE_MESSAGE,
  type EarnDepositEligibility,
} from "@sdp/types/earn-deposit-eligibility";
import { type DatabaseBindings, getDb } from "@/db/client";
import { createPostgresEarnOnboardingRepository } from "@/db/repositories/earn-onboarding.repository.postgres";
import { conflict } from "@/lib/errors";
import { rethrowVaultProviderFailure } from "@/services/earn/vault-refusals";

type WalletEligibilityInput = Omit<EarnDepositEligibilityInput, "customer">;

/** Preparation accepts arbitrary owner addresses, so never expose a restriction here. */
export function depositIneligible(
  provider: EarnVaultProvider["provider"],
  owner: string,
  reason?: string
) {
  return conflict(reason ?? EARN_DEPOSIT_INELIGIBLE_MESSAGE, {
    provider,
    owner,
    reason: EARN_DEPOSIT_INELIGIBLE,
  });
}

/**
 * The provider-side eligibility gate for vault MONEY-IN, capability-dispatched
 * (never a provider-id check) and shared by both deposit paths — custody-signed
 * and wallet — so the rule cannot drift between them.
 *
 * Exists for regulated instruments (WisdomTree): settlement pays out fund
 * tokens whose transfer hook refuses any wallet the issuer has not verified,
 * so a deposit from an ineligible wallet is USDC that leaves and nothing that
 * can come back. A provider without the capability is simply not gated —
 * today's behavior for every permissionless vault.
 *
 * MONEY-IN ONLY (ADR 0002): no exit path may ever call this. A wallet holding
 * the instrument proved its eligibility on-chain, and money out must never
 * inherit a money-in gate.
 */
export async function assertVaultDepositEligible(
  client: EarnVaultProvider,
  runtime: EarnRuntimeContext,
  input: WalletEligibilityInput,
  customerScope?: { organizationId: string; projectId: string; database: DatabaseBindings }
): Promise<void> {
  const verdict = await readVaultDepositEligibility(client, runtime, input, customerScope);
  if (!verdict.eligible) {
    throw depositIneligible(client.provider, input.owner, verdict.reason);
  }
}

/** The dashboard's advisory read and money-in admission use the same live verdict. */
export async function readVaultDepositEligibility(
  client: EarnVaultProvider,
  runtime: EarnRuntimeContext,
  input: WalletEligibilityInput,
  customerScope?: { organizationId: string; projectId: string; database: DatabaseBindings }
): Promise<EarnDepositEligibility> {
  if (!supportsDepositEligibility(client)) {
    return { eligible: true };
  }
  let customer: { moderatorReference: string; customerReference: string } | undefined;
  if (client.depositEligibilityCustomerScope !== undefined) {
    const reason = client.depositEligibilityCustomerScope.ineligibleReason;
    if (customerScope === undefined) return { eligible: false, reason };
    const row = await createPostgresEarnOnboardingRepository(
      getDb(customerScope.database)
    ).findByWallet(
      {
        ...customerScope,
        environment: runtime.environment,
        // The onboarding tables are provider-scoped: another provider's
        // verification of the same wallet never satisfies this gate.
        provider: client.provider,
      },
      input.owner
    );
    if (row === null || row.organization_guid === null) return { eligible: false, reason };
    customer = { moderatorReference: row.moderator_guid, customerReference: row.organization_guid };
  }
  try {
    return customer === undefined
      ? await client.checkDepositEligibility(runtime, input)
      : await client.checkDepositEligibility(runtime, { ...input, customer });
  } catch (error) {
    if (error instanceof RpcUnavailableError || isRpcUpstreamUnavailable(error)) throw error;
    // A verdict reads live issuer state, so an unreadable compliance config is
    // an outage with the documented retryable 503 — not an internal 500. All
    // three callers (admission, preparation, the advisory read) share this
    // translation, so they answer the same failure in the same words.
    rethrowVaultProviderFailure(error);
  }
}
