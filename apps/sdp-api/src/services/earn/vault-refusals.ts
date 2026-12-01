import { SdpEarnError } from "@sdp/earn/errors";
import type { VaultProviderErrorCode } from "@sdp/earn/types";
import { RpcUnavailableError } from "@sdp/rpc/errors";
import { isRpcUpstreamUnavailable, isTransientRpcError } from "@sdp/rpc/transient";
import { AppError, badRequest, conflict, providerUnavailable } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { VaultDeadlineTimeoutError } from "./vault-deadline";

/**
 * How the API answers each shared vault provider code. Exhaustive, so a code
 * added to `VaultProviderErrorCode` does not compile until it is classified.
 *
 * - `refused`: the provider refuses this route right now, a 400 carrying its
 *   own sentence: a paused or capped vault, shares still inside the
 *   post-deposit lock, a compliance approval SDP does not implement, or queue
 *   terms the contract rejects. It is a `VaultRouteRefusedError`, the one 400 a
 *   withdrawal hands to its next exit route.
 * - `invalid`: the caller's amount is unusable at the mint's scale, a 400 no
 *   other route would accept either.
 * - `slippage`: the market would pay less than the caller's floor, a 400 with
 *   `details.reason` `slippage_exceeded`. The price moved, so a retry may pass.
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
  INVALID_AMOUNT: "invalid",
  DEPOSIT_REFUSED: "refused",
  WITHDRAW_REFUSED: "refused",
  SLIPPAGE_EXCEEDED: "slippage",
  REDEMPTION_REFUSED: "refused",
  COMPLIANCE_APPROVAL_REQUIRED: "refused",
  INVALID_QUEUE_PARAMETERS: "refused",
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
  "refused" | "invalid" | "slippage" | "stale" | "unavailable" | "bubbles"
>;

/**
 * A provider or the chain refused this route for this request: the vault said no, or a
 * program rejected the route's transaction in simulation. Withdrawal preparation hands
 * it to the next exit route; every other 400 is the caller's to fix and stops there.
 */
export class VaultRouteRefusedError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("BAD_REQUEST", message, details);
    this.name = "VaultRouteRefusedError";
  }
}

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

/** An error and the causes it wraps, outermost first, each visited once. */
function causeChain(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let cause = error; cause instanceof Error && !chain.includes(cause); cause = cause.cause)
    chain.push(cause);
  return chain;
}

/**
 * Whether the provider or its RPC could not be read in time, or its swap answer
 * could not be used, which `rethrowVaultProviderFailure` answers with a
 * retryable 503. A swap port reporting its own outage (`PROVIDER_UNAVAILABLE`),
 * a read that ran out of its vault deadline, an already-answered 503, and any
 * error wrapping a transient RPC failure count too: none proves the route is
 * closed.
 */
export function isVaultProviderUnavailable(error: unknown): boolean {
  return (
    vaultProviderFailure(error)?.answer === "unavailable" ||
    error instanceof RpcUnavailableError ||
    isRpcUpstreamUnavailable(error) ||
    ((error instanceof SdpEarnError || error instanceof AppError) &&
      error.code === "PROVIDER_UNAVAILABLE") ||
    error instanceof VaultDeadlineTimeoutError ||
    causeChain(error).some(isTransientRpcError)
  );
}

/** What a failed withdrawal route means for the routes after it. */
export type WithdrawalRouteFailure =
  | { outcome: "next"; refusal: VaultRouteRefusedError }
  | { outcome: "retry" }
  | { outcome: "stop" };

/**
 * Sort a failed withdrawal route into what SDP does next. The planner's quotes and the
 * build step read only this, so every provider steers the one withdrawal flow the same
 * way, through the shared code vocabulary:
 *
 * - `next`: the route can't serve this withdrawal now: a provider refusal code, a
 *   program's rejection in simulation, a swap with no route, or a transaction too big to
 *   send. SDP tries the next exit.
 * - `retry`: SDP got no usable answer, so the route may still be open. The withdrawal
 *   answers a retryable 503 instead of taking a slower or discounted exit.
 * - `stop`: the request itself can't proceed (a caller fault, a slippage miss, a stale
 *   reference) or the failure is unexplained. It answers as it is.
 *
 * Answer `retry` and `stop` with `rethrowVaultProviderFailure`.
 *
 * @param cause - What a route quote, read or build threw.
 * @return The outcome, with the refusal to report when every route refuses.
 */
export function classifyWithdrawalRouteFailure(cause: unknown): WithdrawalRouteFailure {
  if (cause instanceof VaultRouteRefusedError) return { outcome: "next", refusal: cause };
  const failure = vaultProviderFailure(cause);
  if (failure?.answer === "refused")
    return { outcome: "next", refusal: new VaultRouteRefusedError(failure.message) };
  if (isVaultProviderUnavailable(cause)) return { outcome: "retry" };
  return { outcome: "stop" };
}

/**
 * Convert the provider-neutral vault error vocabulary into the public API
 * contract. Provider refusals are caller-fixable 400s. An unreadable vault
 * (RPC outages and rate limits included) or an unusable swap answer is an
 * infrastructure failure, so it is a retryable 503 with no provider, RPC or
 * swap internals exposed to the caller.
 */
export function rethrowVaultProviderFailure(error: unknown): never {
  const failure = vaultProviderFailure(error);
  if (failure?.answer === "refused") throw new VaultRouteRefusedError(failure.message);
  if (failure?.answer === "invalid") throw badRequest(failure.message);
  if (failure?.answer === "slippage")
    throw badRequest(failure.message, { reason: "slippage_exceeded" });
  if (failure?.answer === "stale") {
    // The PDA was present when the caller selected it but may close before the
    // cancellation build. Treat that race as stale state, not an API outage or
    // an internal failure; the caller should refresh request history.
    throw conflict(failure.message);
  }
  if (isVaultProviderUnavailable(error)) {
    const causes = causeChain(error);
    const transient = causes.some(isTransientRpcError);
    const root = causes.at(-1);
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
