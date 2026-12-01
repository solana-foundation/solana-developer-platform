import type { CustodyProvider } from "@sdp/types/custody";
import type { CustodySigningPhase } from "@sdp/types/custody-proposals";
import { type Address, getAbortablePromise } from "@solana/kit";
import {
  type CustodyTransferPhase,
  type Proposal,
  ProviderCallError,
  type SignResult,
  type Transfer,
} from "#/outcome";
import type {
  CreateProposalRequest,
  CreateTransferRequest,
  CustodyProviderDefinition,
  ProposalRef,
  Send,
  Sender,
  SignRequest,
  TransferExpectation,
  WalletRef,
} from "#/provider";
import { isSignatureOver } from "#/solana";

/** How long one provider call may take, the answer's body included. */
const PROVIDER_CALL_TIMEOUT_MS = 10_000;

export const CUSTODY_OPERATIONS = [
  "get_wallet",
  "sign",
  "proposal.create",
  "proposal.read",
  "proposal.cancel",
  "transfer.create",
  "transfer.read",
  "transfer.cancel",
] as const;
export type CustodyOperation = (typeof CUSTODY_OPERATIONS)[number];

/** Whether an operation starts something at the provider, and so asks for admission first. */
const STARTS_AT_PROVIDER = {
  get_wallet: false,
  sign: true,
  "proposal.create": true,
  "proposal.read": false,
  "proposal.cancel": false,
  "transfer.create": true,
  "transfer.read": false,
  "transfer.cancel": false,
} as const satisfies Record<CustodyOperation, boolean>;

interface Verdict {
  phase: CustodySigningPhase | CustodyTransferPhase;
  providerStatus: string;
}

/** Where a Custody Proposal stands, without the signature it may carry. */
export type ProposalStatus = Pick<Proposal, "phase" | "providerId" | "providerStatus">;

/** One provider call, reported once when it ends. `verdict` is null for a call that returns none. */
export type ProviderCallRecord = {
  provider: CustodyProvider;
  operation: CustodyOperation;
  durationMs: number;
} & ({ outcome: "succeeded"; verdict: Verdict | null } | { outcome: "failed"; cause: unknown });

export interface CustodyClientHooks {
  /**
   * Runs before every call that starts something at the provider (`sign`, `proposal.create`,
   * `transfer.create`) and throws to refuse it. Reads and cancellations never ask.
   */
  admit(): Promise<void>;
  /** Synchronous and must not throw: it runs after the provider has answered. */
  onCall(record: ProviderCallRecord): void;
}

type ClientSign = (request: SignRequest, signal?: AbortSignal) => Promise<SignResult>;

export interface CustodyClient {
  getWallet(walletId: string, signal?: AbortSignal): Promise<{ address: Address }>;
  sign: ClientSign | undefined;
  proposal:
    | {
        create(request: CreateProposalRequest, signal?: AbortSignal): Promise<Proposal>;
        /** `signed` names the wallet and transaction the proposal was created for. */
        read(ref: ProposalRef, signed: SignRequest, signal?: AbortSignal): Promise<Proposal | null>;
        /**
         * Where the proposal stands, for a caller that holds no transaction to check a signature
         * against. A signature the provider holds is never returned.
         */
        status(
          ref: ProposalRef,
          wallet: WalletRef,
          signal?: AbortSignal
        ): Promise<ProposalStatus | null>;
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
      }
    | undefined;
}

function verdictOf(result: SignResult | Proposal | ProposalStatus | Transfer): Verdict {
  return { phase: result.phase, providerStatus: result.providerStatus };
}

/** Passes a result through unless it carries a signature that is not the wallet's over the transaction. */
async function withVerifiedSignature<T extends SignResult | Proposal | null>(
  result: T,
  { wallet, transaction }: SignRequest
): Promise<T> {
  if (
    result?.phase === "signed" &&
    !(await isSignatureOver(wallet.address, result.signature, transaction.messageBytes))
  ) {
    throw new ProviderCallError("invalid_signature", null);
  }
  return result;
}

/**
 * Binds a provider's handlers to a sender. Every provider call goes through the one wrapper here:
 * admission for calls that start something, the per-call deadline, one {@link ProviderCallRecord},
 * and classification of a call that got no answer. A signature is returned only after it verifies
 * against the wallet address and transaction the caller named. A definition with a `sign` handler
 * gets a client whose `sign` is always bound.
 */
