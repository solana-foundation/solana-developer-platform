"use client";

import {
  isPartiallyFailedTransferBatchStatus,
  type MoneyMovementStatus,
  type PaymentTransferBatchRequest,
} from "@sdp/types/payments";
import { z } from "zod";
import { MOVEMENT_READ_PATHS, settleWhenMovementFinal } from "@/lib/dashboard-fetch";
import {
  canonicalDecimalAmount,
  isMovementInFlight,
  storageFingerprint,
  uncertainMoneyAnswerMessage,
} from "@/lib/idempotency";
import {
  createIdempotencyKeyStore,
  resetIdempotencyKeyStoresForTests,
  settleMoneyIdempotencyKey,
} from "@/lib/idempotency-key-store";
import {
  type CreateTransferBatchResult,
  createTransferBatch,
  retryTransferBatch,
  TransferBatchRequestError,
  type Translate,
} from "./payments-workspace.data";

/**
 * Browser-side durability for the transfer-batch IDEMPOTENCY KEY.
 *
 * `POST /v1/payments/transfer-batches/execute` replays by Idempotency-Key + payload
 * fingerprint, but only when the caller carries a key at all: an unkeyed retry
 * is a brand-new batch that moves the whole amount again. Storage and
 * the retire rule are the shared key store's (`lib/idempotency-key-store.ts`),
 * as for single transfers; this module owns what makes two batches the same one.
 */

export type DashboardTransferBatchRequest = PaymentTransferBatchRequest & { projectId: string };

const store = createIdempotencyKeyStore("sdp:payments:transfer-batch:idempotency:v1");
const retryStore = createIdempotencyKeyStore("sdp:payments:transfer-batch-retry:idempotency:v1");

/** @internal Test-only: clear the module-scope tiers so specs are order-independent. */
export function resetTransferBatchIdempotencyStateForTests(): void {
  resetIdempotencyKeyStoresForTests();
  unstoredDefaultReferences.clear();
}

/**
 * Orders by UTF-16 code unit, as the API does, so every browser locale puts
 * the same recipients in the same order and names the same run.
 */
function compareCodeUnits(left: string, right: string): number {
  return Number(left > right) - Number(left < right);
}

/**
 * The request in canonical form: recipients ordered by account id.
 *
 * The client treats re-selecting the same recipients in a different order as
 * the SAME intent, but the API fingerprints resolved recipients IN ORDER. Left
 * to diverge, a retry that reorders the list (remove a recipient, add it back)
 * carries the same key with a differently-ordered body, which the API refuses
 * as a fingerprint conflict — and that refusal (422) is what retires the key,
 * so the next press mints a fresh one and sends a SECOND batch for a request
 * that may already be recorded.
 *
 * Sending this form closes that: one intent has one body, so a retry is
 * byte-identical and the API replays the recorded batch instead of conflicting.
 * Recipient order carries no meaning to a batch — the same accounts receive
 * the same amounts either way.
 *
 * Each amount is spelled canonically too, as the API fingerprints it: a retry
 * that re-enters `1` for `1.0` is the same batch under the same key.
 */
export function canonicalTransferBatchRequest(
  request: DashboardTransferBatchRequest
): DashboardTransferBatchRequest {
  return {
    ...request,
    recipients: request.recipients
      .map((recipient) => ({ ...recipient, amount: canonicalDecimalAmount(recipient.amount) }))
      .sort((a, b) => compareCodeUnits(a.counterpartyAccountId, b.counterpartyAccountId)),
  };
}

/**
 * What makes two submissions the SAME batch: the Project, the source wallet, the token,
 * every recipient with its amount (in canonical spelling), and the external reference. Change any one
 * and it is a different batch, not a retry. Recipients are read in the order
 * given: the canonical order, which is also the order they are SENT in, except
 * when looking up what the previous release stored ({@link previousReleaseOrder}).
 */
function orderedRequestFingerprint(canonical: DashboardTransferBatchRequest): string {
  return JSON.stringify([
    canonical.projectId,
    canonical.externalId ?? null,
    canonical.sourceCustodyWalletId,
    canonical.token,
    canonical.recipients.map((recipient) => [
      recipient.counterpartyId,
      recipient.counterpartyAccountId,
      recipient.amount,
    ]),
  ]);
}

