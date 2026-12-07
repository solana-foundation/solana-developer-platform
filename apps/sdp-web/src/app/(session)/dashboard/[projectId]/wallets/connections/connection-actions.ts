"use server";

import { CUSTODY_PROVIDERS, type CustodyProvider } from "@sdp/types/custody";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getTranslations } from "@/i18n/server";
import {
  type ApiAnswer,
  actionIdempotencyHeaders,
  isOutcomeUnknownAnswer,
} from "@/lib/idempotency";
import {
  createSdpApiClient,
  extractSdpApiError,
  requestProjectHref,
  sdpApiAnswer,
} from "@/lib/sdp-api";
import type { CustodyOutcomeKind } from "./verification-outcome";
import { resolveHttpOutcome, resolveRotationOutcome } from "./verification-outcome";

/**
 * Every lifecycle action answers in one of three ways, and the third is the
 * point: `unknown` means the request may well have committed, so the UI must
 * offer a re-read rather than report a failure. Actions never throw — a
 * rejected promise would skip the branch that distinguishes the three. The one
 * exception is a `provider` outside the custody catalog: that is a broken
 * caller, refused before any request is sent.
 */
export type CustodyActionResult =
  | { status: "success" }
  | { status: "failed"; kind: CustodyOutcomeKind; message: string; answer?: ApiAnswer }
  | { status: "unknown"; message: string; answer?: ApiAnswer };

interface RotationResponse {
  providerCredential: { id: string };
  rotation: { status: "success" | "failed" | "retry_unknown"; code?: string };
}

const custodyProviderSchema = z.enum(CUSTODY_PROVIDERS);

async function revalidateCustody(provider: CustodyProvider, connectionId?: string) {
  revalidatePath(await requestProjectHref(`/dashboard/integrations/${provider}`));
  if (connectionId) {
    revalidatePath(
      await requestProjectHref(`/dashboard/integrations/${provider}/connections/${connectionId}`)
    );
  }
  // Wallet surfaces read the same connections, so a new wallet or a credential
  // change shows there too.
  revalidatePath(await requestProjectHref("/dashboard/wallets"));
}

/**
 * Classify a thrown request. Mirrors the server-side split in `byok-actions.ts`:
 * under 500 and not 408/429, the server answered and nothing committed;
 * anything else — including no response at all — leaves the outcome open.
 * `answer` tells a browser-keyed action what the answer settles about its
 * key (`useActionIdempotencyKey`), replays included.
 */
function classifyThrown(
  error: unknown,
  t: Awaited<ReturnType<typeof getTranslations>>,
  fallback: string
): Exclude<CustodyActionResult, { status: "success" }> {
  const { status, message } = extractSdpApiError(error);
  const answer = sdpApiAnswer(error);
  // The key's original request never recorded its outcome: it may have run.
  if (isOutcomeUnknownAnswer(answer)) {
    return { status: "unknown", message: t("Shared.idempotency.outcomeUnknownCheckList"), answer };
  }
  if (status !== null && status < 500 && status !== 408 && status !== 429) {
    return {
      status: "failed",
      kind: resolveHttpOutcome(status).kind,
      message: message || fallback,
      answer,
    };
  }
  return { status: "unknown", message: message || fallback, answer };
}

/**
 * Replaces the credentials behind this account for every connection that uses
 * them. The idempotency key is minted by the client per user intent and MUST be
 * reused verbatim on retry: the server replays the original result for a
 * repeated key rather than opening a second rotation.
 *
 * Note the rejection path — an invalid or foreign-account credential comes back
 * on an HTTP **200** with `rotation.status === "failed"`, so the result body is
 * what settles this, not the status code.
 *
 * @param formData - `credentialId`, `connectionId`, `idempotencyKey`, `appId`, `appSecret`.
 * @param provider - The connection's provider, used to revalidate its integration pages.
 * @param isRecoveryAttempt - Whether this replays an earlier submission whose outcome is unknown.
 * @returns The rotation outcome.
 */
