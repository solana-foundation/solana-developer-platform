import {
  type CustodyClient,
  type CustodyClientHooks,
  createCustodyClient,
  type ProviderCallRecord,
} from "@sdp/custody/client";
import { ProviderCallError } from "@sdp/custody/outcome";
import type { CreatedWallet, CreateWalletRequest, Sender, WalletRef } from "@sdp/custody/provider";
import { SigningError } from "@sdp/custody/signing";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { CustodyMode } from "@sdp/types/custody";
import { isTerminalCustodyProposalPhase } from "@sdp/types/custody-proposals";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import {
  getAbortablePromise,
  type SignatureDictionary,
  type Transaction,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import { internalError } from "@/lib/errors";
import {
  logVendorCallFailure,
  logVendorCallSuccess,
  type VendorCallDetails,
} from "@/runtime/vendor-calls";
import type { Env } from "@/types/env";
import {
  type CustodyAccess,
  createCustodySender,
  type FireblocksGeneratedKeyAccess,
} from "./custody-sender";
import { type ProposalTracking, signingTimedOut, signWithWallet } from "./sign-with-wallet";
import { SigningDeadlineError } from "./signing-timeout";

export interface WalletSignerInput {
  wallet: WalletRef;
  /** Runs before every signature and throws to refuse it. */
  admit: () => Promise<void>;
  /** How long one signing call, a whole batch, may take. */
  timeoutMs: number;
}

/** What a resolved custody provider hands the signer waist: a Kit signer for one wallet. */
export type WalletSignerFactory = (input: WalletSignerInput) => Promise<TransactionSigner>;

function providerCallDetails(custodyMode: CustodyMode): VendorCallDetails {
  return {
    boundary: "adapter_operation",
    cluster: currentClusterScope().cluster,
    custody_mode: custodyMode,
  };
}

/** The hooks a wallet create runs with: SDP's create checks run first, so admission is never asked. */
export function walletCreateHooks(custodyMode: CustodyMode): CustodyClientHooks {
  const details = providerCallDetails(custodyMode);
  return {
    admit: async () => {
      throw internalError("A wallet create asks for no admission");
    },
    onCall: (record) => logProviderCall(record, details),
  };
}

function scopedSender(
  env: Env,
  access: CustodyAccess | FireblocksGeneratedKeyAccess
): Promise<Sender> {
  return createCustodySender(env, access);
}

/** Creates a wallet under the provider account the credential authenticates as. */
export async function createWalletWithCredential(
  env: Env,
  access: CustodyAccess,
  request: CreateWalletRequest,
  custodyMode: CustodyMode
): Promise<CreatedWallet> {
  const client = createCustodyClient(
    access.provider,
    await scopedSender(env, access),
    walletCreateHooks(custodyMode)
  );
  if (!client.createWallet) {
    throw new SigningError(
      `Wallet provisioning not supported for provider: ${access.provider}`,
      "INVALID_REQUEST"
    );
  }
  return client.createWallet(request);
}

/**
 * The sender for the credential checks, policy reads and vault reads that run outside SDP's
 * custody client, on the cluster in scope. Each caller bounds its own requests.
 */
export function providerCheckSender(
  env: Env,
  access: Extract<CustodyAccess, { provider: SafeProxyProvider }> | FireblocksGeneratedKeyAccess
): Promise<Sender> {
  return scopedSender(env, access);
}

export interface CustodyClientSetup {
  env: Env;
  /** The provider and the credential its requests carry. */
  access: CustodyAccess;
  custodyMode: CustodyMode;
  /** Runs before every call that starts something at the provider, and throws to refuse it. */
  admit: () => Promise<void>;
  /** Async execution persists its dispatch fence only after all provider preflight reads. */
  beforeAsyncCreate?: () => Promise<void>;
}

/** SDP's custody client for one credential: every provider call admitted, bounded and logged once. */
export async function custodyClient({
  env,
  access,
  custodyMode,
  admit,
  beforeAsyncCreate,
}: CustodyClientSetup): Promise<CustodyClient> {
  const details = providerCallDetails(custodyMode);
  return createCustodyClient(access.provider, await scopedSender(env, access), {
    admit,
    beforeAsyncCreate,
    onCall: (record) => logProviderCall(record, details),
  });
}

export type CustodyProposals = NonNullable<CustodyClient["proposal"]>;
export type CustodyTransfers = NonNullable<CustodyClient["transfer"]>;

/** The client's transfer handlers, for a transfer the provider builds and sends itself. */
export function transfersOf(client: CustodyClient): CustodyTransfers {
  if (!client.transfer) {
    throw new SigningError("Custody provider offers no transfers", "PROVIDER_NOT_CONFIGURED");
  }
  return client.transfer;
}

/**
 * The client's Custody Proposal handlers, for a flow that keeps a proposal across requests
 * instead of waiting for its signature inside one.
 */
export function proposalsOf(client: CustodyClient): CustodyProposals {
  if (!client.proposal) {
    throw new SigningError("Custody provider offers no proposals", "PROVIDER_NOT_CONFIGURED");
  }
  return client.proposal;
}

interface WalletSignerSetup extends WalletSignerInput {
  env: Env;
  access: CustodyAccess;
  custodyMode: CustodyMode;
  /** Spacing between the requests of one batch, as the provider's request delay asks. */
  requestDelayMs: number;
  /** Where this wallet's Custody Proposals are recorded, or null for a wallet signed for without a record. */
  tracking: ProposalTracking | null;
}

/** What makes a wallet's signer once the signing request names the wallet and its admission. */
export function walletSignerFactory(
  setup: Omit<WalletSignerSetup, keyof WalletSignerInput>
): WalletSignerFactory {
  return (input) => walletSigner({ ...setup, ...input });
}

/**
 * The Kit signer for one wallet, a thin layer over {@link signWithWallet}. It signs transactions
 * only, under the wallet row's address, and holds one bound for a whole batch. Each provider call
 * is admitted, bounded, logged once and verified by the client; a failed call becomes the API's
 * error here, once.
 */
async function walletSigner({
  env,
  access,
  custodyMode,
  requestDelayMs,
  tracking,
  wallet,
  admit,
  timeoutMs,
}: WalletSignerSetup): Promise<TransactionPartialSigner> {
  const { provider } = access;
  const client = await custodyClient({ env, access, custodyMode, admit });
  // Direct Signing requests overlap, spaced apart. Proposals run one after another, so a wallet
  // never has two requests waiting on its approvers from one call.
  const overlapping = client.sign !== undefined;

  return Object.freeze({
    address: wallet.address,
    async signTransactions(transactions, config): Promise<readonly SignatureDictionary[]> {
      const startedAt = Date.now();
      const batch = new AbortController();
      const timer = setTimeout(() => batch.abort(signingTimedOut(timeoutMs)), timeoutMs);
      const signal = config?.abortSignal
        ? AbortSignal.any([config.abortSignal, batch.signal])
        : batch.signal;
      const spacing = (ms: number) =>
        ms > 0
          ? getAbortablePromise(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal)
          : Promise.resolve();
      const sign = async (transaction: Transaction): Promise<SignatureDictionary> => ({
        // Raced against the batch's bound, so a withdrawal that overruns never delays the answer.
        [wallet.address]: await getAbortablePromise(
          signWithWallet(
            client,
            { wallet, transaction },
            { provider, admit, signal, startedAt, timeoutMs, tracking }
          ),
          signal
        ),
      });
      try {
        if (overlapping) {
          return await Promise.all(
            transactions.map(async (transaction, index) => {
              await spacing(index * requestDelayMs);
              return sign(transaction);
            })
          );
        }
        const signatures: SignatureDictionary[] = [];
        for (const transaction of transactions) {
          if (signatures.length > 0) await spacing(requestDelayMs);
          signatures.push(await sign(transaction));
        }
        return signatures;
      } catch (error) {
        try {
          throwApiError(error, signal);
        } finally {
          // The rest of the batch stops sending once one signature has failed.
          batch.abort(error);
        }
      } finally {
        clearTimeout(timer);
      }
    },
  } satisfies TransactionPartialSigner);
}

/**
 * Only a provider that did not answer becomes the signing timeout's `CUSTODY_ERROR`: a `no_answer`
 * with no cause (the client's per-request deadline, or an answer Safe Proxy gave itself instead of
 * the provider's, such as its own 5xx) or this batch's signal ending the send. A connection
 * failure, and every other failure, answers as an unexpected error, as it did before SDP had its
 * own client. Read before the batch is aborted.
 */
export function throwApiError(cause: unknown, signal: AbortSignal): never {
  // The batch's own bound ran out: its deadline error is the answer, so callers can tell nobody
  // signed in time from a provider failure, whichever of the two rejections arrived first.
  const deadline = signal.aborted && signal.reason instanceof SigningDeadlineError;
  if (
    deadline &&
    (cause === signal.reason ||
      (cause instanceof ProviderCallError &&
        cause.kind === "no_answer" &&
        cause.cause === signal.reason))
  ) {
    throw signal.reason;
  }
  if (
    cause instanceof ProviderCallError &&
    cause.kind === "no_answer" &&
    (cause.cause === undefined || (signal.aborted && cause.cause === signal.reason))
  ) {
    throw new SigningError("The custody provider did not answer", "NETWORK_ERROR", cause);
  }
  throw cause;
}

/** A read that found no verdict yet: the request is still waiting, or the read carries none. */
function isUndecidedRead(record: ProviderCallRecord & { outcome: "succeeded" }): boolean {
  if (
    record.operation !== "proposal.read" &&
    record.operation !== "transfer.read" &&
    record.operation !== "async_transaction.read"
  )
    return false;
  return record.verdict === null || !isTerminalCustodyProposalPhase(record.verdict.phase);
}

function logProviderCall(record: ProviderCallRecord, details: VendorCallDetails): void {
  const startedAt = Date.now() - record.durationMs;
  if (record.outcome === "failed") {
    logVendorCallFailure(record.provider, record.operation, record.cause, startedAt, details);
  } else if (record.verdict?.phase === "failed") {
    const refusal = new Error(
      `Custody provider verdict: failed (${record.verdict.providerStatus})`
    );
    logVendorCallFailure(record.provider, record.operation, refusal, startedAt, details);
  } else if (!isUndecidedRead(record)) {
    // A proposal or transfer is read many times while it waits; only a read that decides it is logged.
    logVendorCallSuccess(record.provider, record.operation, startedAt, details);
  }
}

/** Provider-owned execution is separate from both signing and sponsorship. */
export async function asyncTransactionsFor(setup: CustodyClientSetup) {
  const calls = (await custodyClient(setup)).asyncTransaction;
  if (!calls)
    throw new SigningError("Custody provider cannot submit program calls", "INVALID_REQUEST");
  return calls;
}
