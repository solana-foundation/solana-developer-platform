import { type VaultDepositShortfall, vaultDepositShortfall } from "@sdp/earn/errors";
import type { VaultProviderErrorCode } from "@sdp/earn/types";
import { RpcUnavailableError } from "@sdp/rpc/errors";
import { isTransientRpcError } from "@sdp/rpc/transient";
import { EARN_PREPARATION_REFUSAL } from "@sdp/types/earn";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { type AppError, badRequest, conflict, providerUnavailable } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { VaultDeadlineExceededError } from "./vault-deadline";
import type { VaultSimulationVerdict } from "./vault-simulation-error";
import type { VaultFeeMode } from "./vault-sponsorship";

/**
 * How the API answers each shared vault provider code. Exhaustive, so a code
 * added to `VaultProviderErrorCode` does not compile until it is classified.
 *
 * - `refused`: a caller-fixable 400 carrying the provider's own sentence. Each
 *   names something the request or the vault's current state makes impossible:
 *   an amount unusable at the mint's scale, a paused or capped vault, shares
 *   still inside the post-deposit lock, a compliance approval SDP does not
 *   implement, queue terms the contract rejects, or a swap Jupiter won't route.
 * - `stale`: a 409. A queue request PDA present when the caller selected it may
 *   close before the cancellation build; the caller should refresh history.
 * - `unavailable`: state SDP could not read, or a swap answer it could not use:
 *   an outage rather than a refusal, answered with a sanitized retryable 503.
 * - `bubbles`: rethrown unchanged for the global error boundary. An unexplained
 *   build failure is SDP's problem to look at, and telling a customer their
 *   request was wrong would be a guess. `DEPLOYMENT_NOT_CONFIGURED`,
 *   `CLUSTER_UNSUPPORTED` and `UNSUPPORTED_VAULT` stay here on purpose: they
 *   fire only when SDP's catalogue and a provider package disagree, some carry
 *   developer-facing sentences a 400 would echo, and a retry cannot fix them.
 *
 * Matched on the shared `code` shape rather than provider classes, so a new
 * vault-direct provider inherits the mapping by using the same vocabulary.
 * Shared by the vault BUILDS and the deposit QUOTE on purpose: the quote runs
 * the same provider arithmetic, so the two paths refuse in the same words or
 * they drift.
 */
const VAULT_PROVIDER_ERROR_ANSWERS = {
  INVALID_AMOUNT: "refused",
  DEPOSIT_LIMIT_EXCEEDED: "refused",
  WITHDRAWAL_LIMIT_EXCEEDED: "refused",
  DEPOSIT_REFUSED: "refused",
  WITHDRAW_REFUSED: "refused",
  REDEMPTION_REFUSED: "refused",
  COMPLIANCE_APPROVAL_REQUIRED: "refused",
  INVALID_QUEUE_PARAMETERS: "refused",
  SWAP_REFUSED: "refused",
  WITHDRAWAL_REQUEST_NOT_FOUND: "stale",
  VAULT_UNREADABLE: "unavailable",
  REQUEST_UNREADABLE: "unavailable",
  POSITION_UNREADABLE: "unavailable",
  SWAP_UNAVAILABLE: "unavailable",
  DEPLOYMENT_NOT_CONFIGURED: "bubbles",
  CLUSTER_UNSUPPORTED: "bubbles",
  UNSUPPORTED_VAULT: "bubbles",
  INCOMPATIBLE_DEPLOYMENT: "bubbles",
  PROGRAM_MISMATCH: "bubbles",
  MINT_MISMATCH: "bubbles",
} as const satisfies Record<
  VaultProviderErrorCode,
  "refused" | "stale" | "unavailable" | "bubbles"
>;

function hasStringCode(error: unknown): error is Error & { code: string } {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}

/** The shared vault provider failure an error carries, or `null` for any other error. */
function vaultProviderFailure(error: unknown) {
  if (!hasStringCode(error) || !Object.hasOwn(VAULT_PROVIDER_ERROR_ANSWERS, error.code)) {
    return null;
  }
  // SAFETY: `Object.hasOwn` just proved the code is a key of the exhaustive answer map.
  const code = error.code as VaultProviderErrorCode;
  return { code, message: error.message, answer: VAULT_PROVIDER_ERROR_ANSWERS[code] };
}

/** The shared vault provider code an error carries, or `null` for any other error. */
export function vaultProviderErrorCode(error: unknown): VaultProviderErrorCode | null {
  return vaultProviderFailure(error)?.code ?? null;
}

/**
 * Preserve the provider refusal through route selection. An unreadable
 * exit has no refusal and stays on the retryable infrastructure path.
 */
export function vaultProviderRefusal(cause: unknown) {
  const failure = vaultProviderFailure(cause);
  if (failure?.answer !== "refused") return null;
  return { message: failure.message, reason: providerRefusalReason(failure.code) };
}

/**
 * Whether the provider or its RPC could not be read, or its swap answer could
 * not be used, which `rethrowVaultProviderFailure` answers with a retryable 503.
 */