/**
 * The canonical request in the order the previous release put its recipients
 * (`localeCompare`), which differs from code-unit order for some ids in some
 * locales. A batch that release sent and never settled is stored under this
 * order, so its key and run name are looked up here too.
 */
function previousReleaseOrder(
  canonical: DashboardTransferBatchRequest
): DashboardTransferBatchRequest {
  return {
    ...canonical,
    recipients: [...canonical.recipients].sort((a, b) =>
      a.counterpartyAccountId.localeCompare(b.counterpartyAccountId)
    ),
  };
}

/** Where a blank Reference's generated payout run name is kept, per batch content. */
const DEFAULT_REFERENCE_STORE_PREFIX = "sdp:payments:transfer-batch:reference:v2:";
/** How long a generated name outlives an unsettled send: past any recovery. */
const DEFAULT_REFERENCE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const storedReferenceSchema = z.object({ reference: z.string(), savedAtMs: z.number().int() });
/** Default references this page minted but could not store; a batch naming one is not sent. */
const unstoredDefaultReferences = new Set<string>();

/**
 * `localStorage`, not the key store's `sessionStorage`: the run's name has to
 * survive a closed tab, a reload and a new day (HOO-2335), or a send whose
 * answer was lost would be named a new run when the wizard is reopened.
 */
function referenceStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** @param unnamed - The request in the order its recipients are read in. */
function referenceStoreName(unnamed: DashboardTransferBatchRequest): string {
  const { externalId: _ignored, ...rest } = unnamed;
  return `${DEFAULT_REFERENCE_STORE_PREFIX}${storageFingerprint(orderedRequestFingerprint(rest))}`;
}

/**
 * The payout run reference the dashboard sends when the user leaves Reference
 * blank (HOO-2335): the UTC day plus a digest of the wallet, token and
 * recipients with their amounts. The same batch sent again, from any browser
 * or by another operator, names the same run, so the API answers it with the
 * first batch or refuses it (409) instead of paying everyone again. A real
 * second identical payout the same day needs a reference of its own.
 *
 * @param request - The batch without a reference.
 * @param day - The UTC calendar day, `YYYY-MM-DD`, shared by every operator.
 */
function defaultTransferBatchReference(
  request: DashboardTransferBatchRequest,
  day: string
): string {
  const { externalId: _ignored, ...rest } = request;
  return `batch-${day}-${storageFingerprint(orderedRequestFingerprint(rest))}`;
}

/**
 * The default reference for this batch, minted on its first send and kept
 * until that send is settled, so a send whose answer was lost and is tried
 * again after midnight, in another tab or after a reload still names the same
 * run. A name the storage refuses is remembered as unstored, and
 * `sendTransferBatchUnderKey` refuses to send it: after a reload the retry
 * could name a new run.
 */
function claimDefaultTransferBatchReference(unnamed: DashboardTransferBatchRequest): string {
  const now = new Date();
  const storage = referenceStorage();
  const name = referenceStoreName(unnamed);
  for (const kept of [name, referenceStoreName(previousReleaseOrder(unnamed))]) {
    try {
      const raw = storage?.getItem(kept);
      const stored = raw ? storedReferenceSchema.safeParse(JSON.parse(raw)) : null;
      if (stored?.success && now.getTime() - stored.data.savedAtMs < DEFAULT_REFERENCE_TTL_MS) {
        return stored.data.reference;
      }
    } catch {
      // An unreadable entry is replaced below.
    }
  }
  const reference = defaultTransferBatchReference(unnamed, now.toISOString().slice(0, 10));
  try {
    if (storage === null) throw new Error("No reference storage");
    storage.setItem(name, JSON.stringify({ reference, savedAtMs: now.getTime() }));
    unstoredDefaultReferences.delete(reference);
  } catch {
    unstoredDefaultReferences.add(reference);
  }
  return reference;
}

/**
 * A partially failed batch keeps its default reference, so sending it again is
 * answered with the batch. Once a retry has finished it, the run is done: the
 * name is forgotten (while the resent recipients are still processing, only
 * once the batch reads final), so a later identical payout is a new run.
 */
