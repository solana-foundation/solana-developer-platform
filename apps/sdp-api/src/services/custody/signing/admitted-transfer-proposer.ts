import { type CustodyClient, custodyAccountOf } from "@sdp/custody/client";
import { ProviderCallError, type ProviderCallFailure, type Transfer } from "@sdp/custody/outcome";
import type {
  DestinationState,
  ProviderAccount,
  TransferAsset,
  WalletRef,
} from "@sdp/custody/provider";
import { currentClusterScope } from "@sdp/rpc/scope";
import { parseDecimalAmount } from "@sdp/solana/amount";
import type { CustodyProvider } from "@sdp/types/custody";
import { isFireblocksPaymentMint } from "@sdp/types/fireblocks";
import { normalizeDecimalString } from "@sdp/types/idempotency";
import type { MovementId } from "@sdp/types/movements";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import { type Address, address } from "@solana/kit";
import { z } from "zod";
import { AppError, badRequest, conflict, internalError, serviceUnavailable } from "@/lib/errors";
import { type MoneyAdmissionDecision, MoneyMovementRefusedError } from "@/lib/money-admission";
import { providerCallErrorResponse } from "@/services/custody/custody-error-responses";
import type { Env } from "@/types/env";
import {
  type CustodyProposals,
  type CustodyTransfers,
  custodyClient,
  proposalsOf,
  transfersOf,
} from "./admitted-signer";
import type { CustodyAccess } from "./custody-sender";
import { createProviderReadCache } from "./provider-read-cache";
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
});
export type TransferProposalIntent = z.infer<typeof transferProposalIntentSchema> & {
  // Live payment columns for the read path. Never accept these from the provider.
  providerId?: string;
  destinationAddress?: string;
  amount?: string;
};

/** The provider and credential a Connection's requests name, and the settings that send them. */
export type CustodyRoute = { env: Env } & Extract<CustodyAccess, { provider: SafeProxyProvider }>;

/** The provider credential and the exact wallet it serves, read fresh inside the waist. */
export interface ProposalAccess extends ConnectionCredentialRef {
  route: CustodyRoute;
  wallet: WalletRef;
  /** The provider account the wallet acts from, as the provider's definition names it. */
  account: unknown;
  publicKey: string;
  accountFingerprint: string;
}

/** The exact Connection credential a provider read is made under; it keys that read's cache. */
export interface ConnectionCredentialRef {
  connectionId: string;
  providerCredentialId: string;
  credentialVersion: number;
}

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
 * and broadcasts its own transfers (Fireblocks or a Privy approval wallet) is resolved here instead of as a
 * `TransactionSigner`, through the same prelude: exact wallet row, runtime availability, wallet
 * purpose and provider entitlement. Proposing decides admission again, from live rows, exactly
 * as each signature does.
 */