function isVaultProviderUnavailable(error: unknown): boolean {
  return (
    vaultProviderFailure(error)?.answer === "unavailable" ||
    // SDP's own workflow budget, not a provider's failure — but a boundary
    // that did not answer in time is the same retryable outage to the caller.
    error instanceof VaultDeadlineExceededError ||
    error instanceof RpcUnavailableError ||
    // Everything a mapped call fetches is a provider or RPC read, so a bare network error is one too.
    isTransientRpcError(error)
  );
}

/** Normalize only errors the provider has already identified as business refusals. */
function providerRefusalReason(code: VaultProviderErrorCode) {
  switch (code) {
    case "DEPOSIT_LIMIT_EXCEEDED":
      return EARN_PREPARATION_REFUSAL.depositLimit;
    case "WITHDRAWAL_LIMIT_EXCEEDED":
      return EARN_PREPARATION_REFUSAL.withdrawalLimit;
    default:
      return EARN_PREPARATION_REFUSAL.provider;
  }
}

const depositEvidence = z.object({ depositShortfall: vaultDepositShortfall });

/** Provider preflight and simulation give the same remedy for the same funding account. */
export function fundingRefusal(
  mint: string,
  symbol: string,
  kind: VaultDepositShortfall["kind"]
): Required<Pick<VaultSimulationVerdict, "refusal" | "message" | "standalone">> {
  const reason = EARN_PREPARATION_REFUSAL.tokens;
  if (kind === "missing_token_account") {
    return {
      refusal: { reason, mint, cause: kind },
      message: `This wallet has no ${symbol} token account. Send ${symbol} to the wallet and try again.`,
      standalone: true,
    };
  }
  return {
    refusal: { reason, mint },
    message: `This wallet doesn't have enough ${symbol}. Deposit a smaller amount or add more ${symbol}.`,
    standalone: true,
  };
}

/** Swap outputs aren't accounts the owner must fund. Require the direct input mint. */
function confirmedShortfall(error: unknown, mint: string) {
  const result = depositEvidence.safeParse(error);
  if (!result.success || result.data.depositShortfall.mint !== mint) return;
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(mint);
  if (token) return fundingRefusal(mint, token.symbol, result.data.depositShortfall.kind);
}

/**
 * The one answer when a withdrawal can't be taken back right now: it was paid or closed, its
 * window hasn't passed, another cancellation has it, or its provider refused (in `message`).
 */
export function withdrawalNotCancellable(
  message = "This withdrawal can't be cancelled now. SDP keeps tracking its outcome."
): AppError {
  return conflict(message, { reason: "operation_not_cancellable" });
}

/**
 * Convert the provider-neutral vault error vocabulary into the public API
 * contract. Provider refusals are caller-fixable 400s. An unreadable vault
 * (RPC outages and rate limits included) or an unusable swap answer is an
 * infrastructure failure, so it is a retryable 503 with no provider, RPC or
 * swap internals exposed to the caller.
 */
export function rethrowVaultProviderFailure(error: unknown, directDepositMint?: string): never {
  const failure = vaultProviderFailure(error);
  if (failure?.answer === "refused") {
    if (failure.code === "DEPOSIT_REFUSED" && directDepositMint) {
      const shortfall = confirmedShortfall(error, directDepositMint);
      if (shortfall) throw badRequest(shortfall.message, shortfall.refusal);
    }
    throw badRequest(failure.message, { reason: providerRefusalReason(failure.code) });
  }
  if (failure?.answer === "stale") {
    // The provider paid or closed the request before SDP recorded it, so the
    // outcome is on its way: neither an outage nor the caller's mistake.
    throw withdrawalNotCancellable();
  }
  if (isVaultProviderUnavailable(error)) {
    const causes = new Set<Error>();
    let cause = error;
    let transient = false;
    while (cause instanceof Error && !causes.has(cause)) {
      causes.add(cause);
      transient ||= isTransientRpcError(cause);
      cause = cause.cause;
    }
    const root = [...causes].at(-1);
    // Log diagnostic categories without raw upstream text, URLs, or credentials.
    getLogger().warn(
      {
        event: "earn_provider_state_unavailable",
        providerCode: hasStringCode(error) ? error.code : null,
        transient,
        causeCode: root && "code" in root && typeof root.code === "number" ? root.code : null,
      },
      "Earn provider state or swap was unavailable"
    );
    throw providerUnavailable("Earn provider is temporarily unavailable. Try again.");
  }
  throw error;
}

/**
 * The answer for an exit that cannot fit in one Solana transaction even with
 * the compact request binding: a 400 before anything is signed, because SDP
 * never splits an exit across transactions. The instant exit and every queued
 * action share it, so they refuse in the same words and `details.reason`.
 */
export function withdrawalTooLargeRefusal(fee: VaultFeeMode): AppError {
  return badRequest(
    fee.kind === "caller-provided"
      ? "This vault withdrawal cannot fit in one Solana transaction with a separate fee payer. Retry without feePayer so the owner can always exit."
      : "This vault withdrawal cannot fit in one Solana transaction, even with a compact request binding.",
    { reason: "transaction_too_large" }
  );
}
