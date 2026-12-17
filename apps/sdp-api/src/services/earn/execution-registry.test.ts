import { runInClusterScope } from "@sdp/rpc/scope";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import {
  EARN_PROVIDER_DESCRIPTORS,
  EARN_PROVIDERS,
  type EarnProviderDescriptor,
} from "@sdp/types/provider-access";
import { GENESIS_HASH_BY_CLUSTER } from "@sdp/types/well-known-tokens";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  offersInstantDirectWithdrawal,
  resolveRecordedVaultWithdrawClient,
  resolveVaultDirectClient,
  resolveVaultParRedemptionClient,
  resolveVaultWithdrawClient,
} from "@/services/earn/execution-registry";
import { parseJsonRpcRequest } from "@/test/helpers/cluster-rpc";
import type { Env } from "@/types/env";
import { createVaultDeadline } from "./vault-deadline";

const executionEnv = {} as Env;
const hastraDexExecutionEnv = {
  ...executionEnv,
  EARN_HASTRA_DEX_EXIT_ENABLED: "true",
  JUPITER_SWAP_API_KEY: "jup_test_key",
} as Env;
const runtime = { env: {}, environment: "sandbox" } as const;
const depositInput = {
  providerReference: "7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx",
  owner: "11111111111111111111111111111112",
  amount: "1",
};

let poolSequence = 0;

/**
 * Point the devnet managed pool at a URL no earlier test proved (the pool's
 * genesis proofs outlive a test) and answer its genesis probe with `genesis`,
 * or never.
 */