export interface CustodyTransferProposer {
  readonly provider: "fireblocks" | "privy";
  readonly address: string;
  /** Validates network, token and amount against the provider and binds the intent. Sends nothing. */
  prepare(operation: { token: string; amount: string; native: boolean }): Promise<{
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

/** Read-only recovery for a recorded proposal. It can never create or resubmit a transfer. */
export interface CustodyProposalReader {
  read(externalId: string): Promise<Transfer | null>;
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
  prepare(): Promise<ProposalAccess>;
  /**
   * Sends the cancellation with the access resolved via {@link prepare} once the attempt is
   * claimed. It never resolves access itself, so a claimed attempt's only uncertainty is the
   * provider call; true acknowledges the request, it never proves that execution stopped.
   */
  cancel(externalId: string, access: ProposalAccess): Promise<boolean>;
}

/** The account rules of a provider whose wallets propose. Only a proposing wallet reaches here. */
export function proposingAccountOf(provider: CustodyProvider): ProviderAccount<unknown> {
  const account = custodyAccountOf(provider);
  if (!account) throw internalError("Custody provider binds no proposal account");
  return account;
}

/**
 * Bindings keep their v1 shape until they move to the versioned envelope: the account is recorded
 * as its vault account id. This and {@link isV1BoundAccount} are the only places that read or
 * build that shape.
 */
const v1BindingAccountSchema = z.strictObject({ vaultAccountId: z.string() });

export function v1VaultAccountId(access: ProposalAccess): string {
  const parsed = v1BindingAccountSchema.safeParse(access.account);
  if (!parsed.success) throw internalError("Custody proposal account has no v1 binding");
  return parsed.data.vaultAccountId;
}

/** Whether a wallet acts from exactly the account a v1 binding recorded, by its provider. */
export function isV1BoundAccount(
  provider: CustodyProvider,
  vaultAccountId: string,
  walletId: string
): boolean {
  const account = proposingAccountOf(provider);
  const live = account.fromWallet(walletId);
  const bound = account.schema.safeParse({ vaultAccountId });
  return live !== null && bound.success && account.matches(bound.data, live);
}

function assertBoundTo(access: ProposalAccess, intent: TransferProposalIntent, source: string) {
  if (
    access.connectionId !== intent.connectionId ||
    access.accountFingerprint !== intent.accountFingerprint ||
    !isV1BoundAccount(access.route.provider, intent.vaultAccountId, access.wallet.walletId) ||
    access.publicKey !== source
  )
    throw conflict(
      access.route.provider === "privy"
        ? "Privy connection does not match the payment intent"
        : "Fireblocks connection does not match the payment intent"
    );
}

/** The asset catalogue is static: an answer is kept five minutes. */
const transferAssets = createProviderReadCache<TransferAsset | null>(300_000);
/** Whitelist changes should show soon: an answer is kept thirty seconds. */
const destinationStates = createProviderReadCache<DestinationState>(30_000);

const credentialKey = (ref: ConnectionCredentialRef) =>
  `${ref.connectionId}:${ref.providerCredentialId}:${ref.credentialVersion}`;

/** Transfer handlers under a Connection's credential for reads and cancels; they never create. */
async function nonCreatingTransfers(route: CustodyRoute) {
  return transfersOf(await proposalClient(route, neverCreates));
}

/**
 * The provider's asset for a mint (`null` is the native token) under a Connection's credential,
 * or null when the provider supports none, or several, under it. Moves nothing.
 */
export function connectionTransferAsset(
  connection: ConnectionCredentialRef & { route: CustodyRoute },
  mint: Address | null
): Promise<TransferAsset | null> {
  return transferAssets.read(`${credentialKey(connection)}:${mint ?? "native"}`, async () =>
    (await nonCreatingTransfers(connection.route)).asset({ mint })
  );
}

function connectionDestinationState(
  access: ProposalAccess,
  destination: { assetId: string; address: string }
): Promise<DestinationState> {
  return destinationStates.read(
    `${credentialKey(access)}:${destination.assetId}:${destination.address}`,
    async () => (await nonCreatingTransfers(access.route)).destination(destination)
  );
}

/**
 * The one rule for which provider asset a payment uses: the token must be SOL or the network's
 * canonical USDC, and the asset is found by its exact mint, never by symbol. Shared by preparing a
 * payment and by Pay's destination advisory.
 */
async function resolvePaymentAsset(
  access: ProposalAccess,
  operation: { token: string; native: boolean }
): Promise<TransferAsset> {
  const network = currentClusterScope().cluster;
  const provider = access.route.provider === "privy" ? "Privy" : "Fireblocks";
  if (!operation.native && !isFireblocksPaymentMint(operation.token, network))
    throw badRequest(`${provider} payments currently support SOL and USDC only`);
  const asset = await connectionTransferAsset(
    access,
    operation.native ? null : address(operation.token)
  );
  if (asset === null)
    throw badRequest(
      `The token mint is not uniquely supported by ${provider} on this Solana network`
    );
  return asset;
}

export interface AdmittedProposerContext {
  provider: SafeProxyProvider;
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
    prepare: () => Promise<ProposalAccess>;
    propose: () => Promise<ProposalAccess>;
  },
  decide: () => Promise<MoneyAdmissionDecision>,
  context: AdmittedProposerContext
): CustodyTransferProposer {
  return {
    provider: context.provider,
    address: context.address,
    async prepare(operation) {
      const access = await loadAccess.prepare();
      if (access.route.provider !== context.provider) throw conflict("Transfer provider changed");
      if (access.publicKey !== context.address)
        throw conflict(
          access.route.provider === "privy"
            ? "Privy source wallet changed"
            : "Fireblocks source wallet changed"
        );
      const asset = await resolvePaymentAsset(access, operation);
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
          vaultAccountId: v1VaultAccountId(access),
          assetId: asset.assetId,
        },
      };
    },
    async checkDestination(destination) {
      const access = await loadAccess.prepare();
      const asset = await resolvePaymentAsset(access, destination);
      let state: DestinationState;
      try {
        state = await connectionDestinationState(access, {
          assetId: asset.assetId,
          address: destination.address,
        });
      } catch {
        throw serviceUnavailable("Couldn’t check the Fireblocks address book. Try again later.");
      }
      return { state, assetId: asset.assetId };
    },
    async propose(request) {
      let transfers: CustodyTransfers;
      let wallet: WalletRef;
      try {
        // Both reads are by primary key and independent, so they run together. The credential is
        // read fresh: nothing captured at prepare time is ever submitted.
        const [decision, live] = await Promise.all([decide(), loadAccess.propose()]);
        assertWalletMovementAdmitted(decision, context);
        if (live.route.provider !== context.provider) throw conflict("Transfer provider changed");
        assertBoundTo(live, request.intent, request.sourceAddress);
        // Built here, so a credential or wallet that cannot be used refuses before anything is sent.
        transfers = transfersOf(await proposalClient(live.route, admitted));
        wallet = live.wallet;
      } catch (error) {
        throw new ProposalNotSentError(error);
      }
      return transfers.create({
        externalId: request.externalId,
        wallet,
        assetId: request.intent.assetId,
        destinationAddress: request.destination,
        // Preparation checks the original precision. Only the provider wire amount is canonical.
        amount: normalizeDecimalString(request.amount),
        // SDP's memo is a payment note, not an instruction added to the chain.
        note: `SDP ${request.externalId}${request.memo ? `: ${request.memo}` : ""}`,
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
  return proposalsOf(await proposalClient(access.route, admit));
}

/** The custody client for a Connection's proposals and transfers, under its BYOK credential. */
function proposalClient(
  { env, ...access }: CustodyRoute,
  admit: () => Promise<void>
): Promise<CustodyClient> {
  return custodyClient({ env, access, custodyMode: "byok", admit });
}

/**
 * A provider answer that does not fit the recorded request becomes the API error a provider call
 * answers with, keeping its provider, operation and reason. Callers branch on that `AppError`:
 * a reconciler cancels nothing on a `CONFLICT` record in doubt.
 */
export async function refuseMismatchedAnswer<T>(
  call: Promise<T>,
  mismatch: readonly ProviderCallFailure[]
): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof ProviderCallError && mismatch.includes(error.kind))
      throw providerCallErrorResponse(error);
    throw error;
  }
}

