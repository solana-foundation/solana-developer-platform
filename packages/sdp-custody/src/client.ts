import type { CustodyProvider } from "@sdp/types/custody";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import {
  type Address,
  getAbortablePromise,
  getPublicKeyFromAddress,
  getTransactionSize,
  getTransactionSizeLimit,
  isSignatureBytes,
  type ReadonlyUint8Array,
  type SignatureBytes,
  verifySignature,
} from "@solana/kit";
import {
  AsyncCreateNotSentError,
  type AsyncTransaction,
  attributeCallError,
  CustodyApprovalExpiredError,
  type CustodySignOnlyPhase,
  type CustodyTransferPhase,
  type Proposal,
  type ProposalAnswer,
  ProviderCallError,
  type SignResult,
  type Transfer,
  UnattributedCallError,
} from "#/outcome";
import {
  type AsyncExecutionComparison,
  type AsyncTransactionRef,
  asyncExecutionComparisonSchema,
  type CreatedWallet,
  type CreateProposalRequest,
  type CreateTransferRequest,
  type CreateWalletRequest,
  type CustodyProviderDefinition,
  type DestinationState,
  type ProposalRef,
  type ProposalStatus,
  type ProviderAccount,
  type Send,
  type Sender,
  type SignRequest,
  type TransferAsset,
  type TransferExpectation,
  type WalletRef,
} from "#/provider";
import { fireblocksProvider } from "#/providers/fireblocks/definition";
import { localProvider } from "#/providers/local/definition";
import { privyProvider } from "#/providers/privy/definition";

/**
 * Every custody provider SDP's own client serves, under its own id. A provider not listed here
 * still signs through its keychain adapter.
 */
const CUSTODY_PROVIDER_DEFINITIONS = {
  fireblocks: fireblocksProvider,
  local: localProvider,
  privy: privyProvider,
} as const satisfies { [Id in CustodyProvider]?: CustodyProviderDefinition & { id: Id } };

/** A provider SDP's own client serves. */
export type DefinedCustodyProvider = keyof typeof CUSTODY_PROVIDER_DEFINITIONS;

/** A provider reached through its keychain adapter, not SDP's own client. */
export type KeychainCustodyProvider = Exclude<CustodyProvider, DefinedCustodyProvider>;

export function hasCustodyDefinition(
  provider: CustodyProvider
): provider is DefinedCustodyProvider {
  return Object.hasOwn(CUSTODY_PROVIDER_DEFINITIONS, provider);
}

/** Whether a provider's wallets propose instead of signing: it offers proposals and no direct signing. */
export function proposesInsteadOfSigning(provider: CustodyProvider): boolean {
  if (!hasCustodyDefinition(provider)) return false;
  const definition: CustodyProviderDefinition = CUSTODY_PROVIDER_DEFINITIONS[provider];
  return (
    definition.sign === undefined &&
    (definition.proposal !== undefined || definition.transfer !== undefined)
  );
}

/** Packet space an async provider reserves for the changes it makes before signing. */
export function asyncTransactionAdditionalBytes(provider: CustodyProvider): number {
  if (!hasCustodyDefinition(provider)) throw new Error(`No async definition for ${provider}`);
  const definition: CustodyProviderDefinition = CUSTODY_PROVIDER_DEFINITIONS[provider];
  if (definition.asyncTransaction === undefined)
    throw new Error(`No async execution for ${provider}`);
  return definition.asyncTransaction.additionalTransactionBytes;
}

/**
 * The account a proposing provider binds each proposal to, read without a credential: a binding
 * is checked before any credential is decrypted. Undefined for a provider that binds none.
 */
export function custodyAccountOf(provider: CustodyProvider): ProviderAccount<unknown> | undefined {
  if (!hasCustodyDefinition(provider)) return undefined;
  const definition: CustodyProviderDefinition = CUSTODY_PROVIDER_DEFINITIONS[provider];
  return definition.account;
}

/** How long one provider request may take, the answer's body included. */
const PROVIDER_REQUEST_TIMEOUT_MS = 10_000;

