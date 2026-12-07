import type { CustodyClient } from "@sdp/custody/client";
import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import { ProviderCallError, type ProviderCallFailure, type Transfer } from "@sdp/custody/outcome";
import type { WalletRef } from "@sdp/custody/provider";
import { normalizeFireblocksWalletId } from "@sdp/custody/provider-wallet-ids";
import {
  findAnchorageDestination,
  resolveAnchorageAsset,
} from "@sdp/custody/providers/anchorage/api";
import { createAnchorageSender } from "@sdp/custody/providers/anchorage/sender";
import {
  type FireblocksAddressEntry,
  readFireblocksAddressBook,
} from "@sdp/custody/providers/fireblocks/address-book";
import { isFireblocksNativeAsset } from "@sdp/custody/providers/fireblocks/native-asset";
import {
  type FireblocksTransferAccess,
  resolveFireblocksTransferAsset,
} from "@sdp/custody/providers/fireblocks/transfers";
import type { CustodyProvisioningRuntime } from "@sdp/custody/shared/runtime";
import { currentClusterScope } from "@sdp/rpc/scope";
import { parseDecimalAmount } from "@sdp/solana/amount";
import {
  type AnchorageWithdrawalOptions,
  anchorageWithdrawalIntentSchema,
} from "@sdp/types/anchorage";
import { isFireblocksPaymentMint } from "@sdp/types/fireblocks";
import type { MovementId } from "@sdp/types/movements";
import { address } from "@solana/kit";
import { z } from "zod";
import { AppError, badRequest, conflict, serviceUnavailable } from "@/lib/errors";
import { type MoneyAdmissionDecision, MoneyMovementRefusedError } from "@/lib/money-admission";
import {
  type CustodyProposals,
  type CustodyTransfers,
  custodyClient,
  proposalsOf,
  transfersOf,
} from "./admitted-signer";
import { assertWalletMovementAdmitted } from "./signer-admission";

/**
 * What a provider-built transfer is bound to when SDP records it: the exact Connection, provider
 * account, vault and provider asset. Every later step (the proposal, each status read) checks the
 * live Connection against it, so a rotated or re-pointed credential can never move or settle a
 * payment it did not prepare.
 */
export const transferProposalIntentSchema = z.object({
  connectionId: z.string(),
  accountFingerprint: z.string(),
  vaultAccountId: z.string(),
  assetId: z.string(),
  anchorage: anchorageWithdrawalIntentSchema.optional(),
});
export type TransferProposalIntent = z.infer<typeof transferProposalIntentSchema>;

/** The provider credential and the exact wallet it serves, read fresh inside the waist. */
export interface ProposalAccess extends FireblocksTransferAccess {
  provider?: "fireblocks";
  vaultAccountId: string;
  publicKey: string;
  connectionId: string;
  accountFingerprint: string;
  assetId: string;
}

export interface AnchorageProposalAccess {
  provider: "anchorage";
  apiKey: string;
  signingKeyHex: string;
  vaultAccountId: string;
  publicKey: string;
  connectionId: string;
  accountFingerprint: string;
  assetId: string;
}
export type CustodyProposalAccess = ProposalAccess | AnchorageProposalAccess;

export interface TransferProposalRequest {
  /** The SDP transfer id; Fireblocks keeps it as the permanent `externalTxId`. */
  externalId: string;
  intent: TransferProposalIntent;
  sourceAddress: string;
  destination: string;
  amount: string;
  memo: string | null;
}

/**
 * Thrown when a proposal was refused before anything reached the provider: admission, a changed
 * Connection, or an invalid intent. Only this error proves the payment is unsent; any other
 * failure from {@link CustodyTransferProposer.propose} may follow acceptance.
 */
export class ProposalNotSentError extends Error {
  constructor(cause: unknown) {
    super("Custody proposal was refused before submission", { cause });
    this.name = "ProposalNotSentError";
  }
}

/**
 * The custody waist's other half (ADR 0007, PRO-2435 D2). A wallet whose provider builds, signs
 * and broadcasts its own transfers (Fireblocks BYOK today) is resolved here instead of as a
 * `TransactionSigner`, through the same prelude: exact wallet row, runtime availability, wallet
 * purpose and provider entitlement. Proposing decides admission again, from live rows, exactly
 * as each signature does.
 */
