import { ProviderCallError } from "#/outcome";
import type { Send, Sender, WalletRecord } from "#/provider";
import { SigningError } from "#/signing";
import { privyProvider } from "./definition";
import { createPrivySender } from "./sender";

const PRIVY_REQUEST_TIMEOUT_MS = 10_000;

export interface ProvisionPrivyOptions {
  walletId?: string;
  externalId?: string;
  idempotencyKey?: string;
  credentialRequest?: boolean;
}

export interface PrivyProvisioningConfig {
  appId?: string;
  appSecret?: string;
}

export interface ProvisionPrivyResult {
  walletId: string;
  address: string;
}

export async function provisionPrivyWallet(
  config: PrivyProvisioningConfig,
  options: ProvisionPrivyOptions
): Promise<ProvisionPrivyResult> {
  const appId = config.appId;
  const appSecret = config.appSecret;

  if (!appId || !appSecret) {
    throw new SigningError(
      "Privy environment variables not configured: PRIVY_APP_ID, PRIVY_APP_SECRET",
      "PROVIDER_NOT_CONFIGURED"
    );
  }

  const sender = createPrivySender({ appId, appSecret });
  validatePrivyProvisionOptions(options);

  const walletId = options.walletId;
  if (walletId) {
    const existing = await privyCall(sender, false, (send) =>
      privyProvider.wallets.read(send, walletId)
    );

    if (!existing.walletId || !existing.address) {
      throw new SigningError("Privy wallet lookup failed", "PROVIDER_NOT_CONFIGURED");
    }

    return { walletId: existing.walletId, address: existing.address };
  }

  const externalId = options.externalId;
  const credentialRequest = options.credentialRequest === true || externalId !== undefined;

  // POST first: Privy dedupes a retry on privy-idempotency-key and external_id,
  // so the wallet is looked up by external ID only when the create does not
  // answer with it (a duplicate external_id, a conflict, or no answer).
  try {
    const created = await privyCall(sender, credentialRequest, (send) =>
      privyProvider.wallets.create(send, { externalId, idempotencyKey: options.idempotencyKey })
    );

    if (externalId !== undefined) {
      return validatePrivyExternalWallet(created, externalId);
    }

    if (!created.walletId || !created.address) {
      throw new SigningError(
        credentialRequest ? "Privy wallet outcome is unknown" : "Privy wallet creation failed",
        credentialRequest ? "NETWORK_ERROR" : "PROVIDER_NOT_CONFIGURED"
      );
    }
    return { walletId: created.walletId, address: created.address };
  } catch (error) {
    if (isTerminalPrivyProvisioningError(error)) {
      throw error;
    }
    if (externalId !== undefined) {
      try {
        const reconciled = await findPrivyWalletByExternalId(config, externalId);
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

function validatePrivyProvisionOptions(options: ProvisionPrivyOptions): void {
  const hasExternalId = options.externalId !== undefined;
  const hasIdempotencyKey = options.idempotencyKey !== undefined;
  if (
    hasExternalId !== hasIdempotencyKey ||
    (options.walletId !== undefined && hasExternalId) ||
    (options.externalId !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(options.externalId)) ||
    (options.idempotencyKey !== undefined &&
      (options.idempotencyKey.length === 0 || options.idempotencyKey.length > 256))
  ) {
    throw new SigningError(
      "Privy wallet creation requires valid externalId and idempotencyKey options",
      "INVALID_REQUEST"
    );
  }
}

/**
 * Sends one Privy request and answers its failure as a {@link SigningError}. A request made with
 * a stored credential has a deadline and reads a 401 as that credential refused and a 5xx as an
 * unknown outcome; a request made with the platform's own app has no deadline.
 */
async function privyCall<T>(
  sender: Sender,
  storedCredentialRequest: boolean,
  call: (send: Send) => Promise<T>
): Promise<T> {
  const send: Send = (request) =>
    sender(
      request,
      storedCredentialRequest
        ? AbortSignal.timeout(PRIVY_REQUEST_TIMEOUT_MS)
        : new AbortController().signal
    );
  try {
    return await call(send);
  } catch (error) {
    throw privyCallError(error, storedCredentialRequest);
  }
}

function privyCallError(error: unknown, storedCredentialRequest: boolean): SigningError {
  const status = error instanceof ProviderCallError ? error.httpStatus : null;
  if (status !== null && (status < 200 || status >= 300)) {
    const code =
      status === 401 && storedCredentialRequest
        ? "PROVIDER_CREDENTIAL_INVALID"
        : status >= 500 && storedCredentialRequest
          ? "NETWORK_ERROR"
          : "PROVIDER_NOT_CONFIGURED";
    return new SigningError(`Privy API error: ${status}`, code);
  }

  // No answer, or a success whose body could not be read: the outcome is unknown.
  return new SigningError(
    `Failed to call Privy API: ${error instanceof Error ? error.message : "Unknown error"}`,
    "NETWORK_ERROR",
    error instanceof Error ? error : undefined
  );
}

export async function findPrivyWalletByExternalId(
  config: PrivyProvisioningConfig,
  externalId: string
): Promise<ProvisionPrivyResult | undefined> {
  const appId = config.appId;
  const appSecret = config.appSecret;
  if (!appId || !appSecret) {
    throw new SigningError(
      "Privy environment variables not configured: PRIVY_APP_ID, PRIVY_APP_SECRET",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(externalId)) {
    throw new SigningError("Privy external wallet ID is invalid", "INVALID_REQUEST");
  }

  const wallet = await privyCall(createPrivySender({ appId, appSecret }), true, (send) =>
    privyProvider.wallets.find(send, externalId)
  );
  return wallet === null ? undefined : validatePrivyExternalWallet(wallet, externalId);
}

function validatePrivyExternalWallet(
  wallet: WalletRecord,
  externalId: string
): ProvisionPrivyResult {
  if (!wallet.walletId || !wallet.address) {
    throw new SigningError("Privy wallet outcome is unknown", "NETWORK_ERROR");
  }
  if (wallet.archived) {
    throw new SigningError("Privy external wallet is archived", "CONFLICT");
  }
  if (!wallet.chain || !wallet.externalId) {
    throw new SigningError("Privy wallet identity is unknown", "NETWORK_ERROR");
  }
  if (wallet.chain !== "solana" || wallet.externalId !== externalId) {
    throw new SigningError("Privy external wallet identity does not match", "CONFLICT");
  }
  return { walletId: wallet.walletId, address: wallet.address };
}
