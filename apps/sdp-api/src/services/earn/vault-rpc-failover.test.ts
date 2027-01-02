import { toOwnerPositionsRead } from "@sdp/earn/owner-batch-read";
import type { EarnVaultOwnerHolding, EarnVaultPositionSnapshot } from "@sdp/earn/types";
import { withMinimumRpcSlot, withRpcReadContextFetch } from "@sdp/rpc/read-context";
import { runInClusterScope } from "@sdp/rpc/scope";
import { type RpcTelemetryEvent, setRpcTelemetrySink } from "@sdp/rpc/telemetry";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { GENESIS_HASH_BY_CLUSTER, SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseJsonRpcRequest } from "@/test/helpers/cluster-rpc";
import { fetchFailedError, rpcHttpError } from "@/test/helpers/rpc-errors";
import { assertClusterEndpoint } from "./cluster-rpc";
import { createVaultDeadline } from "./vault-deadline";
import { createVaultRpcFailover, readOwnerPositionsWithFailover } from "./vault-rpc-failover";

const runtime = { env: {}, environment: "sandbox" } as const;

/** The runner a request or cron for `environment` uses: every operation runs in its scope. */
function failoverIn(environment: SdpEnvironment): ReturnType<typeof createVaultRpcFailover> {
  const rpc = createVaultRpcFailover(createVaultDeadline(), assertClusterEndpoint);
  return {
    resolve: rpc.resolve,
    run: (label, operation) =>
      runInClusterScope({ projectId: null, environment }, () => rpc.run(label, operation)),
  };
}

let poolSequence = 0;
let primary = "";
let fallback = "";
/** Every genesis probe of the current test, by endpoint, in arrival order. */
const probedUrls: string[] = [];
const genesisFor = vi.fn<(url: string) => string>();

/**
 * Point the devnet managed pool at two endpoints no earlier test proved (the
 * pool's genesis proofs outlive a test) and answer each probe with
 * `genesisFor(url)`.
 */
beforeEach(() => {
  poolSequence += 1;
  primary = `https://primary-${poolSequence}.failover.test`;
  fallback = `https://fallback-${poolSequence}.failover.test`;
  vi.stubEnv("SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL", primary);
  vi.stubEnv("SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL", fallback);
  probedUrls.length = 0;
  genesisFor.mockReset().mockReturnValue(GENESIS_HASH_BY_CLUSTER.devnet);
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { id, method } = parseJsonRpcRequest(init);
    if (method !== "getGenesisHash") throw new Error(`Unexpected ${method}`);
    const url = String(input);
    probedUrls.push(url);
    return Response.json({ jsonrpc: "2.0", id, result: genesisFor(url) });
  });
});