export const CUSTODY_OPERATIONS = [
  "wallet.get",
  "wallet.create",
  "wallet.sign",
  "proposal.create",
  "proposal.read",
  "proposal.cancel",
  "async_transaction.create",
  "async_transaction.read",
  "async_transaction.cancel",
  "transfer.create",
  "transfer.read",
  "transfer.cancel",
  "transfer.asset",
  "transfer.destination",
] as const;
export type CustodyOperation = (typeof CUSTODY_OPERATIONS)[number];

/**
 * Whether an operation asks for admission first. A wallet create starts something but asks for
 * none: SDP's create checks run before the call is made.
 */
const ASKS_ADMISSION = {
  "wallet.get": false,
  "wallet.create": false,
  "wallet.sign": true,
  "proposal.create": true,
  "proposal.read": false,
  "proposal.cancel": false,
  // The asynchronous create runs admission once at the POST boundary, after vault preflight.
  "async_transaction.create": false,
  "async_transaction.read": false,
  "async_transaction.cancel": false,
  "transfer.create": true,
  "transfer.read": false,
  "transfer.cancel": false,
  "transfer.asset": false,
  "transfer.destination": false,
} as const satisfies Record<CustodyOperation, boolean>;

interface Verdict {
  phase: CustodySignOnlyPhase | CustodyTransferPhase;
  providerStatus: string;
}

/** One provider call, reported once when it ends. `verdict` is null for a call that returns none. */
export type ProviderCallRecord = {
  provider: CustodyProvider;
  operation: CustodyOperation;
  durationMs: number;
} & ({ outcome: "succeeded"; verdict: Verdict | null } | { outcome: "failed"; cause: unknown });

export interface CustodyClientHooks {
  /**
   * Runs before every call that starts something at the provider (`sign`, `proposal.create`,
   * `transfer.create`) and throws to refuse it. Reads, cancellations and wallet creates never ask.
   */
  admit(): Promise<void>;
  /** Persist dispatch evidence immediately before the first async-create POST, after read-only preflight. */
  beforeAsyncCreate?(): Promise<void>;
  /** Synchronous and must not throw: it runs after the provider has answered. */
  onCall(record: ProviderCallRecord): void;
}

type ClientSign = (request: SignRequest, signal?: AbortSignal) => Promise<SignResult>;

export interface CustodyClient {
  getWallet(walletId: string, signal?: AbortSignal): Promise<{ address: Address }>;
  /** The wallet id comes back as SDP stores it, under the provider's prefix. */
  createWallet:
    | ((
        request: CreateWalletRequest,
        signal?: AbortSignal
      ) => Promise<CreatedWallet & { address: Address }>)
    | undefined;
  sign: ClientSign | undefined;
  proposal:
    | {
        create(request: CreateProposalRequest, signal?: AbortSignal): Promise<Proposal>;
        /** `signed` names the wallet and transaction the proposal was created for. */
        read(ref: ProposalRef, signed: SignRequest, signal?: AbortSignal): Promise<Proposal | null>;
        /** The proposal's id and status in the provider's words: no verdict, never a signature. */
        status(
          ref: ProposalRef,
          wallet: WalletRef,
          signal?: AbortSignal
        ): Promise<ProposalStatus | null>;
        cancel(providerId: string, signal?: AbortSignal): Promise<boolean>;
      }
    | undefined;
  asyncTransaction:
    | {
        create(
          request: CreateProposalRequest & { approvalDeadline: Date },
          signal?: AbortSignal
        ): Promise<AsyncTransaction>;
        read(
          ref: AsyncTransactionRef,
          wallet: WalletRef,
          signal?: AbortSignal
        ): Promise<AsyncTransaction | null>;
        cancel(providerId: string, signal?: AbortSignal): Promise<boolean>;
      }
    | undefined;
  transfer:
    | {
        create(request: CreateTransferRequest, signal?: AbortSignal): Promise<Transfer>;
        read(
          ref: ProposalRef,
          expected: TransferExpectation,
          signal?: AbortSignal
        ): Promise<Transfer | null>;
        cancel(providerId: string, signal?: AbortSignal): Promise<boolean>;
        asset(token: { mint: Address | null }, signal?: AbortSignal): Promise<TransferAsset | null>;
        destination(
          destination: { assetId: string; address: string },
          signal?: AbortSignal
        ): Promise<DestinationState>;
      }
    | undefined;
}

