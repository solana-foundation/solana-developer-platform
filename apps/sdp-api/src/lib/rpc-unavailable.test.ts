import { RpcUnavailableError, SdpRpcError } from "@sdp/rpc/errors";
import { runInClusterScope } from "@sdp/rpc/scope";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "@/runtime/logger";
import { fetchFailedError, rpcHttpError } from "@/test/helpers/rpc-errors";
import { rethrowRpcReadFailure, rethrowRpcUnavailable } from "./rpc-unavailable";

const SANDBOX = { projectId: "proj_rpc_unavailable", environment: "sandbox" } as const;

describe("rethrowRpcUnavailable", () => {
  it("rethrows an unavailable RPC as it is", () => {
    const notConfigured = new RpcUnavailableError("not_configured", "No RPC endpoint", {
      cluster: "devnet",
    });
    const overloaded = rpcHttpError(503);

    expect(() => rethrowRpcUnavailable(notConfigured)).toThrow(notConfigured);
    expect(() => rethrowRpcUnavailable(overloaded)).toThrow(overloaded);
  });

  it("turns a bare network error into upstream_unavailable for the scope's cluster", () => {
    const unreachable = fetchFailedError();

    let thrown: unknown;
    try {
      runInClusterScope(SANDBOX, () => rethrowRpcUnavailable(unreachable));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(RpcUnavailableError);
    expect(thrown).toMatchObject({
      reason: "upstream_unavailable",
      cluster: "devnet",
      cause: unreachable,
    });
  });

  it("leaves a persistent RPC failure to the route", () => {
    expect(() => rethrowRpcUnavailable(rpcHttpError(401))).not.toThrow();
    expect(() => rethrowRpcUnavailable(new Error("invalid mint data"))).not.toThrow();
    expect(() =>
      rethrowRpcUnavailable(new SdpRpcError("BAD_REQUEST", "bad address"))
    ).not.toThrow();
  });
});

describe("rethrowRpcReadFailure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const read = (cause: unknown) =>
    runInClusterScope(SANDBOX, () => Promise.reject(cause).catch(rethrowRpcReadFailure));

  it("keeps unavailable RPC a 503", async () => {
    const overloaded = rpcHttpError(503);
    const unreachable = fetchFailedError();

    await expect(read(overloaded)).rejects.toBe(overloaded);
    await expect(read(unreachable)).rejects.toMatchObject({
      statusCode: 503,
      reason: "upstream_unavailable",
      cause: unreachable,
    });
  });

  it.each([
    ["a page that isn't JSON", new SyntaxError("Unexpected token '<'")],
    ["a refused key", rpcHttpError(401)],
    ["a gateway's HTTP 522", rpcHttpError(522)],
    ["a host that doesn't resolve", fetchFailedError("ENOTFOUND")],
  ])("answers %s with a 502, never a 500, and logs it", async (_failure, cause) => {
    const logged = vi.spyOn(getLogger(), "error");
    await expect(read(cause)).rejects.toMatchObject({
      code: "SOLANA_RPC_ERROR",
      statusCode: 502,
      message: "Could not read from Solana. Try again.",
      cause,
    });
    expect(logged).toHaveBeenCalledWith({ error: cause }, expect.any(String));
  });

  it("keeps an RPC error that already names its outcome", async () => {
    const incomplete = new SdpRpcError("SOLANA_RPC_ERROR", "RPC omitted signature statuses");
    await expect(read(incomplete)).rejects.toBe(incomplete);
  });
});
