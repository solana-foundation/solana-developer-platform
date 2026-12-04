import type { MovementId } from "@sdp/types/movements";
import { type MockInstance, vi } from "vitest";
import {
  CustodyRuntimeTargets,
  type CustodyWalletRef,
} from "@/services/custody/signing/custody-runtime-target";

type Targets = CustodyRuntimeTargets;
type ProposalBinding = Parameters<Targets["proposalRecovery"]>[1];

/**
 * Spies on the custody waist for every `CustodyRuntimeTargets` a caller constructs. A method that
 * is already spied returns the same spy, so a suite-level spy and a test's lookup share calls.
 * Signer and recovery spies take every module's movements: suites drive several modules.
 */
export function spyOnCustodySigner(): MockInstance<
  (wallet: CustodyWalletRef, movement: MovementId) => ReturnType<Targets["signer"]>
> {
  return vi.spyOn(CustodyRuntimeTargets.prototype, "signer");
}

export function spyOnCustodyTransactionHandle(): MockInstance<Targets["transactionHandle"]> {
  return vi.spyOn(CustodyRuntimeTargets.prototype, "transactionHandle");
}

export function spyOnCustodyProposalRecovery(): MockInstance<
  (
    wallet: CustodyWalletRef,
    binding: ProposalBinding,
    movement: MovementId
  ) => ReturnType<Targets["proposalRecovery"]>
> {
  return vi.spyOn(CustodyRuntimeTargets.prototype, "proposalRecovery");
}

export function spyOnCustodyProposalObserver(): MockInstance<Targets["proposalObserver"]> {
  return vi.spyOn(CustodyRuntimeTargets.prototype, "proposalObserver");
}
