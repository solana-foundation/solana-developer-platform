import type { FeePaymentPort } from "@sdp/fee-payment/port";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { CustodyProvider } from "@sdp/types/custody";
import type { MovementOf } from "@sdp/types/movements";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { findEarnProviderId } from "@sdp/types/provider-access";
import { type Address, isAddress } from "@solana/kit";
import { z } from "zod";
import { isEarnVaultSponsorshipEnabled } from "@/lib/feature-flags";
import {
  custodyProviderCanUseSponsorship,
  custodyWalletExecutionProfile,
} from "@/services/custody/execution-mode";
import { PREFUND_PROVIDERS } from "@/services/sponsor-lamport-transfers";
import {
  createSponsorshipFeePayment,
  resolveProjectSponsorshipScope,
} from "@/services/sponsorship.service";
import type { Env } from "@/types/env";
import type { VaultDeadline } from "./vault-deadline";

const feeAddress = z.custom<Address>((value) => typeof value === "string" && isAddress(value));
const feePaymentPort = z.custom<FeePaymentPort>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "providerId" in value &&
    typeof value.providerId === "string" &&
    "getFeePayer" in value &&
    typeof value.getFeePayer === "function" &&
    // biome-ignore lint/security/noSecrets: FeePaymentPort method name
    "signAsFeePayer" in value &&
    typeof value.signAsFeePayer === "function" &&
    "getSponsorshipConfiguration" in value &&
    typeof value.getSponsorshipConfiguration === "function"
);

/**
 * Who pays for an Earn vault movement, decided once per request.
 *
 * ── Why one value instead of three decisions ────────────────────────────────
 * Sponsorship touches three places that must agree, and disagreement is silent
 * rather than loud:
 *
 *   1. the compile-time transaction fee payer,
 *   2. the `rentPayer` handed to the provider's builder, which lands INSIDE the
 *      instruction accounts and funds the share ATA a first deposit creates,
 *   3. the fee payer used to SIMULATE, because simulation enforces that the fee
 *      payer can pay. A zero-SOL wallet simulated as its own fee payer fails
 *      with `AccountNotFound` and no logs, before signing is ever reached.
 *
 * Passing one resolved value to all three makes "sponsor pays the fee but the
 * wallet still funds rent" unrepresentable, which was the actual bug: fees were
 * sponsored while a wallet holding zero SOL still could not make a first
 * deposit.
 *
 * ── Why the sponsor address is captured here ────────────────────────────────
 * `getFeePayer()` is a network call. Resolving it once, before the provider
 * builds, is what lets the same address be both the rent payer (needed at BUILD
 * time, because it is embedded in the instructions) and the fee payer (needed at
 * COMPILE time). Signing no longer makes the call at all.
 *
 * One sponsor identity fills both roles, or neither does. Solana deduplicates
 * account keys, so an address that is both the fee payer and a writable signer
 * inside an instruction occupies ONE signature slot: a single
 * `signAsFeePayer` satisfies both roles, with no second key and no second round
 * trip. A sponsor rent payer WITHOUT a sponsor fee payer would instead need a
 * second real signature that SDP cannot produce, which is why these never split.
 */
export const vaultFeeModeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sponsored"), feePayment: feePaymentPort, sponsor: feeAddress }),
  /**
   * A fee payer the API CALLER named and will co-sign itself (the partner
   * fee payer on the wallet builds, PRO-1722). SDP holds no signer
   * for it and no paymaster stands behind it: the compiled transaction simply
   * requires its signature alongside the owner's. The same one-identity rule
   * as sponsorship applies — this address is also the rent payer, or rent
   * stays with the owner.
   */
  z.object({ kind: z.literal("caller-provided"), feePayer: feeAddress }),
  z.object({ kind: z.literal("wallet-pays") }),
  z.object({
    kind: z.literal("provider-executed"),
    additionalTransactionBytes: z.number().int().nonnegative(),
  }),
]);
export type VaultFeeMode = z.infer<typeof vaultFeeModeSchema>;