function verdictOf(result: SignResult | Proposal | Transfer | AsyncTransaction): Verdict {
  return { phase: result.phase, providerStatus: result.providerStatus };
}

/**
 * Whether `signature` is `address`'s Ed25519 signature over exactly `messageBytes`.
 *
 * Callers pass the bytes they compiled and the address on the wallet row, never bytes or an
 * address a provider returned. Both inputs are copied first: on the installed Kit a view shorter
 * than its backing buffer can be verified against the whole buffer.
 */
export async function isSignatureOver(
  address: Address,
  signature: SignatureBytes,
  messageBytes: ReadonlyUint8Array
): Promise<boolean> {
  const signatureCopy = new Uint8Array(signature);
  if (!isSignatureBytes(signatureCopy)) return false;
  const publicKey = await getPublicKeyFromAddress(address);
  return verifySignature(publicKey, signatureCopy, new Uint8Array(messageBytes));
}

/** Passes a result through unless it carries a signature that is not the wallet's over the transaction. */
async function withVerifiedSignature(
  result: SignResult,
  { wallet, transaction }: SignRequest
): Promise<SignResult> {
  if (
    result.phase === "signed" &&
    !(await isSignatureOver(wallet.address, result.signature, transaction.messageBytes))
  ) {
    throw new UnattributedCallError({ kind: "invalid_signature" }, null);
  }
  return result;
}

/**
 * A provider's answer about a sign-only request, believed only where it fits the request SDP made:
 * the provider never put the transaction on chain itself, and a signed answer carries exactly one
 * signature, which verifies against the wallet address and transaction the caller named.
 */
async function verifyProposalAnswer(
  answer: ProposalAnswer,
  { wallet, transaction }: SignRequest
): Promise<Proposal> {
  switch (answer.phase) {
    case "submitted":
      throw new UnattributedCallError({ kind: "conflict", reason: "broadcast" }, null);
    case "signed": {
      const signature = onlySignature(answer.signatures);
      if (!(await isSignatureOver(wallet.address, signature, transaction.messageBytes)))
        throw new UnattributedCallError({ kind: "invalid_signature" }, null);
      const { providerId, providerStatus } = answer;
      return { phase: "signed", providerId, providerStatus, signature };
    }
    case "pending":
    case "executing":
    case "cancelled":
    case "failed":
      return answer;
    default: {
      const unhandled: never = answer;
      return unhandled;
    }
  }
}

/** The status of a proposal answer that fits its request, for a caller that has no transaction to verify a signature over. */
function verifiedProposalStatus(answer: ProposalAnswer): ProposalStatus {
  const { providerId, providerStatus } = answer;
  switch (answer.phase) {
    case "submitted":
      throw new UnattributedCallError({ kind: "conflict", reason: "broadcast" }, null);
    case "signed":
      onlySignature(answer.signatures);
      return { providerId, phase: answer.phase, providerStatus };
    case "pending":
    case "executing":
    case "cancelled":
    case "failed":
      return { providerId, phase: answer.phase, providerStatus };
    default: {
      const unhandled: never = answer;
      return unhandled;
    }
  }
}

/** A sign-only request is signed once; any other count is not an answer to trust. */
function onlySignature(signatures: readonly SignatureBytes[]): SignatureBytes {
  const [signature, ...others] = signatures;
  if (signature === undefined || others.length > 0)
    throw new UnattributedCallError({ kind: "conflict", reason: "signature_count" }, null);
  return signature;
}

/**
 * Binds a provider's handlers to a sender. Every provider call goes through the one wrapper here:
 * admission for calls that start something, a deadline on each request, one
 * {@link ProviderCallRecord}, and classification of a request that got no answer. A signature is
 * returned only after it verifies against the wallet address and transaction the caller named.
 */
