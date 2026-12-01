import { createCustodyClient } from "@sdp/custody/client";
import { type Proposal, ProviderCallError } from "@sdp/custody/outcome";
import type { SignRequest } from "@sdp/custody/provider";
import { normalizeFireblocksWalletId } from "@sdp/custody/provider-wallet-ids";
import { isFireblocksNativeAsset } from "@sdp/custody/providers/fireblocks/native-asset";
import { CUSTODY_PROVIDER_DEFINITIONS } from "@sdp/custody/registry";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { CustodySigningPhase } from "@sdp/types/custody-proposals";
import { isFireblocksTransactionCancellable } from "@sdp/types/fireblocks";
import type { WaistMovement } from "@sdp/types/movements";
import {
  type OperationProposalBinding,
  operationProposalBindingSchema,
} from "@sdp/types/operations";
import {
  address,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
} from "@solana/kit";
import { badRequest, conflict } from "@/lib/errors";
import { assertMovementAdmitted, type MoneyAdmissionDecision } from "@/lib/money-admission";
import {
  type ProposalAccess,
  ProposalNotSentError,
  rethrowProposalAdmissionError,
} from "./admitted-proposer";
import { createCustodySender } from "./custody-sender";
import { logProviderCall } from "./wallet-signer";

/** Normalized progress for a sign-only transaction proposal; chain settlement is elsewhere. */
export interface TransactionProposalObservation {
  providerTransactionId: string;
  status: string;
  phase: CustodySigningPhase;
  signedTransaction: string | null;
}

/**
 * Provider I/O behind the admission boundary; credentials never leave it. Every answer is the
 * custody client's verdict: a signature is already verified against the wallet and transaction,
 * and a proposal that is not the recorded sign-only request throws.
 */
export interface TransactionProposalPort {
  create(access: ProposalAccess, request: SignRequest, externalId: string): Promise<Proposal>;
  read(access: ProposalAccess, request: SignRequest, externalId: string): Promise<Proposal | null>;
  cancel(access: ProposalAccess, providerTransactionId: string): Promise<boolean>;
}

async function fireblocksProposals(access: ProposalAccess) {
  const sender = await createCustodySender({
    provider: "fireblocks",
    apiKey: access.apiKey,
    apiSecretPem: access.apiSecretPem,
  });
  const client = createCustodyClient(CUSTODY_PROVIDER_DEFINITIONS.fireblocks, sender, {
    // The proposer decides admission from live rows immediately before it calls this port.
    admit: async () => {},
    onCall: (record) =>
      logProviderCall(record, {
        boundary: "adapter_operation",
        cluster: currentClusterScope().cluster,
        custody_mode: "byok",
      }),
  });
  if (!client.proposal) throw new Error("Fireblocks offers no custody proposals");
  return client.proposal;
}

const fireblocksPort: TransactionProposalPort = {
  create: async (access, request, externalId) =>
    (await fireblocksProposals(access)).create({ ...request, externalId }),
  read: async (access, request, externalId) =>
    (await fireblocksProposals(access)).read({ by: "external_id", id: externalId }, request),
  cancel: async (access, providerTransactionId) =>
    (await fireblocksProposals(access)).cancel(providerTransactionId),
};

/** Provider-neutral transaction proposal capability. It never broadcasts. */
export interface CustodyTransactionProposer {
  readonly provider: "fireblocks";
  readonly address: string;
  prepare(externalId: string): Promise<OperationProposalBinding>;
  propose(request: {
    binding: OperationProposalBinding;
    unsignedTransaction: string;
  }): Promise<TransactionProposalObservation>;
  read(request: {
    binding: OperationProposalBinding;
    unsignedTransaction: string;
  }): Promise<TransactionProposalObservation | null>;
  cancel(request: {
    binding: OperationProposalBinding;
    unsignedTransaction: string;
  }): Promise<boolean>;
  admit(binding: OperationProposalBinding): Promise<void>;
}

/** Earn's existing named movements are the only initial consumers of this capability. */
export interface AdmittedTransactionContext {
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
  movement: WaistMovement<"earn">;
  address: string;
}

function assertAccount(access: ProposalAccess, binding: OperationProposalBinding): void {
  if (
    access.connectionId !== binding.connectionId ||
    access.accountFingerprint !== binding.accountFingerprint ||
    access.vaultAccountId !== binding.vaultAccountId ||
    access.publicKey !== binding.sourceAddress ||
    !isFireblocksNativeAsset(access.assetId) ||
    !isFireblocksNativeAsset(binding.assetId)
  )
    throw conflict("Custody transaction proposal account changed");
}