export function createCustodyClient(
  provider: CustodyProviderDefinition & Pick<Required<CustodyProviderDefinition>, "sign">,
  sender: Sender,
  hooks: CustodyClientHooks
): CustodyClient & { sign: ClientSign };
export function createCustodyClient(
  provider: CustodyProviderDefinition,
  sender: Sender,
  hooks: CustodyClientHooks
): CustodyClient;
export function createCustodyClient(
  provider: CustodyProviderDefinition,
  sender: Sender,
  hooks: CustodyClientHooks
): CustodyClient {
  async function call<T>(
    operation: CustodyOperation,
    callerSignal: AbortSignal | undefined,
    work: (send: Send) => Promise<T>,
    verdict: (result: T) => Verdict | null
  ): Promise<T> {
    callerSignal?.throwIfAborted();
    // Admission comes first and is not a provider call: a refusal is neither timed nor recorded.
    if (STARTS_AT_PROVIDER[operation]) await hooks.admit();
    const startedAt = Date.now();
    // The deadline aborts with the error the caller is to see, so a sender that honours its
    // signal and one that ignores it end the call the same way.
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new ProviderCallError("no_answer", null)),
      PROVIDER_CALL_TIMEOUT_MS
    );
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, deadline.signal])
      : deadline.signal;
    const send: Send = async (request) => {
      // A handler that sends more than once stops sending when the call has ended.
      signal.throwIfAborted();
      try {
        return await sender(request, signal);
      } catch (cause) {
        if (cause instanceof ProviderCallError) throw cause;
        throw new ProviderCallError("no_answer", null, { cause });
      }
    };
    let result: T;
    try {
      // Raced as well as signalled, so the bound holds for a sender that ignores its signal.
      result = await getAbortablePromise(work(send), signal);
    } catch (cause) {
      hooks.onCall({
        provider: provider.id,
        operation,
        durationMs: Date.now() - startedAt,
        outcome: "failed",
        cause,
      });
      throw cause;
    } finally {
      clearTimeout(timer);
    }
    hooks.onCall({
      provider: provider.id,
      operation,
      durationMs: Date.now() - startedAt,
      outcome: "succeeded",
      verdict: verdict(result),
    });
    return result;
  }

  // SDP stores some providers' wallet ids under a prefix; handlers see the provider's own id.
  const providerWalletId = (walletId: string): string =>
    provider.walletIdPrefix !== null && walletId.startsWith(provider.walletIdPrefix)
      ? walletId.slice(provider.walletIdPrefix.length)
      : walletId;
  const forProviderWallet = (wallet: WalletRef): WalletRef => ({
    ...wallet,
    walletId: providerWalletId(wallet.walletId),
  });
  const forProvider = <T extends { wallet: WalletRef }>(request: T): T => ({
    ...request,
    wallet: forProviderWallet(request.wallet),
  });

  const { sign, proposal, transfer } = provider;
  return {
    getWallet: (walletId, signal) =>
      call(
        "get_wallet",
        signal,
        (send) => provider.getWallet(send, providerWalletId(walletId)),
        () => null
      ),
    sign: sign
      ? (request, signal) =>
          call(
            "sign",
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
                withVerifiedSignature(await proposal.create(send, forProvider(request)), request),
              verdictOf
            ),
          read: (ref, signed, signal) =>
            call(
              "proposal.read",
              signal,
              async (send) =>
                withVerifiedSignature(
                  await proposal.read(send, ref, forProvider(signed).wallet),
                  signed
                ),
              (proposal) => (proposal ? verdictOf(proposal) : null)
            ),
          status: (ref, wallet, signal) =>
            call(
              "proposal.read",
              signal,
              async (send): Promise<ProposalStatus | null> => {
                const read = await proposal.read(send, ref, forProviderWallet(wallet));
                return (
                  read && {
                    phase: read.phase,
                    providerId: read.providerId,
                    providerStatus: read.providerStatus,
                  }
                );
              },
              (status) => (status ? verdictOf(status) : null)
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
        }
      : undefined,
  };
}