export function createCustodyClient(
  provider: DefinedCustodyProvider,
  sender: Sender,
  hooks: CustodyClientHooks
): CustodyClient {
  const definition: CustodyProviderDefinition = CUSTODY_PROVIDER_DEFINITIONS[provider];
  async function call<T>(
    operation: CustodyOperation,
    callerSignal: AbortSignal | undefined,
    work: (send: Send) => Promise<T>,
    verdict: (result: T) => Verdict | null
  ): Promise<T> {
    callerSignal?.throwIfAborted();
    // Admission comes first and is not a provider call: a refusal is neither timed nor recorded.
    if (ASKS_ADMISSION[operation]) await hooks.admit();
    const startedAt = Date.now();
    const ended = new AbortController();
    const callSignal = callerSignal ? AbortSignal.any([callerSignal, ended.signal]) : ended.signal;
    const send: Send = async (request) => {
      // A handler that sends more than once stops sending when the call has ended.
      callSignal.throwIfAborted();
      // Each request has its own deadline, which aborts with the error the caller is to see, so a
      // sender that honours its signal and one that ignores it end the request the same way.
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new UnattributedCallError({ kind: "no_answer" }, null)),
        PROVIDER_REQUEST_TIMEOUT_MS
      );
      const signal = AbortSignal.any([callSignal, deadline.signal]);
      try {
        // Raced as well as signalled, so the bound holds for a sender that ignores its signal.
        return await getAbortablePromise(sender(request, signal), signal);
      } catch (cause) {
        if (cause instanceof UnattributedCallError) throw cause;
        throw new UnattributedCallError({ kind: "no_answer" }, null, { cause });
      } finally {
        clearTimeout(timer);
      }
    };
    let result: T;
    try {
      result = await getAbortablePromise(work(send), callerSignal);
    } catch (cause) {
      // Every provider call failure leaves the client naming the provider and the operation.
      const failure =
        cause instanceof UnattributedCallError
          ? attributeCallError(definition.id, operation, cause)
          : cause;
      hooks.onCall({
        provider: definition.id,
        operation,
        durationMs: Date.now() - startedAt,
        outcome: "failed",
        cause: failure,
      });
      throw failure;
    } finally {
      ended.abort();
    }
    hooks.onCall({
      provider: definition.id,
      operation,
      durationMs: Date.now() - startedAt,
      outcome: "succeeded",
      verdict: verdict(result),
    });
    return result;
  }

  // SDP stores some providers' wallet ids under a prefix; handlers see the provider's own id.
  const providerWalletId = (walletId: string): string =>
    definition.walletIdPrefix !== null && walletId.startsWith(definition.walletIdPrefix)
      ? walletId.slice(definition.walletIdPrefix.length)
      : walletId;
  const forProviderWallet = (wallet: WalletRef): WalletRef => ({
    ...wallet,
    walletId: providerWalletId(wallet.walletId),
  });
  const forProvider = <T extends { wallet: WalletRef }>(request: T): T => ({
    ...request,
    wallet: forProviderWallet(request.wallet),
  });

  const storedWalletId = (walletId: string): string =>
    definition.walletIdPrefix === null ? walletId : `${definition.walletIdPrefix}${walletId}`;

  const { createWallet, sign, proposal, asyncTransaction, transfer } = definition;
  return {
    getWallet: (walletId, signal) =>
      call(
        "wallet.get",
        signal,
        (send) => definition.getWallet(send, providerWalletId(walletId)),
        () => null
      ),
    createWallet: createWallet
      ? (request, signal) =>
          call(
            "wallet.create",
            signal,
            async (send) => {
              const created = await createWallet(send, request);
              return { ...created, walletId: storedWalletId(created.walletId) };
            },
            () => null
          )
      : undefined,
    sign: sign
      ? (request, signal) =>
          call(
            "wallet.sign",
            signal,
            async (send) => withVerifiedSignature(await sign(send, forProvider(request)), request),
            verdictOf
          )
      : undefined,
    proposal: proposal
      ? {
          create: (request, signal) =>
            call(
              "proposal.create",
              signal,
              async (send) =>
                verifyProposalAnswer(await proposal.create(send, forProvider(request)), request),
              verdictOf
            ),
          read: (ref, signed, signal) =>
            call(
              "proposal.read",
              signal,
              async (send) => {
                const answer = await proposal.read(send, ref, forProvider(signed).wallet);
                return answer && verifyProposalAnswer(answer, signed);
              },
              (proposal) => (proposal ? verdictOf(proposal) : null)
            ),
          status: (ref, wallet, signal) =>
            call(
              "proposal.read",
              signal,
              async (send) => {
                const answer = await proposal.read(send, ref, forProviderWallet(wallet));
                return answer && verifiedProposalStatus(answer);
              },
              () => null
            ),
          cancel: (providerId, signal) =>
            call(
              "proposal.cancel",
              signal,
              (send) => proposal.cancel(send, providerId),
              () => null
            ),
        }
      : undefined,
    asyncTransaction: asyncTransaction
      ? {
          create: ({ approvalDeadline, ...request }, signal) =>
            call(
              "async_transaction.create",
              signal,
              async (send) => {
                // A vault preflight may cross the cutoff. Only classify expiry as a
                // definite refusal before the first mutation has left this client.
                let mutationStarted = false;
                const sendBeforeDeadline: Send = async (outgoing) => {
                  if (!mutationStarted && outgoing.method === "POST") {
                    await hooks.admit();
                    if (isStoredDeadlineReached(approvalDeadline, Date.now()))
                      throw new CustodyApprovalExpiredError();
                    await hooks.beforeAsyncCreate?.();
                  }
                  if (!mutationStarted && isStoredDeadlineReached(approvalDeadline, Date.now()))
                    throw new CustodyApprovalExpiredError();
                  if (outgoing.method === "POST") mutationStarted = true;
                  return send(outgoing);
                };
                try {
                  if (
                    getTransactionSize(request.transaction) +
                      asyncTransaction.additionalTransactionBytes >
                    getTransactionSizeLimit(request.transaction)
                  )
                    throw new UnattributedCallError({ kind: "rejected" }, null);
                  return await asyncTransaction.create(sendBeforeDeadline, forProvider(request));
                } catch (cause) {
                  // A failure before the POST left nothing at the provider for the permanent
                  // external identity to find, so the executor may end the unsent attempt. Once
                  // the POST may have left, only observation answers the request.
                  if (
                    !mutationStarted &&
                    !(cause instanceof CustodyApprovalExpiredError) &&
                    !(cause instanceof ProviderCallError && cause.outcome === "refused")
                  )
                    throw new AsyncCreateNotSentError(cause);
                  throw cause;
                }
              },
              verdictOf
            ),
          read: (ref, wallet, signal) =>
            call(
              "async_transaction.read",
              signal,
              (send) => asyncTransaction.read(send, ref, forProviderWallet(wallet)),
              (read) => (read ? verdictOf(read) : null)
            ),
          cancel: (providerId, signal) =>
            call(
              "async_transaction.cancel",
              signal,
              (send) => asyncTransaction.cancel(send, providerId),
              () => null
            ),
        }
      : undefined,
    transfer: transfer
      ? {
          create: (request, signal) =>
            call(
              "transfer.create",
              signal,
              (send) => transfer.create(send, forProvider(request)),
              verdictOf
            ),
          read: (ref, expected, signal) =>
            call(
              "transfer.read",
              signal,
              (send) => transfer.read(send, ref, forProvider(expected)),
              (read) => (read ? verdictOf(read) : null)
            ),
          cancel: (providerId, signal) =>
            call(
              "transfer.cancel",
              signal,
              (send) => transfer.cancel(send, providerId),
              () => null
            ),
          asset: (token, signal) =>
            call(
              "transfer.asset",
              signal,
              (send) => transfer.asset(send, token),
              () => null
            ),
          destination: (destination, signal) =>
            call(
              "transfer.destination",
              signal,
              (send) => transfer.destination(send, destination),
              () => null
            ),
        }
      : undefined,
  };
}

/** Receipt validation belongs to the provider adapter; it never signs or broadcasts. */
export function verifyAsyncTransactionExecution(
  provider: CustodyProvider,
  requested: Parameters<
    NonNullable<CustodyProviderDefinition["asyncTransaction"]>["verifyExecution"]
  >[0],
  executed: Parameters<
    NonNullable<CustodyProviderDefinition["asyncTransaction"]>["verifyExecution"]
  >[1]
): AsyncExecutionComparison {
  if (!hasCustodyDefinition(provider)) throw new UnattributedCallError({ kind: "rejected" }, null);
  const definition: CustodyProviderDefinition = CUSTODY_PROVIDER_DEFINITIONS[provider];
  if (!definition.asyncTransaction) throw new UnattributedCallError({ kind: "rejected" }, null);
  return asyncExecutionComparisonSchema.parse(
    definition.asyncTransaction.verifyExecution(requested, executed)
  );
}