/** The provider asset a recorded transfer moves: its reads refuse a transaction for any other. */
type RecordedTransfer = Pick<
  TransferProposalIntent,
  "assetId" | "providerId" | "amount" | "destinationAddress"
>;

async function readRecorded(
  access: ProposalAccess,
  recorded: RecordedTransfer,
  externalId: string
): Promise<Transfer | null> {
  return refuseMismatchedAnswer(
    (await nonCreatingTransfers(access.route)).read(
      { by: "external_id", id: externalId },
      {
        wallet: access.wallet,
        assetId: recorded.assetId,
        ...(access.route.provider === "privy" && {
          providerId: recorded.providerId,
          amount: recorded.amount,
          destinationAddress: recorded.destinationAddress,
        }),
      }
    ),
    ["conflict"]
  );
}

/** Status reads for a recorded proposal, bound to the access the waist resolved for its intent. */
export function proposalReader(
  loadAccess: () => Promise<ProposalAccess>,
  recorded: RecordedTransfer
): CustodyProposalReader {
  return {
    async read(externalId) {
      return readRecorded(await loadAccess(), recorded, externalId);
    },
  };
}

/**
 * Recovery uses retained account-bound access, independently of new-execution admission.
 * Cancellation resolves the provider id itself from the recorded transfer before its only
 * mutation; an arbitrary provider transaction id is never accepted from the caller.
 */
export function proposalRecovery(
  loadAccess: () => Promise<ProposalAccess>,
  binding: TransferProposalIntent,
  admit: () => Promise<void>
): CustodyProposalRecovery {
  return {
    ...proposalReader(loadAccess, binding),
    admit,
    prepare: loadAccess,
    async cancel(externalId, access) {
      // The caller prepared this access before its durable claim; the provider's own detail is
      // still verified against the recorded intent before the only mutation this can make.
      const transfer = await readRecorded(access, binding, externalId);
      if (transfer === null || transfer.phase !== "pending") return false;
      return (await nonCreatingTransfers(access.route)).cancel(transfer.providerId);
    },
  };
}

/** Read-and-cancel recovery for a recorded proposal. It can never create or resubmit a transfer. */
export interface CustodyProposalCanceller {
  read(externalId: string): Promise<Transfer | null>;
  /**
   * Resolves account-bound access before the caller claims the attempt: a setup failure proves
   * nothing was sent, so it surfaces while nothing is claimed instead of consuming one.
   */
  prepare(): Promise<ProposalAccess>;
  /**
   * Sends the cancellation with the access resolved via {@link prepare} once the attempt is
   * claimed. It never resolves access itself, so a claimed attempt's only uncertainty is the
   * provider POST: a setup failure can never surface after the claim.
   */
  cancel(transactionId: string, access: ProposalAccess): Promise<boolean>;
}

/**
 * Cancellation for a recorded proposal, bound to the access the waist resolved for its intent.
 * An acknowledgement is not a final status: the next read settles the row either way.
 */
export function proposalCanceller(
  loadAccess: () => Promise<ProposalAccess>,
  recorded: RecordedTransfer
): CustodyProposalCanceller {
  return {
    async read(externalId) {
      return readRecorded(await loadAccess(), recorded, externalId);
    },
    prepare: loadAccess,
    async cancel(transactionId, access) {
      return (await nonCreatingTransfers(access.route)).cancel(transactionId);
    },
  };
}