export interface CustodyTransferProposer {
  readonly provider: "fireblocks" | "anchorage";
  readonly address: string;
  /** Validates network, token and amount against the provider and binds the intent. Sends nothing. */
  prepare(operation: {
    token: string;
    amount: string;
    native: boolean;
    destination?: string;
    anchorage?: AnchorageWithdrawalOptions;
  }): Promise<{
    intent: TransferProposalIntent;
  }>;
  /** Admits, re-checks the binding, then creates the provider transfer once. */
  propose(request: TransferProposalRequest): Promise<Transfer>;
  /**
   * Pay's destination advisory: whether the provider would already accept this exact address for
   * this token (its whitelist), read-only. It shares `prepare`'s network, token and asset rules,
   * so the warning and the payment can never disagree about which asset is meant.
   */
  checkDestination(destination: { token: string; native: boolean; address: string }): Promise<{
    state: DestinationState;
    assetId: string;
  }>;
}

/**
 * How a custody wallet makes a transfer: SDP builds the transaction and the wallet's signer signs
 * it, or the wallet's provider builds, signs and sends the transfer itself.
 */
export type CustodyTransferHandle =
  | { kind: "signer" }
  | { kind: "transfer_proposer"; proposer: CustodyTransferProposer };

/** Whether the provider's address book already allows a destination for an asset. */
export type DestinationState = "approved" | "pending" | "not_whitelisted";

/**
 * Approved and active wins; an approved entry still in its activation delay, or one waiting for
 * approval, is pending; anything else (no entry, rejected) is not whitelisted.
 */
export function destinationState(
  entries: FireblocksAddressEntry[],
  assetId: string,
  address: string,
  now = Date.now()
): DestinationState {
  const matches = entries.filter((entry) => entry.assetId === assetId && entry.address === address);
  const approved = matches.filter((entry) => entry.status === "APPROVED");
  if (
    approved.some(
      (entry) =>
        !entry.activationTime ||
        (Number.isFinite(Date.parse(entry.activationTime)) &&
          Date.parse(entry.activationTime) <= now)
    )
  )
    return "approved";
  if (approved.length || matches.some((entry) => entry.status === "WAITING_FOR_APPROVAL"))
    return "pending";
  return "not_whitelisted";
}

/** Read-only recovery for a recorded proposal. It can never create or resubmit a transfer. */
export interface CustodyProposalReader {
  read(externalId: string, providerId?: string | null): Promise<Transfer | null>;
}

/** A known live-policy refusal, distinct from a temporarily unavailable admission read. */
export class ProposalAdmissionRefusedError extends Error {
  constructor(
    readonly reason: string,
    cause: AppError
  ) {
    super(cause.toResponse().error.message, { cause });
    this.name = "ProposalAdmissionRefusedError";
  }
}

/** Both proposal lifecycles distinguish revoked authority from transient admission outages. */
export function rethrowProposalAdmissionError(error: unknown): never {
  if (error instanceof MoneyMovementRefusedError)
    throw new ProposalAdmissionRefusedError(error.reason, error);
  if (
    error instanceof AppError &&
    error.code === "FORBIDDEN" &&
    error.details?.reason === "provider_not_entitled"
  )
    throw new ProposalAdmissionRefusedError("provider_not_entitled", error);
  throw error;
}

/**
 * Trusted-worker recovery capabilities. Admission checks the original principal's live access;
 * cancellation can unwind a refused proposal, but cannot create, sign or resubmit a transfer.
 * HTTP viewers receive only {@link CustodyProposalReader}.
 */
export interface CustodyProposalRecovery extends CustodyProposalReader {
  admit(): Promise<void>;
  /**
   * Resolves account-bound access before the caller claims the attempt: a setup failure proves
   * nothing was sent, so it surfaces while nothing is claimed instead of consuming one.
   */
  prepare(): Promise<CustodyProposalAccess>;
  /**
   * Sends the cancellation with the access resolved via {@link prepare} once the attempt is
   * claimed. It never resolves access itself, so a claimed attempt's only uncertainty is the
   * provider call; true acknowledges the request, it never proves that execution stopped.
   */
  cancel(
    externalId: string,
    access: CustodyProposalAccess,
    providerId?: string | null
  ): Promise<boolean>;
}