function requireOwner(unsignedTransaction: string, sourceAddress: string) {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(unsignedTransaction)
  );
  if (transaction.signatures[address(sourceAddress)] === undefined)
    throw badRequest("Prepared transaction does not require its custody owner to sign");
  return transaction;
}

/** The wallet and transaction a proposal is for, as the custody client names them. */
function signRequest(binding: OperationProposalBinding, unsignedTransaction: string): SignRequest {
  return {
    wallet: {
      walletId: normalizeFireblocksWalletId(binding.vaultAccountId),
      address: address(binding.sourceAddress),
    },
    transaction: requireOwner(unsignedTransaction, binding.sourceAddress),
  };
}

function observation(proposal: Proposal, { wallet, transaction }: SignRequest) {
  const observed = { providerTransactionId: proposal.providerId, status: proposal.providerStatus };
  switch (proposal.phase) {
    case "signed":
      return {
        ...observed,
        phase: proposal.phase,
        signedTransaction: getBase64EncodedWireTransaction({
          ...transaction,
          signatures: { ...transaction.signatures, [wallet.address]: proposal.signature },
        }),
      } satisfies TransactionProposalObservation;
    case "pending":
    case "failed":
    case "cancelled":
      return {
        ...observed,
        phase: proposal.phase,
        signedTransaction: null,
      } satisfies TransactionProposalObservation;
    default: {
      const unhandled: never = proposal;
      throw new Error(`Unhandled proposal phase: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * A provider answer that is not the recorded sign-only request, shows a broadcast, or carries a
 * signature that is not the wallet's over the prepared transaction is a conflict, as before.
 */
async function answered<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (
      error instanceof ProviderCallError &&
      (error.kind === "conflict" || error.kind === "invalid_signature")
    )
      throw conflict("Provider proposal does not match its recorded transaction");
    throw error;
  }
}

/**
 * Admit a fresh Earn proposal through the existing custody boundary. Recovery
 * may read/cancel its original account after runtime availability is withdrawn;
 * preparing/proposing and resuming signing still require fresh live admission.
 */
export function admittedTransactionProposer(
  access: {
    prepare: () => Promise<ProposalAccess>;
    live: () => Promise<ProposalAccess>;
    recovery: (binding: OperationProposalBinding) => Promise<ProposalAccess>;
  },
  decide: () => Promise<MoneyAdmissionDecision>,
  context: AdmittedTransactionContext,
  port: TransactionProposalPort = fireblocksPort
): CustodyTransactionProposer {
  const admit = async (binding: OperationProposalBinding): Promise<ProposalAccess> => {
    try {
      const decision = await decide();
      assertMovementAdmitted(decision, {
        surface: "signer",
        movement: context.movement,
        organizationId: context.organizationId,
        projectId: context.projectId,
        subjectId: context.custodyWalletId,
      });
      const live = await access.live();
      assertAccount(live, operationProposalBindingSchema.parse(binding));
      if (live.publicKey !== context.address) throw conflict("Custody source wallet changed");
      return live;
    } catch (error) {
      rethrowProposalAdmissionError(error);
    }
  };
  return {
    provider: "fireblocks",
    address: context.address,
    async prepare(externalId) {
      const current = await access.prepare();
      if (current.publicKey !== context.address) throw conflict("Custody source wallet changed");
      const binding = operationProposalBindingSchema.parse({
        provider: "fireblocks",
        externalId,
        connectionId: current.connectionId,
        accountFingerprint: current.accountFingerprint,
        vaultAccountId: current.vaultAccountId,
        assetId: current.assetId,
        sourceAddress: current.publicKey,
      });
      assertAccount(current, binding);
      return binding;
    },
    async propose(request) {
      let live: ProposalAccess;
      let signed: SignRequest;
      try {
        live = await admit(request.binding);
        signed = signRequest(request.binding, request.unsignedTransaction);
      } catch (cause) {
        throw new ProposalNotSentError(cause);
      }
      return observation(
        await answered(port.create(live, signed, request.binding.externalId)),
        signed
      );
    },
    async read(request) {
      const current = await access.recovery(request.binding);
      assertAccount(current, request.binding);
      const signed = signRequest(request.binding, request.unsignedTransaction);
      const proposal = await answered(port.read(current, signed, request.binding.externalId));
      return proposal === null ? null : observation(proposal, signed);
    },
    async cancel({ binding, unsignedTransaction }) {
      const current = await access.recovery(binding);
      assertAccount(current, binding);
      const signed = signRequest(binding, unsignedTransaction);
      const proposal = await answered(port.read(current, signed, binding.externalId));
      if (proposal === null) return false;
      if (!isFireblocksTransactionCancellable(proposal.providerStatus)) return false;
      return port.cancel(current, proposal.providerId);
    },
    async admit(binding) {
      await admit(binding);
    },
  };
}
