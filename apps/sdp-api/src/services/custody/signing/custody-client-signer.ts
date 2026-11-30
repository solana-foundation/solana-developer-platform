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
} from "@solana/kit";
import { custodyPolicyRefused, internalError } from "@/lib/errors";
import {
  logVendorCallFailure,
  logVendorCallSuccess,
  type VendorCallDetails,
} from "@/runtime/vendor-calls";

/** A provider SDP's own custody client serves. */
export type ClientCustodyProvider = keyof typeof CUSTODY_PROVIDER_DEFINITIONS;

export function isClientCustodyProvider(
  provider: CustodyProvider
): provider is ClientCustodyProvider {
  return Object.hasOwn(CUSTODY_PROVIDER_DEFINITIONS, provider);
}

/** A resolved provider whose signatures come through SDP's own custody client. */
export interface ClientSigningBackend {
  kind: "client";
  provider: ClientCustodyProvider;
  custodyMode: CustodyMode;
  sender: Sender;
  /** Spacing between the requests of one batch, as the provider's request delay asks. */
  requestDelayMs: number;
}

export interface CustodyClientSignerInput {
  backend: ClientSigningBackend;
  wallet: WalletRef;
  /** Runs before every signature and throws to refuse it. */
  admit: () => Promise<void>;
  /** How long one signing call, a whole batch, may take. */
  timeoutMs: number;
}

/**
 * The Kit signer for one wallet, built on the custody client. It signs transactions only, under
 * the wallet row's address. Each signature is admitted, bounded, logged once and verified by the
 * client; a refusal or a failed call becomes the API's error here, once.
 */
export function custodyClientSigner({
  backend,
  wallet,
  admit,
  timeoutMs,
}: CustodyClientSignerInput): TransactionPartialSigner {
  const details: VendorCallDetails = {
    boundary: "adapter_operation",
    cluster: currentClusterScope().cluster,
    custody_mode: backend.custodyMode,
  };
  const client = createCustodyClient(
    CUSTODY_PROVIDER_DEFINITIONS[backend.provider],
    backend.sender,
    {
      admit,
      onCall: (record) => logProviderCall(record, details),
    }
  );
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
            if (index > 0 && backend.requestDelayMs > 0) {
              await getAbortablePromise(
                new Promise((resolve) => setTimeout(resolve, index * backend.requestDelayMs)),
                signal
              );
            }
            const result = await sign({ wallet, transaction }, signal);
            return { [wallet.address]: signatureOf(result, backend.provider) };
          })
        );
      } catch (error) {
        // The rest of the batch stops sending once one signature has failed.
        batch.abort(error);
        throw apiErrorFor(error);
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
 * Today's API answer for a provider call that returned no verdict: one that did not answer in
 * time is the signing timeout's `CUSTODY_ERROR`; any other is an unexpected error, as it was
 * before SDP had its own client.
 */
function apiErrorFor(error: unknown): unknown {
  if (!(error instanceof ProviderCallError)) return error;
  switch (error.kind) {
    case "no_answer":
      return new SigningError("The custody provider did not answer", "NETWORK_ERROR", error);
    case "provider_fault":
    case "unreadable_answer":
    case "invalid_signature":
    case "conflict":
    case "credential":
    case "rate_limited":
    case "rejected":
      return error;
    default: {
      const unhandled: never = error.kind;
      throw new Error(`Unhandled provider call failure: ${String(unhandled)}`);
    }
  }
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