afterEach(() => {
  setRpcTelemetrySink(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The shape Veda and Kamino position reads throw: failures sit in `.errors`. */
function fanOutFailure(...causes: Error[]): Error {
  return new Error(`Could not read ${causes.length} vault positions`, {
    cause: new AggregateError(
      causes.map((cause, index) => new Error(`Vault ${index} read failed`, { cause })),
      "Vault position reads failed"
    ),
  });
}

describe("Earn RPC fallback", () => {
  it("retries a nested provider transport failure on a separately proven endpoint", async () => {
    const events: RpcTelemetryEvent[] = [];
    setRpcTelemetrySink((event) => events.push(event));
    const rpc = failoverIn("sandbox");
    const visited: string[] = [];
    const result = await rpc.run("Read vault", async () => {
      const url = await rpc.resolve(runtime, "devnet");
      visited.push(url);
      if (url === primary) throw new Error("Vault unreadable", { cause: fetchFailedError() });
      return "verified vault state";
    });
    expect(result).toBe("verified vault state");
    expect(visited).toEqual([primary, fallback]);
    expect(probedUrls).toEqual([primary, fallback]);
    expect(events.filter((event) => event.event === "sdp_rpc_failover")).toEqual([
      {
        event: "sdp_rpc_failover",
        surface: "earn_pinned",
        provider: "helius",
        cluster: "devnet",
        method: "provider_operation",
      },
    ]);
  });

  it("satisfies a minimum slot from the endpoint that answered after another failed", async () => {
    const rpc = failoverIn("sandbox");
    const send = withRpcReadContextFetch(async (input) => {
      if (String(input) === primary) throw fetchFailedError();
      return Response.json({ result: { context: { slot: 101 }, value: [] } });
    });
    const body = JSON.stringify({ method: "getMultipleAccounts", params: [[], {}] });

    const answeredBy = await withMinimumRpcSlot(101, () =>
      rpc.run("Read vault", async () => {
        const url = await rpc.resolve(runtime, "devnet");
        await send(url, { body });
        return url;
      })
    );

    expect(answeredBy).toBe(fallback);
  });

  it("fails over past a primary whose genesis probe answers node-unhealthy", async () => {
    // A code-classified failure: its message matches no transient text, so only the probe
    // error kept as the cause tells the failover that the next endpoint could succeed.
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { id, method } = parseJsonRpcRequest(init);
      if (method !== "getGenesisHash") throw new Error(`Unexpected ${method}`);
      const url = String(input);
      probedUrls.push(url);
      if (url === primary) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32005, message: "Node is unhealthy", data: { numSlotsBehind: 900 } },
        });
      }
      return Response.json({ jsonrpc: "2.0", id, result: genesisFor(url) });
    });
    const rpc = failoverIn("sandbox");
    const visited: string[] = [];

    const result = await rpc.run("Read vault", async () => {
      const url = await rpc.resolve(runtime, "devnet");
      visited.push(url);
      return "verified vault state";
    });

    expect(result).toBe("verified vault state");
    expect(visited).toEqual([fallback]);
    expect(probedUrls).toEqual([primary, fallback]);
  });

  it("refuses a cluster with no pool without probing anything", async () => {
    const rpc = failoverIn("production");

    await expect(
      rpc.run("Read vault", () =>
        rpc.resolve({ ...runtime, environment: "production" }, "mainnet-beta")
      )
    ).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: expect.stringContaining("SOLANA_RPC_<PROVIDER>_MAINNET_API_KEY_URL"),
    });
    expect(probedUrls).toEqual([]);
  });

  it("retries a per-vault fan-out whose every failure is transient", async () => {
    const rpc = failoverIn("sandbox");
    const visited: string[] = [];
    const result = await rpc.run("Read vault positions", async () => {
      const url = await rpc.resolve(runtime, "devnet");
      visited.push(url);
      if (url === primary)
        throw fanOutFailure(fetchFailedError("UND_ERR_SOCKET"), rpcHttpError(429));
      return "verified vault state";
    });
    expect(result).toBe("verified vault state");
    expect(visited).toEqual([primary, fallback]);
  });

  const cyclic = new Error("Vault unreadable");
  cyclic.cause = cyclic;
  it.each([
    [
      "a fan-out with one deterministic failure",
      fanOutFailure(fetchFailedError(), new Error("Vault account does not exist")),
    ],
    [
      "an empty fan-out",
      new Error("Vault unreadable", { cause: new AggregateError([], "No reads ran") }),
    ],
    ["a cyclic cause chain", cyclic],
  ])("does not retry %s", async (_label, failure) => {
    const rpc = failoverIn("sandbox");
    const read = vi.fn(async () => {
      await rpc.resolve(runtime, "devnet");
      throw failure;
    });
    await expect(rpc.run("Read vault positions", read)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("never reads/builds on a fallback that reports the wrong cluster", async () => {
    genesisFor.mockImplementation(
      (url) => GENESIS_HASH_BY_CLUSTER[url === primary ? "devnet" : "mainnet-beta"]
    );
    const rpc = failoverIn("sandbox");
    const read = vi.fn(async () => {
      await rpc.resolve(runtime, "devnet");
      throw rpcHttpError(503);
    });
    await expect(rpc.run("Read vault", read)).rejects.toThrow(/reports genesis/);
    expect(read).toHaveBeenCalledTimes(2);
    expect(probedUrls).toEqual([primary, fallback]);
  });

  it("does not retain the fallback for later historical reads or reinterpret absent evidence", async () => {
    const rpc = failoverIn("sandbox");
    await rpc.run("Build", async () => {
      if ((await rpc.resolve(runtime, "devnet")) === primary) throw fetchFailedError();
    });
    const visited: string[] = [];
    const evidence = await rpc.run("Read receipt", async () => {
      visited.push(await rpc.resolve(runtime, "devnet"));
      return null;
    });
    expect(evidence).toBeNull();
    expect(visited).toEqual([primary]);
  });

  it("does not retry a deterministic refusal or past a one-endpoint pool", async () => {
    vi.stubEnv("SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL", "");
    const single = failoverIn("sandbox");
    const read = vi.fn(async () => {
      await single.resolve(runtime, "devnet");
      throw fetchFailedError();
    });
    await expect(single.run("Read vault", read)).rejects.toThrow("fetch failed");
    expect(read).toHaveBeenCalledTimes(1);

    vi.stubEnv("SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL", fallback);
    const pooled = failoverIn("sandbox");
    const refused = vi.fn(async () => {
      await pooled.resolve(runtime, "devnet");
      throw new Error("Insufficient funds");
    });
    await expect(pooled.run("Build", refused)).rejects.toThrow("Insufficient funds");
    expect(refused).toHaveBeenCalledTimes(1);
  });
});

describe("multi-owner reads across endpoints", () => {
  const holdings = ["first", "second", "third"].map((owner) => ({
    owner,
    providerReference: "vault",
  }));
  const [first, second, third] = holdings;
  const snapshot = (holding: EarnVaultOwnerHolding, url: string): EarnVaultPositionSnapshot => ({
    ...holding,
    cluster: "devnet",
    tokenMint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
    shareMint: SOL_MINT,
    shares: url === primary ? "1" : "2",
    withdrawableShares: "0",
  });

  async function readAcross(failure: (url: string, owner: string) => Error | undefined) {
    const rpc = failoverIn("sandbox");
    const requests: Array<readonly EarnVaultOwnerHolding[]> = [];
    const urls: string[] = [];
    const read = await readOwnerPositionsWithFailover(holdings, (requested) => {
      requests.push(requested);
      return rpc.run("Read vault positions", async () => {
        const url = await rpc.resolve(runtime, "devnet");
        urls.push(url);
        const results = await Promise.allSettled(
          requested.map(async (holding) => {
            const cause = failure(url, holding.owner);
            if (cause) throw cause;
            return snapshot(holding, url);
          })
        );
        return toOwnerPositionsRead(
          requested,
          results,
          (position) => position,
          (cause) => new Error("Vaults unreadable", { cause })
        );
      });
    });
    return { requests, urls, read };
  }

  it("reads only a transiently unread holding again and keeps everything already read", async () => {
    const permanent = new Error("Vault account does not exist");

    const { requests, urls, read } = await readAcross((url, owner) => {
      if (url !== primary || owner === "first") return undefined;
      return owner === "second" ? rpcHttpError(429) : permanent;
    });

    expect(requests).toEqual([holdings, [second]]);
    expect(urls).toEqual([primary, fallback]);
    expect(read).toEqual({
      snapshots: [snapshot(first, primary), snapshot(second, fallback)],
      failures: [{ ...third, cause: permanent }],
    });
  });

  it.each([
    { pool: "has no other endpoint", fallbackUrl: () => "", requestCount: 1 },
    { pool: "fails again on the next endpoint", fallbackUrl: () => fallback, requestCount: 2 },
  ])("keeps the first answer when the pool $pool", async ({ fallbackUrl, requestCount }) => {
    vi.stubEnv("SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL", fallbackUrl());
    const unread = rpcHttpError(429);

    const { requests, read } = await readAcross((url, owner) => {
      if (url !== primary) return rpcHttpError(503);
      return owner === "second" ? unread : undefined;
    });

    expect(requests).toHaveLength(requestCount);
    expect(read).toEqual({
      snapshots: [snapshot(first, primary), snapshot(third, primary)],
      failures: [{ ...second, cause: unread }],
    });
  });

  it("starts the second read after the endpoint the first one failed over to", async () => {
    const last = `https://last-${poolSequence}.failover.test`;
    vi.stubEnv("SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL", last);

    const { requests, urls, read } = await readAcross((url, owner) =>
      url === primary || (url === fallback && owner === "second") ? rpcHttpError(429) : undefined
    );

    expect(requests).toEqual([holdings, [second]]);
    expect(urls).toEqual([primary, fallback, last]);
    expect(read.failures).toEqual([]);
  });
});
