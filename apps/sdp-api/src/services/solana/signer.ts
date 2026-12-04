import type { WaistMovement } from "@sdp/types/movements";
import type { SdpModule } from "@sdp/types/release-channels";
import type { TransactionSigner } from "@solana/kit";
import { getDb } from "@/db/client";
import type { CustodyTransactionHandle } from "@/services/custody/signing/admitted-transaction-proposer";
import type {
  CustodyProposalCanceller,
  CustodyProposalReader,
  CustodyProposalRecovery,
  CustodyTransferHandle,
  CustodyTransferProposer,
  TransferProposalIntent,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import type { SigningProposalObserver } from "@/services/custody/signing/signing-proposal-observer";
import type { Env } from "@/types/env";

/**
 * Resolve the signer for one already-authorized custody-wallet database row,
 * for the movement it serves. A start the organization may not make right now
 * (deleted, suspended, or production without the entitlement) gets a signer
 * that refuses to sign (HOO-1955); so does any movement, exits included, that
 * the ambient credential may not make with this wallet (HOO-2099). The caller
 * names its module, and only that module's movements compile (HOO-2098).
 */
export async function createOrgSignerForCustodyWallet<Module extends SdpModule = never>(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  movement: WaistMovement<Module>
): Promise<TransactionSigner> {
  return new CustodyRuntimeTargets(getDb(env), env).getTransactionSignerForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    movement
  );
}

/**
 * How an Earn wallet signs a transaction SDP built, resolved through the custody waist: with
 * {@link createOrgSignerForCustodyWallet}, or with a durable sign-only proposer.
 */
export async function createOrgTransactionHandleForCustodyWallet(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  movement: WaistMovement<"earn">
): Promise<CustodyTransactionHandle> {
  return new CustodyRuntimeTargets(getDb(env), env).getTransactionHandleForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    movement
  );
}

/**
 * How a wallet makes a transfer, resolved through the same waist (PRO-2435 D2). A wallet whose
 * provider builds and sends its own transfers (a Fireblocks BYOK Connection) gets a proposer, with
 * the same prelude and the same live admission on every proposal as a signature gets. Every other
 * wallet signs, with {@link createOrgSignerForCustodyWallet}.
 */
export async function createOrgTransferHandleForCustodyWallet<Module extends SdpModule = never>(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  movement: WaistMovement<Module>
): Promise<CustodyTransferHandle> {
  return new CustodyRuntimeTargets(getDb(env), env).getTransferHandleForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    movement
  );
}

export async function createOrgTransferDestinationCheckForCustodyWallet<
  Module extends SdpModule = never,
>(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  movement: WaistMovement<Module>
): Promise<Pick<CustodyTransferProposer, "checkDestination"> | null> {
  const handle = await new CustodyRuntimeTargets(getDb(env), env).getTransferHandleForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    movement
  );
  switch (handle.kind) {
    case "signer":
      return null;
    case "transfer_proposer":
      return { checkDestination: handle.proposer.checkDestination };
    default: {
      const unhandled: never = handle;
      throw new Error(`Unhandled transfer handle: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Read-only recovery for a recorded proposal, bound to its intent. It never creates a transfer. */
export async function createOrgTransferProposalReader(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  binding: TransferProposalIntent & { sourceAddress: string | null }
): Promise<CustodyProposalReader> {
  return new CustodyRuntimeTargets(getDb(env), env).getTransferProposalReaderForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    binding
  );
}

/**
 * Resolve recovery capabilities for trusted worker use under the recorded principal. Admission
 * is explicit so a refused movement can still request cancellation, never another submission.
 */
export async function createOrgTransferProposalRecovery<Module extends SdpModule = never>(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  binding: TransferProposalIntent & { sourceAddress: string | null },
  movement: WaistMovement<Module>
): Promise<CustodyProposalRecovery> {
  return new CustodyRuntimeTargets(getDb(env), env).getTransferProposalRecoveryForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    binding,
    movement
  );
}

/** Read-and-cancel recovery for a recorded proposal, bound to its intent. It never creates. */
export async function createOrgTransferProposalCanceller(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  binding: TransferProposalIntent & { sourceAddress: string | null }
): Promise<CustodyProposalCanceller> {
  return new CustodyRuntimeTargets(getDb(env), env).getTransferProposalCancellerForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    binding
  );
}

export async function createOrgSigningProposalStatusReader(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  binding: TransferProposalIntent & { sourceAddress: string | null }
): Promise<Pick<SigningProposalObserver, "status">> {
  const { status } = await new CustodyRuntimeTargets(
    getDb(env),
    env
  ).getSigningProposalObserverForWalletRecord(orgId, projectId, custodyWalletId, binding);
  return { status };
}

/** Read-and-cancel recovery for a recorded signing proposal. It never creates one or returns a signature. */
export async function createOrgSigningProposalObserver(
  env: Env,
  orgId: string,
  projectId: string,
  custodyWalletId: string,
  binding: TransferProposalIntent & { sourceAddress: string | null }
): Promise<SigningProposalObserver> {
  return new CustodyRuntimeTargets(getDb(env), env).getSigningProposalObserverForWalletRecord(
    orgId,
    projectId,
    custodyWalletId,
    binding
  );
}