function releaseReferenceWhenFinished(retried: CreateTransferBatchResult): void {
  const reference = retried.batch.externalId;
  if (reference === null || reference === undefined) return;
  const release = (status: MoneyMovementStatus) => {
    if (!isMovementInFlight(status) && !isPartiallyFailedTransferBatchStatus(status)) {
      releaseDefaultReferenceNamed(reference);
    }
  };
  if (!isMovementInFlight(retried.batch.status)) {
    release(retried.batch.status);
    return;
  }
  settleWhenMovementFinal(MOVEMENT_READ_PATHS.batch(retried.batch.id), release);
}

/** Forgets whichever stored default reference carries this name. */
function releaseDefaultReferenceNamed(reference: string): void {
  const storage = referenceStorage();
  if (storage === null) return;
  try {
    for (const name of Object.keys(storage)) {
      if (!name.startsWith(DEFAULT_REFERENCE_STORE_PREFIX)) continue;
      const raw = storage.getItem(name);
      const stored = raw ? storedReferenceSchema.safeParse(JSON.parse(raw)) : null;
      if (stored?.success && stored.data.reference === reference) storage.removeItem(name);
    }
  } catch {
    // Left to expire.
  }
}

/**
 * Forgets a settled send's default reference, so the next identical batch is a
 * new run. Found by its name, whichever recipient order it was stored under.
 */
function releaseDefaultTransferBatchReference(sent: DashboardTransferBatchRequest): void {
  if (sent.externalId !== undefined) releaseDefaultReferenceNamed(sent.externalId);
}

/**
 * The batch exactly as it is sent: in the form it is keyed by, whatever form
 * the caller passed, and always naming its payout run (a blank Reference gets
 * the durable default). Sending the result again sends the same bytes under
 * the same key, so the wizard holds it after a send it could not confirm.
 */
export function nameTransferBatchRequest(
  request: DashboardTransferBatchRequest
): DashboardTransferBatchRequest {
  const unnamed = canonicalTransferBatchRequest(request);
  return unnamed.externalId === undefined
    ? { ...unnamed, externalId: claimDefaultTransferBatchReference(unnamed) }
    : unnamed;
}

/**
 * Whether a failed send may still have recorded the batch, so the only safe
 * next step is the same request under the same key. A lost answer, a 5xx, a
 * key still in flight or any answer the key store keeps as uncertain may have
 * paid recipients; sdp-api answers a same-key retry from the batch's record.
 * Any other 4xx was refused before anything was written (or answers a
 * recorded failure, which spent the key), so the batch may be edited.
 */
export function isTransferBatchSendOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof TransferBatchRequestError)) return true;
  if (error.status < 400 || error.status >= 500) return true;
  if (error.code === "IDEMPOTENCY_KEY_IN_FLIGHT") return true;
  const answer = { status: error.status, replayed: error.replayed, code: error.code };
  return uncertainMoneyAnswerMessage(answer) !== null;
}

/**
 * Sends one batch under the key that makes a retry a retry: claimed and pinned
 * before the request goes out (a batch whose key or generated reference storage
 * refused is not sent; see `createTransferBatch`), and retired only on the dashboard-wide rule
 * (`moneyAnswerRetiresKey`): a recorded batch no longer processing, a replay or a 422 retires it, and
 * anything else keeps it, since an earlier attempt may have paid every
 * recipient. A 409 `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN` or a 422
 * `IDEMPOTENCY_KEY_REUSED` keeps it too and tells the user to check the list.
 *
 * @param request - The batch, in canonical form.
 * @param t - Translator, for the API's refusal message.
 * @returns The recorded batch.
 */