export const proposalRuntime: CustodyProvisioningRuntime = {
  fetch: (input, init) => globalThis.fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

function assertBoundTo(
  access: CustodyProposalAccess,
  intent: TransferProposalIntent,
  source: string
) {
  if (
    access.connectionId !== intent.connectionId ||
    access.accountFingerprint !== intent.accountFingerprint ||
    access.vaultAccountId !== intent.vaultAccountId ||
    access.publicKey !== source ||
    (access.provider !== "anchorage" && !isFireblocksNativeAsset(access.assetId))
  )
    throw conflict("Custody connection does not match the payment intent");
}

/**
 * The one rule for which provider asset a payment uses: the Connection must serve the current
 * network, the token must be SOL or the network's canonical USDC, and the asset is found by its
 * exact mint, never by symbol. Shared by preparing a payment and by Pay's destination advisory.
 */
async function resolvePaymentAsset(
  access: CustodyProposalAccess,
  operation: { token: string; native: boolean },
  runtime: CustodyProvisioningRuntime
) {
  const network = currentClusterScope().cluster;
  if (access.provider === "anchorage") {
    if (!operation.native && !isFireblocksPaymentMint(operation.token, network))
      throw badRequest("Anchorage payments currently support SOL and USDC only");
    const sender = createAnchorageSender(access);
    const signal = AbortSignal.timeout(10_000);
    const asset = await resolveAnchorageAsset(
      (request) => sender(request, signal),
      operation.native ? null : operation.token
    );
    return { id: asset.assetType, decimals: asset.decimals };
  }
  if (!isFireblocksNativeAsset(access.assetId))
    throw badRequest("Fireblocks connection does not match the Solana network");
  if (!operation.native && !isFireblocksPaymentMint(operation.token, network))
    throw badRequest("Fireblocks payments currently support SOL and USDC only");
  return resolveFireblocksTransferAsset(
    runtime,
    access,
    custodyClusterConfig().fireblocks.nativeAsset,
    operation.native ? null : operation.token
  );
}

export interface AdmittedProposerContext {
  movement: MovementId;
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
  address: string;
}

/**
 * Wraps provider-built transfers with the waist's admission, as `admissionCheck` gates signatures.
 *
 * @param loadAccess - Reads the Connection's credential inside the waist, never cached: `prepare`
 *   from the row resolved for this request, `propose` from the wallet row re-read at that moment.
 * @param decide - The same live admission decision a signature runs.
 * @param context - The movement and exact wallet, for refusal events.
 */
export function admittedTransferProposer(
  loadAccess: {
    prepare: () => Promise<CustodyProposalAccess>;
    propose: () => Promise<CustodyProposalAccess>;
  },
  decide: () => Promise<MoneyAdmissionDecision>,
  context: AdmittedProposerContext,
  runtime: CustodyProvisioningRuntime = proposalRuntime,
  provider: "fireblocks" | "anchorage" = "fireblocks"
): CustodyTransferProposer {
  return {
    provider,
    address: context.address,
    async prepare(operation) {
      const access = await loadAccess.prepare();
      if (access.publicKey !== context.address)
        throw conflict(
          access.provider === "anchorage"
            ? "Anchorage source wallet changed"
            : "Fireblocks source wallet changed"
        );
      if (
        access.provider === "anchorage" ? !operation.anchorage : operation.anchorage !== undefined
      )
        throw badRequest("Supply anchorage.purpose only for an Anchorage withdrawal");
      const asset = await resolvePaymentAsset(access, operation, runtime);
      let anchorage: TransferProposalIntent["anchorage"];
      if (access.provider === "anchorage") {
        if (!operation.destination || !operation.anchorage)
          throw badRequest("Anchorage withdrawal destination and purpose are required");
        const sender = createAnchorageSender(access);
        const signal = AbortSignal.timeout(10_000);
        const destination = await findAnchorageDestination(
          (request) => sender(request, signal),
          asset.id,
          operation.destination
        );
        anchorage = {
          ...operation.anchorage,
          trustedDestinationId: destination.id,
          amount: operation.amount,
          destinationAddress: operation.destination,
        };
      }
      let units: bigint;
      try {
        units = parseDecimalAmount(operation.amount, asset.decimals);
      } catch {
        throw badRequest(`Payment amount must have at most ${asset.decimals} decimal places`);
      }
      if (units <= 0n || units > 18446744073709551615n)
        throw badRequest("Payment amount is outside the supported range");
      return {
        intent: {
          connectionId: access.connectionId,
          accountFingerprint: access.accountFingerprint,
          vaultAccountId: access.vaultAccountId,
          assetId: asset.id,
          ...(anchorage ? { anchorage } : {}),
        },
      };
    },
    async checkDestination(destination) {
      const access = await loadAccess.prepare();
      const asset = await resolvePaymentAsset(access, destination, runtime);
      if (access.provider === "anchorage") {
        const sender = createAnchorageSender(access);
        const signal = AbortSignal.timeout(10_000);
        await findAnchorageDestination(
          (request) => sender(request, signal),
          asset.id,
          destination.address
        );
        return { state: "approved", assetId: asset.id };
      }
      let entries: FireblocksAddressEntry[];
      try {
        entries = await readFireblocksAddressBook(runtime, access);
      } catch {
        throw serviceUnavailable("Couldn’t check the Fireblocks address book. Try again later.");
      }
      return { state: destinationState(entries, asset.id, destination.address), assetId: asset.id };
    },
    async propose(request) {
      let transfers: CustodyTransfers;
      let wallet: WalletRef;
      try {
        // Both reads are by primary key and independent, so they run together. The credential is
        // read fresh: nothing captured at prepare time is ever submitted.
        const [decision, live] = await Promise.all([decide(), loadAccess.propose()]);
        assertWalletMovementAdmitted(decision, context);
        assertBoundTo(live, request.intent, request.sourceAddress);
        // Built here, so a credential or wallet that cannot be used refuses before anything is sent.
        transfers = transfersOf(await proposalClient(live, admitted));
        wallet = proposalWallet(live);
      } catch (error) {
        throw new ProposalNotSentError(error);
      }
      return transfers.create({
        externalId: request.externalId,
        wallet,
        assetId: request.intent.assetId,
        destinationAddress: request.destination,
        amount: request.amount,
        // SDP's memo is a payment note, not an instruction added to the chain.
        note: `SDP ${request.externalId}${request.memo ? `: ${request.memo}` : ""}`,
        ...(request.intent.anchorage ? { anchorage: request.intent.anchorage } : {}),
      });
    },
  };
}

/** The proposer decides admission from live rows immediately before it creates a transfer. */
const admitted = async (): Promise<void> => {};

/** Recovery reads and cancels: a handle built for it can never create. */
export async function neverCreates(): Promise<void> {
  throw new Error("This custody handle cannot create at the provider");
}

/** The Custody Proposal handlers of a Connection's BYOK credential. `admit` runs before every create. */
export async function connectionProposals(
  access: ProposalAccess,
  admit: () => Promise<void>
): Promise<CustodyProposals> {
  return proposalsOf(await proposalClient(access, admit));
}

/** The custody client for a Connection's proposals and transfers, under its BYOK credential. */
function proposalClient(
  access: CustodyProposalAccess,
  admit: () => Promise<void>
): Promise<CustodyClient> {
  return custodyClient({
    credential:
      access.provider === "anchorage"
        ? access
        : {
            provider: "fireblocks",
            apiKey: access.apiKey,
            apiSecretPem: access.apiSecretPem,
          },
    custodyMode: "byok",
    admit,
  });
}

export function proposalWallet(access: CustodyProposalAccess): WalletRef {
  return {
    walletId:
      access.provider === "anchorage"
        ? `anchorage_${access.vaultAccountId}`
        : normalizeFireblocksWalletId(access.vaultAccountId),
    address: address(access.publicKey),
  };
}

/** A provider answer about a request other than the recorded one is a conflict. */
export async function refuseMismatchedAnswer<T>(
  call: Promise<T>,
  mismatch: readonly ProviderCallFailure[],
  message: string
): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof ProviderCallError && mismatch.includes(error.kind))
      throw conflict(message);
    throw error;
  }
}