export async function rotateCredentialsAction(
  formData: FormData,
  provider: CustodyProvider,
  isRecoveryAttempt: boolean
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  const fallback = t("DashboardCustody.rotateFailed");

  const credentialId = String(formData.get("credentialId") ?? "").trim();
  const connectionId = String(formData.get("connectionId") ?? "").trim();
  const idempotencyKey = String(formData.get("idempotencyKey") ?? "").trim();
  const fields =
    provider === "anchorage"
      ? {
          apiKey: String(formData.get("apiKey") ?? "").trim(),
          signingKeyHex: String(formData.get("signingKeyHex") ?? "").trim(),
          walletId: String(formData.get("walletId") ?? "").trim(),
        }
      : provider === "fireblocks"
        ? {
            apiKey: String(formData.get("apiKey") ?? "").trim(),
            signingKeyId: String(formData.get("signingKeyId") ?? "").trim(),
            vaultAccountId: String(formData.get("vaultAccountId") ?? "").trim(),
          }
        : {
            appId: String(formData.get("appId") ?? "").trim(),
            appSecret: String(formData.get("appSecret") ?? ""),
          };

  if (!credentialId || !idempotencyKey || Object.values(fields).some((value) => !value.trim())) {
    return {
      status: "failed",
      kind: "invalid_credentials",
      message: t("DashboardCustody.byokMissingFields"),
    };
  }

  let result: RotationResponse;
  try {
    const client = await createSdpApiClient();
    result = await client.fetch<RotationResponse>(
      `/internal/dashboard/custody/provider-credentials/${encodeURIComponent(credentialId)}/rotate`,
      {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ provider: custodyProvider, fields }),
      }
    );
  } catch (error) {
    const result = classifyThrown(error, t, fallback);
    // A replay can be refused before the server reads the original outcome.
    // Only a rotation result can settle an earlier unknown submission.
    return isRecoveryAttempt ? { status: "unknown", message: result.message } : result;
  }

  const outcome = resolveRotationOutcome(result.rotation);
  if (!outcome) {
    await revalidateCustody(custodyProvider, connectionId);
    return { status: "success" };
  }
  // A candidate now exists server-side even though it did not cut over, so the
  // page must be re-read either way: the credentials card has a pending
  // rotation to offer retry or cancel on.
  await revalidateCustody(custodyProvider, connectionId);
  return outcome.kind === "unknown"
    ? { status: "unknown", message: t("DashboardCustody.rotateUnknown") }
    : { status: "failed", kind: outcome.kind, message: fallback };
}

/** Settles a rotation candidate left pending by an unknown outcome. */
export async function completeRotationAction(
  candidateId: string,
  provider: CustodyProvider,
  connectionId: string
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  let result: RotationResponse;
  try {
    const client = await createSdpApiClient();
    result = await client.fetch<RotationResponse>(
      `/internal/dashboard/custody/provider-credentials/${encodeURIComponent(candidateId)}/complete-rotation`,
      { method: "POST", body: JSON.stringify({}) }
    );
  } catch (error) {
    return classifyThrown(error, t, t("DashboardCustody.rotateFailed"));
  }

  await revalidateCustody(custodyProvider, connectionId);
  const outcome = resolveRotationOutcome(result.rotation);
  if (!outcome) return { status: "success" };
  return outcome.kind === "unknown"
    ? { status: "unknown", message: t("DashboardCustody.rotateUnknown") }
    : { status: "failed", kind: outcome.kind, message: t("DashboardCustody.rotateFailed") };
}

/**
 * Cancels a pending rotation candidate. This is credential deactivation aimed
 * at the candidate rather than the active credential — the API distinguishes
 * the two intents in its audit trail.
 */
export async function cancelRotationAction(
  candidateId: string,
  provider: CustodyProvider,
  connectionId: string
): Promise<CustodyActionResult> {
  return deactivateCredentialAction(candidateId, provider, connectionId);
}

