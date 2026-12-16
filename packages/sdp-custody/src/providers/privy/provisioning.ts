import { type Address, isAddress } from "@solana/kit";
import type { z } from "zod";
import { parseAnswer, UnattributedCallError } from "#/outcome";
import type { CreatedWallet, CreateWalletRequest, ProviderRequest, Send, Sender } from "#/provider";
import { SigningError, type SigningErrorCode } from "#/signing";
import {
  PRIVY_WALLETS_PATH,
  privyCreateWalletBody,
  privyExternalWalletPath,
  privyWalletPolicyAnswerSchema,
  privyWalletRecordSchema,
} from "./api";

const PRIVY_REQUEST_TIMEOUT_MS = 10_000;

const PRIVY_EXTERNAL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

type PrivyWalletRecord = z.output<typeof privyWalletRecordSchema>;

type PrivyWallet = CreatedWallet & { address: Address };
export type ProvisionPrivyResult = CreatedWallet;

/**
 * Creates a Privy wallet. POST first: Privy dedupes a retry on privy-idempotency-key and
 * external_id, so the wallet is looked up by external ID only when the create does not answer
 * with it (a duplicate external_id, a conflict, or no answer).
 */
export async function createPrivyWallet(
  send: Send,
  { idempotencyKey, externalId, privyOwnerId }: CreateWalletRequest
): Promise<PrivyWallet> {
  validatePrivyCreateRequest(idempotencyKey, externalId);
  const create: ProviderRequest = {
    method: "POST",
    path: PRIVY_WALLETS_PATH,
    body: privyCreateWalletBody(externalId, privyOwnerId),
  };
  if (idempotencyKey !== null) create.idempotencyKey = idempotencyKey;
  try {
    const created = await privyRequest(async () =>
      parseAnswer(privyWalletRecordSchema, await send(create))
    );
    verifyOwner(created, privyOwnerId);
    if (externalId !== null) return validatePrivyExternalWallet(created, externalId);
    return answeredWallet(created);
  } catch (error) {
    if (isTerminalPrivyProvisioningError(error)) {
      throw error;
    }
    if (externalId !== null) {
      try {
        const reconciled = await findPrivyWallet(send, externalId, privyOwnerId);
        if (reconciled) return reconciled;
      } catch (reconciliationError) {
        if (isPrivyProvisioningConflict(reconciliationError)) {
          throw reconciliationError;
        }
      }
    }
    throw error;
  }
}

/** The wallet Privy holds under SDP's external id, or null when it holds none. */
export async function findPrivyWalletByExternalId(
  sender: Sender,
  externalId: string,
  privyOwnerId?: string
): Promise<ProvisionPrivyResult | null> {
  if (!PRIVY_EXTERNAL_ID_PATTERN.test(externalId)) {
    throw new SigningError("Privy external wallet ID is invalid", "INVALID_REQUEST");
  }
  return findPrivyWallet(
    (request) => sender(request, AbortSignal.timeout(PRIVY_REQUEST_TIMEOUT_MS)),
    externalId,
    privyOwnerId
  );
}

function verifyOwner(wallet: PrivyWalletRecord, expected?: string) {
  if (expected && (wallet.ownerId !== expected || wallet.additionalSigners?.length !== 0)) {
    throw new SigningError("Privy wallet reviewer quorum does not match", "CONFLICT");
  }
}

async function findPrivyWallet(
  send: Send,
  externalId: string,
  privyOwnerId?: string
): Promise<PrivyWallet | null> {
  const wallet = await privyRequest(async () => {
    const response = await send({ method: "GET", path: privyExternalWalletPath(externalId) });
    if (response.status === 404) return null;
    return parseAnswer(privyWalletRecordSchema, response);
  });
  if (wallet) verifyOwner(wallet, privyOwnerId);
  return wallet === null ? null : validatePrivyExternalWallet(wallet, externalId);
}

