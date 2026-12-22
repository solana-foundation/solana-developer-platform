import { type Operation, type OperationIntent, operationIntentSchema } from "@sdp/types/operations";
import { z } from "zod";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { createIdempotencyKeyStore } from "@/lib/idempotency-key-store";

/**
 * The retry keys every Earn request is sent under, persisted before it goes out: a lost response
 * retries the same request with the same key, so SDP answers with the operation it already made.
 * No "use client" directive: nothing here renders.
 */
export const operationKeys = createIdempotencyKeyStore("sdp:earn:core-actions:v1");

/**
 * Claims the retry key a request is sent under, refusing to send one the browser cannot keep.
 *
 * @param fingerprint - Every input that shapes the request.
 * @param mint - Makes a new claim's value; a random key by default.
 * @returns The claim's value.
 * @throws When browser storage is unavailable, so a lost response could not be retried safely.
 */
export function durableKey(fingerprint: string, mint?: () => string): string {
  const claim = operationKeys.claim(fingerprint, mint);
  if (!claim.persisted)
    throw new Error(
      "Save access is required to safely retry this action. Enable browser storage and try again."
    );
  return claim.key;
}

const preparationClaimSchema = z.strictObject({
  key: z.uuid(),
  intent: operationIntentSchema,
});

function restorePreparation(kept: string) {
  try {
    return preparationClaimSchema.parse(JSON.parse(kept));
  } catch {
    throw new Error(
      "The saved preparation is unavailable. Check activity before starting another request."
    );
  }
}

/**
 * Prepares a deposit or withdrawal under its retry key. The exact request is stored with the
 * key, since All can depend on a live balance: a retry sends what the first attempt sent, never
 * a request rebuilt from a newer read. Preparing never signs or moves anything.
 *
 * @param fingerprint - Every input that shapes the request, so an identical retry reuses its key.
 * @param intent - The request to keep and send.
 * @returns The prepared operation.
 */
export async function prepareEarnOperation(
  fingerprint: string,
  intent: OperationIntent
): Promise<Operation> {
  const kept = durableKey(fingerprint, () => JSON.stringify({ key: crypto.randomUUID(), intent }));
  const retained = restorePreparation(kept);
  let operation: Operation;
  if (retained.intent.kind === "earn.deposit") {
    const { kind: _, ...body } = retained.intent;
    operation = await earnDashboardClient.deposit(body, retained.key);
  } else {
    const { kind: _, ...body } = retained.intent;
    operation = await earnDashboardClient.withdraw(body, retained.key);
  }
  operationKeys.release(fingerprint, kept);
  return operation;
}

/** Sends one action on the version of an operation that was reviewed. */
function requestOperationAction(
  operation: Operation,
  action: "submit" | "cancel" | "refresh",
  optionId: string | undefined,
  key: string
): Promise<Operation> {
  const reviewed = { actionId: operation.actionId, version: operation.version };
  switch (action) {
    case "submit":
      return earnDashboardClient.submit(operation.id, reviewed, key);
    case "cancel":
      return earnDashboardClient.cancel(operation.id, key);
    case "refresh":
      return earnDashboardClient.refresh(
        operation.id,
        optionId ? { ...reviewed, optionId } : reviewed,
        key
      );
    default: {
      const unknownAction: never = action;
      throw new Error(`Unknown operation action: ${unknownAction}`);
    }
  }
}

/**
 * Acts on an operation under its retry key. A submission keeps its key, since the same
 * transaction is only ever sent once; the others release theirs once SDP answers.
 *
 * @param operation - The operation, at the version reviewed.
 * @param action - What to do with it. Cancelling a withdrawal its provider already holds answers
 *   with a new operation: the one that takes it back.
 * @param optionId - The route a refresh switches to.
 * @returns The operation SDP answered with.
 * @throws When the browser can't keep the key, or SDP refuses.
 */
export async function sendOperationAction(
  operation: Operation,
  action: "submit" | "cancel" | "refresh",
  optionId?: string
): Promise<Operation> {
  const fingerprint = JSON.stringify([
    operation.id,
    action,
    operation.actionId,
    operation.version,
    optionId,
  ]);
  const key = durableKey(fingerprint);
  const updated = await requestOperationAction(operation, action, optionId, key);
  if (action !== "submit") operationKeys.release(fingerprint, key);
  return updated;
}