export async function sendTransferBatchUnderKey(
  request: DashboardTransferBatchRequest,
  t: Translate
): Promise<CreateTransferBatchResult> {
  const canonical = nameTransferBatchRequest(request);
  const fingerprint = keptTransferBatchFingerprint(canonical);
  // However old the kept key is, the API answers it from the batch's own row
  // (`IDEMPOTENCY_REQUIRED_ROUTES`), so it goes out: a new key could pay again.
  const { key, persisted } = store.claim(fingerprint);
  const settleKey = () => {
    store.release(fingerprint, key);
    releaseDefaultTransferBatchReference(canonical);
  };
  let result: CreateTransferBatchResult;
  try {
    const referenceStored =
      canonical.externalId === undefined || !unstoredDefaultReferences.has(canonical.externalId);
    result = await createTransferBatch(canonical, t, {
      value: key,
      persisted: persisted && referenceStored,
    });
  } catch (error) {
    if (error instanceof TransferBatchRequestError) {
      const answer = { status: error.status, replayed: error.replayed, code: error.code };
      if (settleMoneyIdempotencyKey(store, fingerprint, key, answer)) {
        releaseDefaultTransferBatchReference(canonical);
      }
      const uncertain = uncertainMoneyAnswerMessage(answer);
      if (uncertain !== null) {
        // The key is kept, so the next press is answered under it: send nothing new.
        throw new TransferBatchRequestError(t(uncertain), error.status, error.replayed, error.code);
      }
    }
    throw error;
  }
  // The batch row exists, so once it is final the key is spent and the next
  // identical batch is a new intent. While it is still processing the key is
  // kept, so that send is answered by the replay (APE-461); a partially failed
  // batch keeps it for good (APE-462): sending it again would pay the paid
  // recipients twice, so its failed ones are finished with a retry.
  if (isPartiallyFailedTransferBatchStatus(result.batch.status)) return result;
  const settled = settleMoneyIdempotencyKey(store, fingerprint, key, {
    status: 200,
    replayed: false,
    code: null,
    movementStatus: result.batch.status,
  });
  if (settled) {
    releaseDefaultTransferBatchReference(canonical);
    return result;
  }
  // A replay repeats the first answer verbatim, so only a read of the batch's
  // current state can show it final and settle the key.
  settleWhenMovementFinal(MOVEMENT_READ_PATHS.batch(result.batch.id), (status) => {
    if (!isPartiallyFailedTransferBatchStatus(status)) settleKey();
  });
  return result;
}

/**
 * The fingerprint this batch's key is kept under: the previous release's
 * recipient order when only that one holds a key, so a send it could not
 * confirm is resent under its key. The API orders recipients itself, so the
 * body's order does not change what it replays.
 */
function keptTransferBatchFingerprint(canonical: DashboardTransferBatchRequest): string {
  const fingerprint = orderedRequestFingerprint(canonical);
  const previous = orderedRequestFingerprint(previousReleaseOrder(canonical));
  return previous !== fingerprint && !store.has(fingerprint) && store.has(previous)
    ? previous
    : fingerprint;
}

/** What makes two retry presses the SAME retry: the batch, and the recipients it found failed. */
export function transferBatchRetryFingerprint(
  batchId: string,
  failedRecipientIds: readonly string[]
): string {
  return JSON.stringify([batchId, [...failedRecipientIds].sort()]);
}

/**
 * Retries a batch's failed recipients under a key kept per batch and failed
 * set, so a double press, a timeout or a reload is answered by the first
 * retry instead of sending again. The API records the retry under its key
 * before it sends anything, so a same-key press after a timeout or a 5xx is
 * answered from that record (HOO-2343). A recorded answer retires the key at
 * once, even while the resent recipients are processing: the API only ever
 * sends recipients that are failed when it runs, so a later retry under a new
 * key cannot pay anyone twice, and if they fail again the same failed set
 * must not be answered by this retry. An uncertain answer keeps the key, as
 * for a send.
 *
 * @param batchId - The batch to retry.
 * @param failedRecipientIds - Its recipients the dashboard last read as failed.
 * @param t - Translator, for the API's refusal message.
 * @returns The batch after the retry.
 */
export async function retryTransferBatchUnderKey(
  batchId: string,
  failedRecipientIds: readonly string[],
  t: Translate
): Promise<CreateTransferBatchResult> {
  const fingerprint = transferBatchRetryFingerprint(batchId, failedRecipientIds);
  const { key, persisted } = retryStore.claim(fingerprint);
  try {
    const retried = await retryTransferBatch(batchId, t, { value: key, persisted });
    retryStore.release(fingerprint, key);
    releaseReferenceWhenFinished(retried);
    return retried;
  } catch (error) {
    if (error instanceof TransferBatchRequestError) {
      const answer = { status: error.status, replayed: error.replayed, code: error.code };
      settleMoneyIdempotencyKey(retryStore, fingerprint, key, answer);
      const uncertain = uncertainMoneyAnswerMessage(answer);
      if (uncertain !== null) {
        throw new TransferBatchRequestError(t(uncertain), error.status, error.replayed, error.code);
      }
    }
    throw error;
  }
}