function isPrivyProvisioningConflict(error: unknown): error is SigningError {
  return error instanceof SigningError && error.code === "CONFLICT";
}

/**
 * A create failure the external-ID lookup cannot resolve. A duplicate
 * external_id is not one: Privy answers it 409, which is reported as
 * PROVIDER_NOT_CONFIGURED, and a CONFLICT (the answer's identity does not match)
 * is settled by the lookup, which rethrows a conflict it finds itself.
 */
function isTerminalPrivyProvisioningError(error: unknown): error is SigningError {
  return error instanceof SigningError && error.code === "PROVIDER_CREDENTIAL_INVALID";
}

function validatePrivyCreateRequest(idempotencyKey: string | null, externalId: string | null) {
  if (
    (externalId === null) !== (idempotencyKey === null) ||
    (externalId !== null && !PRIVY_EXTERNAL_ID_PATTERN.test(externalId)) ||
    (idempotencyKey !== null && (idempotencyKey.length === 0 || idempotencyKey.length > 256))
  ) {
    throw new SigningError(
      "Privy wallet creation requires valid externalId and idempotencyKey options",
      "INVALID_REQUEST"
    );
  }
}

/**
 * Sends Privy requests and answers their failure as a {@link SigningError}: a 401 as the
 * credential refused, a 5xx or no answer as an unknown outcome.
 */
async function privyRequest<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    throw privyCallError(error);
  }
}

function privyCallError(cause: unknown): SigningError {
  // Refused before it reached Privy: says nothing about the credential.
  if (cause instanceof UnattributedCallError && cause.kind === "refused_by_proxy") {
    return new SigningError("Privy request was refused before it was sent", "NETWORK_ERROR", cause);
  }
  const status = cause instanceof UnattributedCallError ? cause.httpStatus : null;
  if (status !== null && (status < 200 || status >= 300)) {
    return new SigningError(`Privy API error: ${status}`, privyErrorStatusCode(status));
  }

  // No answer, or a success whose body could not be read: the outcome is unknown.
  return new SigningError(
    `Failed to call Privy API: ${cause instanceof Error ? cause.message : "Unknown error"}`,
    "NETWORK_ERROR",
    cause instanceof Error ? cause : undefined
  );
}

function privyErrorStatusCode(status: number): SigningErrorCode {
  if (status === 401) return "PROVIDER_CREDENTIAL_INVALID";
  if (status >= 500) return "NETWORK_ERROR";
  return "PROVIDER_NOT_CONFIGURED";
}

function answeredWallet(wallet: PrivyWalletRecord): PrivyWallet {
  if (!wallet.walletId || !wallet.address || !isAddress(wallet.address)) {
    throw new SigningError("Privy wallet outcome is unknown", "NETWORK_ERROR");
  }
  const result: PrivyWallet = { walletId: wallet.walletId, address: wallet.address };
  if (wallet.policyIds !== undefined) {
    const ids = privyWalletPolicyAnswerSchema.shape.policy_ids.safeParse(wallet.policyIds);
    const checkedAt = new Date().toISOString();
    if (!ids.success) {
      result.providerPolicy = { status: "unknown", reason: "unsupported_response", checkedAt };
    } else {
      result.providerPolicy =
        ids.data.length > 0
          ? { status: "present", reason: "policy_detected", checkedAt }
          : { status: "missing", reason: "no_policy", checkedAt };
    }
  }
  return result;
}

function validatePrivyExternalWallet(wallet: PrivyWalletRecord, externalId: string): PrivyWallet {
  const answered = answeredWallet(wallet);
  if (wallet.archived) {
    throw new SigningError("Privy external wallet is archived", "CONFLICT");
  }
  if (!wallet.chain || !wallet.externalId) {
    throw new SigningError("Privy wallet identity is unknown", "NETWORK_ERROR");
  }
  if (wallet.chain !== "solana" || wallet.externalId !== externalId) {
    throw new SigningError("Privy external wallet identity does not match", "CONFLICT");
  }
  return answered;
}
