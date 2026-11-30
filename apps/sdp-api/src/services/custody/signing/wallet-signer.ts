import { createCustodyClient, type ProviderCallRecord } from "@sdp/custody/client";
import { type Failed, ProviderCallError, type SignResult } from "@sdp/custody/outcome";
import type { Sender, WalletRef } from "@sdp/custody/provider";
import { CUSTODY_PROVIDER_DEFINITIONS } from "@sdp/custody/registry";
import { SigningError } from "@sdp/custody/signing";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { CustodyMode, CustodyProvider } from "@sdp/types/custody";
import {
  getAbortablePromise,
  type SignatureBytes,
  type SignatureDictionary,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import { custodyPolicyRefused, internalError } from "@/lib/errors";
import {
  logVendorCallFailure,
  logVendorCallSuccess,
  type VendorCallDetails,
} from "@/runtime/vendor-calls";

export interface WalletSignerInput {
  wallet: WalletRef;
  /** Runs before every signature and throws to refuse it. */
  admit: () => Promise<void>;
  /** How long one signing call, a whole batch, may take. */
  timeoutMs: number;
}

/** What a resolved custody provider hands the signer waist: a Kit signer for one wallet. */
export type MakeWalletSigner = (input: WalletSignerInput) => Promise<TransactionSigner>;

export type DefinedCustodyProvider = keyof typeof CUSTODY_PROVIDER_DEFINITIONS;

export function hasCustodyDefinition(
  provider: CustodyProvider
): provider is DefinedCustodyProvider {
  return Object.hasOwn(CUSTODY_PROVIDER_DEFINITIONS, provider);
}

interface WalletSignerSetup extends WalletSignerInput {
  provider: DefinedCustodyProvider;
  custodyMode: CustodyMode;
  sender: Sender;
  /** Spacing between the requests of one batch, as the provider's request delay asks. */
  requestDelayMs: number;
}

/**
 * The Kit signer for one wallet, built on the custody client. It signs transactions only, under
 * the wallet row's address. Each signature is admitted, bounded, logged once and verified by the
 * client; a refusal or a failed call becomes the API's error here, once.
 */
export function walletSigner({
  provider,
  custodyMode,
  sender,
  requestDelayMs,
  wallet,
  admit,
  timeoutMs,
}: WalletSignerSetup): TransactionPartialSigner {
  const details: VendorCallDetails = {
    boundary: "adapter_operation",
    cluster: currentClusterScope().cluster,
    custody_mode: custodyMode,
  };
  const client = createCustodyClient(CUSTODY_PROVIDER_DEFINITIONS[provider], sender, {
    admit,
    onCall: (record) => logProviderCall(record, details),
  });
  const sign = client.sign;
  if (!sign) throw internalError("Custody provider has no signing handler");

  return Object.freeze({
    address: wallet.address,
    async signTransactions(transactions, config): Promise<readonly SignatureDictionary[]> {
      const batch = new AbortController();
      const timer = setTimeout(
        () =>
          batch.abort(
            new SigningError(`Custody signing timed out after ${timeoutMs}ms`, "NETWORK_ERROR")
          ),
        timeoutMs
      );
      const signal = config?.abortSignal
        ? AbortSignal.any([config.abortSignal, batch.signal])
        : batch.signal;
      try {
        return await Promise.all(
          transactions.map(async (transaction, index) => {
            if (index > 0 && requestDelayMs > 0) {
              await getAbortablePromise(
                new Promise((resolve) => setTimeout(resolve, index * requestDelayMs)),
                signal
              );
            }
            const result = await sign({ wallet, transaction }, signal);
            return { [wallet.address]: signatureOf(result, provider) };
          })
        );
      } catch (error) {
        const answer = apiErrorFor(error, signal);
        // The rest of the batch stops sending once one signature has failed.
        batch.abort(error);
        throw answer;
      } finally {
        clearTimeout(timer);
      }
    },
  } satisfies TransactionPartialSigner);
}

function signatureOf(result: SignResult, provider: CustodyProvider): SignatureBytes {
  switch (result.phase) {
    case "signed":
      return result.signature;
    case "failed":
      throw refusalFor(result, provider);
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled signing verdict: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The cause carries the provider's raw status only, never its wording. */
function refusalFor(failed: Failed, provider: CustodyProvider): Error {
  const cause = new Error(
    `The custody provider refused to sign (${failed.reason}, ${failed.providerStatus})`
  );
  switch (failed.reason) {
    case "policy":
      return custodyPolicyRefused(cause, provider);
    // No provider with Direct Signing ends a request this way yet; it answers as an unexpected error.
    case "approver":
    case "provider":
      return cause;
    default: {
      const unhandled: never = failed.reason;
      throw new Error(`Unhandled signing failure reason: ${String(unhandled)}`);
    }
  }
}

/**
 * Only a provider that did not answer in time becomes the signing timeout's `CUSTODY_ERROR`: the
 * client's per-call deadline (a `no_answer` with no cause) or this batch's signal ending the
 * send. A connection failure, and every other failure, answers as an unexpected error, as it did
 * before SDP had its own client. Read before the batch is aborted.
 */
function apiErrorFor(error: unknown, signal: AbortSignal): unknown {
  if (
    error instanceof ProviderCallError &&
    error.kind === "no_answer" &&
    (error.cause === undefined || (signal.aborted && error.cause === signal.reason))
  ) {
    return new SigningError("The custody provider did not answer", "NETWORK_ERROR", error);
  }
  return error;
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
  } else {
    logVendorCallSuccess(record.provider, record.operation, startedAt, details);
  }
}