/** Restores the immediately previous credentials, inside the 24-hour window. */
export async function rollbackCredentialAction(
  credentialId: string,
  provider: CustodyProvider,
  connectionId: string
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  try {
    const client = await createSdpApiClient();
    await client.fetch(
      `/internal/dashboard/custody/provider-credentials/${encodeURIComponent(credentialId)}/rollback-rotation`,
      { method: "POST", body: JSON.stringify({}) }
    );
  } catch (error) {
    return classifyThrown(error, t, t("DashboardCustody.rollbackFailed"));
  }
  await revalidateCustody(custodyProvider, connectionId);
  return { status: "success" };
}

/** Deactivates credentials nothing references any more; deletes the stored secret. */
export async function deactivateCredentialAction(
  credentialId: string,
  provider: CustodyProvider,
  connectionId: string
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  try {
    const client = await createSdpApiClient();
    await client.fetch(
      `/internal/dashboard/custody/provider-credentials/${encodeURIComponent(credentialId)}/deactivate`,
      { method: "POST", body: JSON.stringify({}) }
    );
  } catch (error) {
    return classifyThrown(error, t, t("DashboardCustody.deactivateCredentialsFailed"));
  }
  await revalidateCustody(custodyProvider, connectionId);
  return { status: "success" };
}

/** Permanently ends a connection. Refused by the API while it has active wallets. */
export async function deactivateConnectionAction(
  connectionId: string,
  provider: CustodyProvider
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  try {
    const client = await createSdpApiClient();
    await client.fetch(
      `/internal/dashboard/custody/connections/${encodeURIComponent(connectionId)}/deactivate`,
      { method: "POST", body: JSON.stringify({}) }
    );
  } catch (error) {
    return classifyThrown(error, t, t("DashboardCustody.deactivateConnectionFailed"));
  }
  await revalidateCustody(custodyProvider, connectionId);
  return { status: "success" };
}

/**
 * Cancels unfinished setup and starts stored-secret cleanup.
 * The deactivated connection remains in the list for history.
 */
export async function cancelSetupAction(
  connectionId: string,
  provider: CustodyProvider
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  try {
    const client = await createSdpApiClient();
    await client.fetch(
      `/internal/dashboard/custody/connections/${encodeURIComponent(connectionId)}/cancel-installation`,
      { method: "POST", body: JSON.stringify({}) }
    );
  } catch (error) {
    return classifyThrown(error, t, t("DashboardCustody.cancelSetupFailed"));
  }
  await revalidateCustody(custodyProvider);
  return { status: "success" };
}

/**
 * Creates a wallet inside this connection's provider account.
 *
 * Deliberately not auto-retried on an unknown outcome: wallet creation is not
 * idempotent here, so a silent retry could mint a second wallet. The dialog
 * tells the user to check the list first.
 *
 * @param formData - `connectionId` and an optional `label`.
 * @param provider - The connection's provider, used to revalidate its integration pages.
 * @returns The creation outcome.
 */
export async function createConnectionWalletAction(
  formData: FormData,
  provider: CustodyProvider
): Promise<CustodyActionResult> {
  const custodyProvider = custodyProviderSchema.parse(provider);
  const t = await getTranslations();
  const connectionId = String(formData.get("connectionId") ?? "").trim();
  const label = String(formData.get("label") ?? "").trim();

  if (!connectionId) {
    return {
      status: "failed",
      kind: "invalid_credentials",
      message: t("DashboardCustody.byokMissingFields"),
    };
  }

  try {
    const client = await createSdpApiClient();
    await client.fetch("/v1/wallets", {
      method: "POST",
      body: JSON.stringify({ connectionId, ...(label ? { label } : {}) }),
      headers: actionIdempotencyHeaders(formData.get("idempotencyKey")),
    });
  } catch (error) {
    return classifyThrown(error, t, t("DashboardCustody.addWalletFailed"));
  }
  await revalidateCustody(custodyProvider, connectionId);
  return { status: "success" };
}