/** The provider asset a recorded transfer moves: its reads refuse a transaction for any other. */
type RecordedTransfer = Pick<TransferProposalIntent, "assetId" | "anchorage">;

async function readRecorded(
  access: CustodyProposalAccess,
  recorded: RecordedTransfer,
  externalId: string,
  providerId?: string | null
): Promise<Transfer | null> {
  return refuseMismatchedAnswer(
    transfersOf(await proposalClient(access, neverCreates)).read(
      access.provider === "anchorage" && providerId
        ? { by: "provider_id", id: providerId }
        : { by: "external_id", id: externalId },
      {
        wallet: proposalWallet(access),
        assetId: recorded.assetId,
        ...(recorded.anchorage ? { anchorage: recorded.anchorage } : {}),
      }
    ),
    ["conflict"],
    access.provider === "anchorage"
      ? "Anchorage transaction does not match the payment intent"
      : "Fireblocks transaction does not match the payment intent"
  );
}

/** Status reads for a recorded proposal, bound to the access the waist resolved for its intent. */
export function proposalReader(
  loadAccess: () => Promise<CustodyProposalAccess>,
  recorded: RecordedTransfer
): CustodyProposalReader {
  return {
    async read(externalId, providerId) {
      return readRecorded(await loadAccess(), recorded, externalId, providerId);
    },
  };
}

