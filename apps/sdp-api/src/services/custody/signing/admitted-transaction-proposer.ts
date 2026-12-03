import type { Proposal } from "@sdp/custody/outcome";
import type { SignRequest } from "@sdp/custody/provider";
import { normalizeFireblocksWalletId } from "@sdp/custody/provider-wallet-ids";
import { isFireblocksNativeAsset } from "@sdp/custody/providers/fireblocks/native-asset";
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
import type { MoneyAdmissionDecision } from "@/lib/money-admission";
import type { CustodyProposals } from "./admitted-signer";
import {
  type ProposalAccess,
  ProposalNotSentError,
  refuseMismatchedAnswer,
  rethrowProposalAdmissionError,
} from "./admitted-transfer-proposer";
import { createFireblocksProposalsFromCredential } from "./provider-adapter-factory";
import { assertWalletMovementAdmitted } from "./signer-admission";

/** Normalized progress for a sign-only transaction proposal; chain settlement is elsewhere. */
export interface TransactionProposalObservation {
  providerTransactionId: string;
  status: string;
  phase: CustodySigningPhase;
  signedTransaction: string | null;
}

/**
 * The custody client's proposal calls for a Connection's credential, which never leaves it. Every
 * answer is the client's verdict: a signature is already verified against the wallet and
 * transaction, and a proposal that is not the recorded sign-only request throws.
 */
export type ProposalsForAccess = (access: ProposalAccess) => Promise<CustodyProposals>;

const fireblocksProposals: ProposalsForAccess = (access) =>
  createFireblocksProposalsFromCredential(
    { apiKey: access.apiKey, apiSecretPem: access.apiSecretPem },
    // The proposer decides admission from live rows immediately before each create.
    async () => {}
  );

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

/**
 * How a custody wallet signs a transaction SDP built: its signer answers within the call, or its
 * provider takes a sign-only proposal that is followed until its approvers decide.
 */
export type CustodyTransactionHandle =
  | { kind: "signer" }
  | { kind: "transaction_proposer"; proposer: CustodyTransactionProposer };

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
 * signature that is not the wallet's one signature over the prepared transaction is a conflict.
 */
function answered<T>(call: Promise<T>): Promise<T> {
  return refuseMismatchedAnswer(
    call,
    ["conflict", "invalid_signature"],
    "Provider proposal does not match its recorded transaction"
  );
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
  proposalsFor: ProposalsForAccess = fireblocksProposals
): CustodyTransactionProposer {
  const admit = async (binding: OperationProposalBinding): Promise<ProposalAccess> => {
    try {
      assertWalletMovementAdmitted(await decide(), context);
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
        await answered(
          (await proposalsFor(live)).create({ ...signed, externalId: request.binding.externalId })
        ),
        signed
      );
    },
    async read(request) {
      const current = await access.recovery(request.binding);
      assertAccount(current, request.binding);
      const signed = signRequest(request.binding, request.unsignedTransaction);
      const proposal = await answered(
        (await proposalsFor(current)).read(
          { by: "external_id", id: request.binding.externalId },
          signed
        )
      );
      return proposal === null ? null : observation(proposal, signed);
    },
    async cancel({ binding, unsignedTransaction }) {
      const current = await access.recovery(binding);
      assertAccount(current, binding);
      const signed = signRequest(binding, unsignedTransaction);
      const proposals = await proposalsFor(current);
      const proposal = await answered(
        proposals.read({ by: "external_id", id: binding.externalId }, signed)
      );
      if (proposal === null) return false;
      if (!isFireblocksTransactionCancellable(proposal.providerStatus)) return false;
      return proposals.cancel(proposal.providerId);
    },
    async admit(binding) {
      await admit(binding);
    },
  };
}