function stubDevnetPoolGenesis(genesis: string | "never") {
  poolSequence += 1;
  const endpointUrl = `https://devnet-${poolSequence}.execution-registry.test`;
  vi.stubEnv("SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL", endpointUrl);
  const fetchSpy = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { id, method } = parseJsonRpcRequest(init);
    if (method !== "getGenesisHash") throw new Error(`Unexpected ${method} before the proof`);
    if (genesis === "never") return new Promise<Response>(() => undefined);
    return Response.json({ jsonrpc: "2.0", id, result: genesis });
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

/** Provider work in the cluster scope a Sandbox request opens. */
function inSandbox<T>(work: () => Promise<T>): Promise<T> {
  return runInClusterScope({ projectId: null, environment: "sandbox" }, work);
}

/** Provider work in the cluster scope a Production request opens. */
function inProduction<T>(work: () => Promise<T>): Promise<T> {
  return runInClusterScope({ projectId: null, environment: "production" }, work);
}

/** A fetch spy that fails the test on any request: resolution must stay I/O-free. */
function forbidFetch() {
  const fetchSpy = vi.fn(async () => {
    throw new Error("client resolution must not touch the network");
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveVaultDirectClient", () => {
  it("keeps resolution I/O-free and preserves inherited provider capabilities", () => {
    const fetchSpy = forbidFetch();

    const client = resolveVaultDirectClient(executionEnv, "kamino", createVaultDeadline());

    expect(client).not.toBeNull();
    expect(typeof (client as unknown as Record<string, unknown>).listStrategyMetrics).toBe(
      "function"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resolves an executing client for every provider that can move money", () => {
    const fetchSpy = forbidFetch();
    const catalogueOnly = new Set(["upshift", "perena"]);

    for (const provider of EARN_PROVIDERS) {
      const client = resolveVaultDirectClient(executionEnv, provider, createVaultDeadline());
      if (catalogueOnly.has(provider)) {
        expect(client, provider).toBeNull();
        continue;
      }
      expect(client, provider).not.toBeNull();
      expect(client?.provider, provider).toBe(provider);
      // The superset, not a replacement: the executing client still catalogues.
      expect(typeof client?.listStrategies, provider).toBe("function");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  /**
   * This resolver is the ONE sanctioned provider-id branch in the codebase, and
   * unknown ids must answer null rather than throw: a strategy row written by a
   * newer deploy would otherwise 500 a read that merely touched it. `ground`
   * stays listed as a RETIRED id — stored rows outlive the registry entry that
   * wrote them, so it must keep failing closed exactly like a never-known id.
   */
  it("answers null for anything this deployment cannot execute", () => {
    for (const provider of ["ground", "upshift", "perena", "not-a-provider", "__proto__", ""]) {
      expect(
        resolveVaultDirectClient(executionEnv, provider, createVaultDeadline()),
        provider
      ).toBeNull();
    }
  });

  /**
   * The mainnet Veda deployment is configured (PRO-1777), so production work
   * no longer dies on the deployment table. The first missing fact for this
   * test process is the mainnet managed pool, and that refusal must still
   * precede any RPC: a pool nobody configured is a fact about SDP that should
   * not depend on a node being reachable.
   */
  it("refuses Veda production work on the unconfigured mainnet pool, before any RPC", async () => {
    const fetchSpy = forbidFetch();
    const productionRuntime = { env: {}, environment: "production" } as const;
    const client = resolveVaultDirectClient(executionEnv, "veda", createVaultDeadline());
    if (!client) throw new Error("expected a Veda vault-direct client");

    await expect(
      inProduction(() =>
        client.buildVaultDeposit(productionRuntime, { ...depositInput, minSharesOut: "1" })
      )
    ).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: expect.stringContaining("SOLANA_RPC_<PROVIDER>_MAINNET_API_KEY_URL"),
    });
    await expect(
      inProduction(() =>
        client.readVaultPositions(productionRuntime, {
          owner: depositInput.owner,
          providerReferences: [depositInput.providerReference],
        })
      )
    ).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: expect.stringContaining("SOLANA_RPC_<PROVIDER>_MAINNET_API_KEY_URL"),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses build and position work before the SDK when genesis is wrong", async () => {
    const fetchSpy = stubDevnetPoolGenesis(GENESIS_HASH_BY_CLUSTER["mainnet-beta"]);
    const client = resolveVaultDirectClient(executionEnv, "kamino", createVaultDeadline());
    expect(client).not.toBeNull();
    if (!client) throw new Error("expected Kamino vault-direct client");

    await expect(inSandbox(() => client.buildVaultDeposit(runtime, depositInput))).rejects.toThrow(
      /reports genesis/
    );
    await expect(
      inSandbox(() =>
        client.readVaultPositions(runtime, {
          owner: depositInput.owner,
          providerReferences: [depositInput.providerReference],
        })
      )
    ).rejects.toThrow(/reports genesis/);
    // One genesis probe went out, its mismatch cached for the cooldown: no SDK read reached the
    // mismatched endpoint.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses provider work when the cluster has no managed pool", async () => {
    const fetchSpy = forbidFetch();
    const client = resolveVaultDirectClient(executionEnv, "kamino", createVaultDeadline());
    if (!client) throw new Error("expected Kamino vault-direct client");

    await expect(
      inSandbox(() => client.buildVaultDeposit(runtime, depositInput))
    ).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: expect.stringContaining("SOLANA_RPC_<PROVIDER>_DEVNET_API_KEY_URL"),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resolves WisdomTree as vault-direct with eligibility and withdraw, I/O-free", async () => {
    const fetchSpy = forbidFetch();
    const {
      supportsDepositEligibility,
      supportsVaultDirect,
      supportsVaultProviderOrderWithdraw,
      supportsVaultWithdraw,
    } = await import("@sdp/earn/capabilities");

    const client = resolveVaultDirectClient(executionEnv, "wisdomtree", createVaultDeadline());

    expect(client).not.toBeNull();
    if (!client) throw new Error("expected WisdomTree vault-direct client");
    expect(supportsVaultDirect(client)).toBe(true);
    expect(supportsVaultWithdraw(client)).toBe(true);
    expect(supportsVaultProviderOrderWithdraw(client)).toBe(true);
    expect(supportsDepositEligibility(client)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("defaults Hastra to par-only and admits the DEX capability only when configured", async () => {
    const fetchSpy = forbidFetch();
    const { supportsVaultParRedemption, supportsVaultWithdraw } = await import(
      "@sdp/earn/capabilities"
    );

    const direct = resolveVaultDirectClient(executionEnv, "hastra", createVaultDeadline());
    const par = resolveVaultParRedemptionClient(executionEnv, "hastra", createVaultDeadline());
    const defaultDex = resolveVaultWithdrawClient(executionEnv, "hastra", createVaultDeadline());
    const flagWithoutKey = resolveVaultWithdrawClient(
      { ...executionEnv, EARN_HASTRA_DEX_EXIT_ENABLED: "true" } as Env,
      "hastra",
      createVaultDeadline()
    );
    const enabledDex = resolveVaultWithdrawClient(
      hastraDexExecutionEnv,
      "hastra",
      createVaultDeadline()
    );
    const historicalDex = resolveRecordedVaultWithdrawClient(
      executionEnv,
      "hastra",
      createVaultDeadline()
    );

    expect(direct).not.toBeNull();
    expect(direct?.provider).toBe("hastra");
    expect(direct && supportsVaultWithdraw(direct)).toBe(true);
    expect(direct && supportsVaultParRedemption(direct)).toBe(true);
    expect(par).not.toBeNull();
    expect(par?.provider).toBe("hastra");
    expect(defaultDex).toBeNull();
    expect(flagWithoutKey).toBeNull();
    expect(enabledDex?.provider).toBe("hastra");
    expect(historicalDex?.provider).toBe("hastra");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("offers an instant direct exit only where a withdrawal pays in its own transaction", () => {
    const offers = (provider: string, env: Env = executionEnv) =>
      offersInstantDirectWithdrawal(env, provider, createVaultDeadline());

    expect(offers("kamino")).toBe(true);
    expect(offers("veda")).toBe(true);
    expect(offers("jupiter_lend")).toBe(true);
    // Provider orders settle after the transaction, so nothing can follow the payout in it.
    expect(offers("wisdomtree")).toBe(false);
    expect(offers("plume")).toBe(false);
    // Hastra's instant exit runs only with its DEX rail configured.
    expect(offers("hastra")).toBe(false);
    expect(offers("hastra", hastraDexExecutionEnv)).toBe(true);
    expect(offers("not-a-provider")).toBe(false);
  });

  it("keeps every provider's withdrawal capability and settlement table in agreement", async () => {
    const { supportsVaultProviderOrderWithdraw } = await import("@sdp/earn/capabilities");
    const { EARN_PROVIDERS, EARN_PROVIDER_WITHDRAWAL_SETTLEMENT } = await import(
      "@sdp/types/provider-access"
    );

    for (const provider of EARN_PROVIDERS) {
      const client = resolveVaultDirectClient(executionEnv, provider, createVaultDeadline());
      // The reconciler decides by CLIENT CAPABILITY while ?settled= and the
      // dashboard decide by the SETTLEMENT TABLE. If the two disagree, the API
      // parks rows the list calls settled (or the reverse) — so pin them to
      // each other for the whole registry, null clients included.
      const capability = client !== null && supportsVaultProviderOrderWithdraw(client);
      expect(capability, provider).toBe(
        EARN_PROVIDER_WITHDRAWAL_SETTLEMENT[provider] === "provider_order"
      );
    }
    // The loop is not vacuous: WisdomTree and Plume settle exits as provider orders.
    expect(EARN_PROVIDER_WITHDRAWAL_SETTLEMENT.wisdomtree).toBe("provider_order");
    expect(EARN_PROVIDER_WITHDRAWAL_SETTLEMENT.plume).toBe("provider_order");
  });

  it("requires a settlement observer before a deployed provider-order integration goes on the shelf", async () => {
    const { supportsProviderSettlement } = await import("@sdp/earn/capabilities");
    for (const provider of EARN_PROVIDERS) {
      const descriptor: EarnProviderDescriptor = EARN_PROVIDER_DESCRIPTORS[provider];
      if (!isEarnProviderOnShelf(provider) || descriptor.deployedClusters.length === 0) continue;
      if (
        descriptor.depositSettlement !== "provider_order" &&
        descriptor.withdrawalSettlement !== "provider_order"
      )
        continue;
      const client = resolveVaultDirectClient(executionEnv, provider, createVaultDeadline());
      expect(client, `${provider} needs an execution client before launch`).not.toBeNull();
      expect(
        client !== null && supportsProviderSettlement(client),
        `${provider} needs provider settlement observation before launch`
      ).toBe(true);
    }
  });

  it("does not start provider work after endpoint proof exhausts the shared deadline", async () => {
    vi.useFakeTimers();
    const fetchSpy = stubDevnetPoolGenesis("never");
    const client = resolveVaultDirectClient(executionEnv, "kamino", createVaultDeadline(25));
    expect(client).not.toBeNull();
    if (!client) throw new Error("expected Kamino vault-direct client");

    const result = inSandbox(() => client.buildVaultDeposit(runtime, depositInput));
    const rejection = expect(result).rejects.toThrow(
      "Building the vault deposit timed out after 25ms"
    );
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
    expect(fetchSpy).toHaveBeenCalledOnce();
  });
});
