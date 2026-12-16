import type { MovementId, MovementOf } from "@sdp/types/movements";
import type { SdpModule } from "@sdp/types/release-channels";
import { describe, expectTypeOf, it } from "vitest";
import {
  CustodyRuntimeTargets,
  type CustodyWalletRef,
} from "@/services/custody/signing/custody-runtime-target";
import { createIssuanceSponsor } from "@/services/issuance/sponsored-submitter";
import { sendSubscriptionInstructions } from "@/services/payments/recurring-payments/shared";
import { createPrivateChannelSigner } from "@/services/private-channels/wallet-access";
import { createSponsorshipFeePayment, type SponsorshipScope } from "@/services/sponsorship.service";
import type { Env } from "@/types/env";

declare const env: Env;
declare const custody: CustodyRuntimeTargets;
declare const ref: CustodyWalletRef;
declare const binding: Parameters<CustodyRuntimeTargets["proposalRecovery"]>[1];
declare const scope: SponsorshipScope;
declare const movement: MovementId;
declare const wallet: Parameters<typeof createPrivateChannelSigner>[3];
declare const subscription: Omit<Parameters<typeof sendSubscriptionInstructions>[0], "movement">;
const subject = { custodyWalletId: "wallet" };

/**
 * HOO-2098: each signing waist takes only the calling module's movements, so a
 * flow cannot pass another module's exit and skip admission.
 *
 * Type-only test file (`*.test-d.ts`): every assertion here — the
 * `@ts-expect-error` directives and the `expectTypeOf` checks — is enforced by
 * the type checker in `pnpm typecheck` (`tsc --noEmit`), and nothing here has
 * a runtime footprint. It deliberately does not run under `vitest run`, which
 * would otherwise report these as passing tests that executed no assertions.
 */
function waistMovementTypeChecks(): void {
  void custody.signer<"payments">(ref, "payments.transfer");
  // @ts-expect-error Another module's exit does not compile.
  void custody.signer<"payments">(ref, "earn.withdraw");
  // @ts-expect-error A call that names no module admits no movement.
  void custody.signer(ref, "payments.transfer");
  // @ts-expect-error A wide `MovementId` does not narrow to the module.
  void custody.signer<"payments">(ref, movement);

  void custody.transferHandle<"payments">(ref, "payments.transfer");
  // @ts-expect-error Another module's exit does not compile.
  void custody.transferHandle<"payments">(ref, "earn.withdraw");
  // @ts-expect-error A call that names no module admits no movement.
  void custody.transferHandle(ref, "payments.transfer");

  void custody.proposalRecovery<"payments">(ref, binding, "payments.transfer");
  // @ts-expect-error Another module's exit does not compile.
  void custody.proposalRecovery<"payments">(ref, binding, "earn.withdraw");
  // @ts-expect-error A call that names no module admits no movement.
  void custody.proposalRecovery(ref, binding, "payments.transfer");

  void custody.transactionHandle(ref, "earn.deposit");
  // @ts-expect-error The Earn transaction handle takes only Earn movements.
  void custody.transactionHandle(ref, "payments.transfer");

  createSponsorshipFeePayment<"dvp">(env, scope, "dvp.cancel", subject);
  // @ts-expect-error Another module's exit does not compile.
  createSponsorshipFeePayment<"dvp">(env, scope, "recurring.cancel", subject);
  // @ts-expect-error A call that names no module admits no movement.
  createSponsorshipFeePayment(env, scope, "dvp.cancel", subject);

  createIssuanceSponsor(env, scope, "issuance.control", subject);
  // @ts-expect-error The issuance sponsor takes only issuance movements.
  createIssuanceSponsor(env, scope, "dvp.reclaim", subject);

  void createPrivateChannelSigner(env, "o", "p", wallet, "private_channels.withdraw");
  // @ts-expect-error Private Channels signs only its own movements.
  void createPrivateChannelSigner(env, "o", "p", wallet, "helius_rings.operation_exit");

  void sendSubscriptionInstructions({ ...subscription, movement: "recurring.cancel" });
  // @ts-expect-error Recurring payments sign only their own movements.
  void sendSubscriptionInstructions({ ...subscription, movement: "earn.withdraw" });
}

describe("signing waist movements", () => {
  it("rejects another module's movement at every entry point", () => {
    expectTypeOf(waistMovementTypeChecks).toBeFunction();
  });

  it("narrows each waist to the named module's movements", () => {
    expectTypeOf(CustodyRuntimeTargets.prototype.signer<"earn">)
      .parameter(1)
      .toEqualTypeOf<MovementOf<"earn">>();
    expectTypeOf(createSponsorshipFeePayment<"ramps">)
      .parameter(2)
      .toEqualTypeOf<MovementOf<"ramps">>();
    expectTypeOf(CustodyRuntimeTargets.prototype.signer<SdpModule>)
      .parameter(1)
      .toEqualTypeOf<MovementId>();
  });
});
