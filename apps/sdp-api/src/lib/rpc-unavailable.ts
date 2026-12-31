import { RpcUnavailableError, SdpRpcError } from "@sdp/rpc/errors";
import { currentClusterScope } from "@sdp/rpc/scope";
import { isRpcUpstreamUnavailable, isTransientRpcError } from "@sdp/rpc/transient";
import { getLogger } from "@/runtime/logger";

/**
 * Rethrow a failed Solana RPC read that the API answers `503 RPC_UNAVAILABLE`, from a route's catch
 * around that read, so the route's own error covers only what RPC actually answered. Inside such a
 * catch a bare network error came from RPC, so it is `upstream_unavailable` too; `app.ts` cannot
 * tell it apart from any other `fetch` once it reaches the boundary.
 *
 * Reads only: a send that failed after it left SDP may still land, so its caller decides.
 *
 * @param error - What the RPC read threw.
 * @throws RpcUnavailableError, or the kit or SDP error the API maps to one, when RPC was unavailable.
 */
export function rethrowRpcUnavailable(error: unknown): void {
  if (error instanceof RpcUnavailableError || isRpcUpstreamUnavailable(error)) throw error;
  if (isTransientRpcError(error)) {
    throw new RpcUnavailableError(
      "upstream_unavailable",
      "Solana RPC could not be reached",
      { cluster: currentClusterScope().cluster },
      { cause: error }
    );
  }
}

/**
 * Rethrow any failure of a Solana RPC read whose caller has no error of its own, as that read's
 * `.catch`. A failed read is never SDP's 500: unavailable RPC is {@link rethrowRpcUnavailable}'s
 * 503, and an answer SDP can't use is a 502.
 *
 * @param cause - What the RPC read threw.
 * @throws What {@link rethrowRpcUnavailable} throws, else SdpRpcError `SOLANA_RPC_ERROR`.
 */
export function rethrowRpcReadFailure(cause: unknown): never {
  rethrowRpcUnavailable(cause);
  if (cause instanceof SdpRpcError) throw cause;
  // The error boundary logs an SDP error's name and code only.
  getLogger().error({ error: cause }, "solana rpc: read failed");
  throw new SdpRpcError("SOLANA_RPC_ERROR", "Could not read from Solana. Try again.", undefined, {
    cause,
  });
}