export interface ResolveVaultSponsorshipInput {
  /** The movement the sponsored transaction serves (HOO-1955). */
  movement: MovementOf<"earn">;
  provider: EarnProviderId | undefined;
  swapLeg?: boolean;
  /** The signing wallet's address: the only account a prefund may pay. */
  owner: Address;
  organizationId: string;
  projectId: string;
  /** Null only for explicit owner sponsorship. All external owners share the project quota. */
  walletId: string | null;
  deadline: VaultDeadline;
}

/** Position projections use the same wallet capability as fee preparation and the sponsor waist. */
export function isEarnPositionFeeSponsored(
  env: Env,
  provider: string,
  custodyWallet: { provider: CustodyProvider } | undefined
): boolean {
  return (
    custodyWallet !== undefined &&
    custodyProviderCanUseSponsorship(custodyWallet.provider) &&
    isEarnVaultSponsorshipEnabled(env, {
      cluster: currentClusterScope().cluster,
      provider: findEarnProviderId(provider),
      movement: "earn.withdraw",
    })
  );
}

/**
 * Decide who pays, and resolve the sponsor when that is SDP.
 *
 * CALL THIS AFTER the idempotency replay short-circuit, never before. A replay
 * is a pure durable read that must keep answering during a paymaster or RPC
 * outage; resolving sponsorship first would make a already-signed movement
 * un-returnable exactly when a caller is retrying.
 *
 * The movement executes on the open cluster scope's cluster, never the
 * process's default network, and the sponsor reads the same scope. Fail-closed
 * by construction: an ineligible movement answers `wallet-pays` before Kora
 * is called. The shared sponsorship boundary owns the budget reservation and
 * Kora usage identity in managed deployments.
 */
export async function resolveVaultSponsorship(
  env: Env,
  input: ResolveVaultSponsorshipInput
): Promise<VaultFeeMode> {
  const { cluster } = currentClusterScope();
  if (input.walletId === null) {
    // Never use a caller-selected address as a fresh quota identity.
    if (
      !env.EARN_EMBEDDED_SPONSORSHIP_PROJECT_IDS?.split(",").some(
        (id) => id.trim() === input.projectId
      )
    )
      return { kind: "wallet-pays" };
  } else {
    const execution = await custodyWalletExecutionProfile(env, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      custodyWalletId: input.walletId,
      movement: input.movement,
    });
    if (execution.mode === "async")
      return {
        kind: "provider-executed",
        additionalTransactionBytes: execution.additionalTransactionBytes,
      };
  }
  if (
    !isEarnVaultSponsorshipEnabled(env, {
      cluster,
      provider: input.provider,
      movement: input.movement,
      swapLeg: input.swapLeg,
    })
  ) {
    return { kind: "wallet-pays" };
  }
  const feePayment = createSponsorshipFeePayment<"earn">(
    env,
    await resolveProjectSponsorshipScope(env, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      actor:
        input.walletId === null
          ? { type: "project", id: input.projectId }
          : { type: "wallet", id: input.walletId },
    }),
    input.movement,
    { custodyWalletId: input.walletId },
    input.provider !== undefined && PREFUND_PROVIDERS.has(input.provider)
      ? { provider: input.provider, owner: input.owner }
      : null
  );
  const sponsor = await input.deadline.run("Resolving the sponsored fee payer", () =>
    feePayment.getFeePayer()
  );
  if (input.walletId === null && sponsor === input.owner) return { kind: "wallet-pays" };
  return { kind: "sponsored", feePayment, sponsor };
}

/**
 * The address that funds rent for accounts a plan creates, as the neutral
 * provider contract wants it: a plain address, or undefined to let the owner pay.
 *
 * A provider client turns this into whatever signer shape its own SDK needs. The
 * plan that comes back is plain data with no signer objects, so only the
 * writable+signer ROLE survives to compile time and the paymaster supplies the
 * signature.
 */
export function vaultRentPayer(fee: VaultFeeMode): Address | undefined {
  // Exhaustive on purpose: a new fee mode falling through to "the owner pays
  // rent" is exactly the silent split the header above rules out.
  switch (fee.kind) {
    case "sponsored":
      return fee.sponsor;
    case "caller-provided":
      return fee.feePayer;
    case "provider-executed":
    case "wallet-pays":
      return undefined;
  }
}