/**
 * Recovery uses retained account-bound access, independently of new-execution admission.
 * Cancellation resolves the provider id itself from the recorded transfer before its only
 * mutation; an arbitrary provider transaction id is never accepted from the caller.
 */
export function proposalRecovery(
  loadAccess: () => Promise<CustodyProposalAccess>,
  binding: TransferProposalIntent,
  admit: () => Promise<void>
): CustodyProposalRecovery {
  return {
    ...proposalReader(loadAccess, binding),
    admit,
    prepare: loadAccess,
    async cancel(externalId, access, providerId) {
      // The caller prepared this access before its durable claim; the provider's own detail is
      // still verified against the recorded intent before the only mutation this can make.
      const transfer = await readRecorded(access, binding, externalId, providerId);
      if (transfer === null || transfer.phase !== "pending") return false;
      return transfersOf(await proposalClient(access, neverCreates)).cancel(transfer.providerId);
    },
  };
}

/** Read-and-cancel recovery for a recorded proposal. It can never create or resubmit a transfer. */
export interface CustodyProposalCanceller {
  read(externalId: string, providerId?: string | null): Promise<Transfer | null>;
  /**
   * Resolves account-bound access before the caller claims the attempt: a setup failure proves
   * nothing was sent, so it surfaces while nothing is claimed instead of consuming one.
   */
  prepare(): Promise<CustodyProposalAccess>;
  /**
   * Sends the cancellation with the access resolved via {@link prepare} once the attempt is
   * claimed. It never resolves access itself, so a claimed attempt's only uncertainty is the
   * provider POST: a setup failure can never surface after the claim.
   */
  cancel(transactionId: string, access: CustodyProposalAccess): Promise<boolean>;
}

/**
 * Cancellation for a recorded proposal, bound to the access the waist resolved for its intent.
 * An acknowledgement is not a final status: the next read settles the row either way.
 */
export function proposalCanceller(
  loadAccess: () => Promise<CustodyProposalAccess>,
  recorded: RecordedTransfer
): CustodyProposalCanceller {
  return {
    async read(externalId, providerId) {
      return readRecorded(await loadAccess(), recorded, externalId, providerId);
    },
    prepare: loadAccess,
    async cancel(transactionId, access) {
      return transfersOf(await proposalClient(access, neverCreates)).cancel(transactionId);
    },
  };
}
