import type { EarnSwapLeg, EarnVaultDirectProvider } from "@sdp/earn/types";
import { runInClusterScope } from "@sdp/rpc/scope";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterEach, describe, expect, it, vi } from "vitest";
import { badRequest, serviceUnavailable } from "@/lib/errors";
import { custodyExecutionProfile } from "@/services/custody/execution-mode";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { checkDepositSwapRoutes } from "./deposit-swap-routes";
import * as jupiter from "./jupiter-swap.service";
import { createVaultDeadline } from "./vault-deadline";

const usdc = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const usdt = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
const usdg = WELL_KNOWN_TOKENS.USDG.mints["mainnet-beta"].address;
const pyusd = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
const configured = { ...env, JUPITER_SWAP_API_KEY: "test" };
const sponsored = {
  ...configured,
  KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
  EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
  EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: "true",
};
const leg: EarnSwapLeg = {
  instructions: [],
  lookupTableAddresses: [],
  quotedAmount: "99.9097",
  minOutAmount: "99.889719",
  priceImpactPct: "0",
  routeLabels: [],
};

function vault(providerReference: string) {
  const buildVaultDeposit = vi
    .fn<EarnVaultDirectProvider["buildVaultDeposit"]>()
    .mockResolvedValue({
      cluster: "mainnet-beta",
      assetIdentity: { depositTokenMint: usdc, shareMint: "shares" },
      instructions: [],
      lookupTables: [],
    });
  const client: EarnVaultDirectProvider = {
    provider: "kamino",
    declaredSupport: { sourceKinds: ["defi"], depositTokens: ["USDC"] },
    listStrategies: vi.fn(),
    buildVaultDeposit,
    readVaultPositions: vi.fn(),
    sponsoredPrograms: vi.fn(),
  };
  return {
    client,
    execution: custodyExecutionProfile("privy", "earn.deposit"),
    providerReference,
    depositMint: usdc,
    requested: [usdt],
    deadline: createVaultDeadline(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("deposit swap availability", () => {
  const rpc = installClusterRpcStub();

  it("keeps a table-free route available and retries only the route with a missing table", async () => {
    const fetch = vi
      .spyOn(jupiter, "fetchJupiterSwapLeg")
      .mockImplementation(async (_env, _deadline, { inputMint }) => ({
        ...leg,
        lookupTableAddresses: inputMint === usdg ? [usdg] : [],
      }));
    rpc.answer("getMultipleAccounts", { context: { slot: 1 }, value: [null] });
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const check = { ...vault("missing-table"), requested: [usdt, usdg] };
      expect(await checkDepositSwapRoutes(configured, check)).toEqual({
        swapMints: [usdt],
        unavailable: [usdg],
      });
      expect(rpc.calls.filter(({ method }) => method === "getMultipleAccounts")).toHaveLength(1);
      fetch.mockResolvedValue(leg);
      expect(await checkDepositSwapRoutes(configured, check)).toEqual({
        swapMints: [usdg, usdt],
        unavailable: [],
      });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.lastCall?.[2].inputMint).toBe(usdg);
    });
  });

  it("offers a route too large for v0 only to a wallet whose provider signs v1", async () => {
    // 1,300 bytes of swap data: past v0's 1,232, well inside v1's 4,096.
    const oversized: EarnSwapLeg = {
      ...leg,
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [],
          data: Buffer.alloc(1_300).toString("base64"),
        },
      ],
    };
    const fetch = vi.spyOn(jupiter, "fetchJupiterSwapLeg").mockResolvedValue(oversized);
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const check = vault("v1-fallback");
      expect(await checkDepositSwapRoutes(configured, { ...check, allowedVersion: 0 })).toEqual({
        swapMints: [],
        unavailable: [],
      });
      // Each version keeps its own cached answer, so the v1 wallet is sized again.
      expect(await checkDepositSwapRoutes(configured, { ...check, allowedVersion: 1 })).toEqual({
        swapMints: [usdt],
        unavailable: [],
      });
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("leaves a v1 wallet's route unanswered while its lookup table can't be read", async () => {
    // Preparation reads the plan's tables before it can move to v1, so neither version is known.
    vi.spyOn(jupiter, "fetchJupiterSwapLeg").mockResolvedValue({
      ...leg,
      lookupTableAddresses: [usdg],
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [],
          data: Buffer.alloc(1_300).toString("base64"),
        },
      ],
    });
    rpc.answer("getMultipleAccounts", { context: { slot: 1 }, value: [null] });
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const check = { ...vault("v1-unread-table"), allowedVersion: 1 as const };
      expect(await checkDepositSwapRoutes(configured, check)).toEqual({
        swapMints: [],
        unavailable: [usdt],
      });
    });
  });

  it("skips devnet, delayed settlement, unconfigured swaps and unsupported sources", async () => {
    const fetch = vi.spyOn(jupiter, "fetchJupiterSwapLeg").mockResolvedValue(leg);
    const check = vault("ineligible");
    await runInClusterScope({ projectId: null, environment: "sandbox" }, async () => {
      expect((await checkDepositSwapRoutes(configured, check)).swapMints).toEqual([]);
    });
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const delayed = { ...check, client: { ...check.client, provider: "wisdomtree" as const } };
      expect((await checkDepositSwapRoutes(configured, delayed)).swapMints).toEqual([]);
      expect(
        (await checkDepositSwapRoutes({ ...env, JUPITER_SWAP_API_KEY: "" }, check)).swapMints
      ).toEqual([]);
      expect(
        (await checkDepositSwapRoutes(configured, { ...check, requested: [usdc, "unknown"] }))
          .swapMints
      ).toEqual([]);
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(check.client.buildVaultDeposit).not.toHaveBeenCalled();
  });

  it("shares one vault build, caches refusals briefly and retries only unread routes", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .spyOn(jupiter, "fetchJupiterSwapLeg")
      .mockResolvedValue(leg)
      .mockRejectedValueOnce(badRequest("No route", { reason: "swap_route_unavailable" }))
      .mockRejectedValueOnce(serviceUnavailable("Offline"));
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const check = vault("shared");
      const read = () =>
        checkDepositSwapRoutes(configured, {
          ...check,
          requested: [usdt, usdc, usdg, pyusd, usdt],
          deadline: createVaultDeadline(),
        });
      const partial = { swapMints: [usdt], unavailable: [pyusd] };
      expect(await Promise.all([read(), read()])).toEqual([partial, partial]);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(check.client.buildVaultDeposit).toHaveBeenCalledOnce();
      expect((await read()).swapMints).toEqual([pyusd, usdt]);
      expect(fetch).toHaveBeenCalledTimes(4);
      vi.advanceTimersByTime(30_001);
      expect((await read()).swapMints).toEqual([usdg, pyusd, usdt]);
      expect(fetch).toHaveBeenCalledTimes(7);
      expect(check.client.buildVaultDeposit).toHaveBeenCalledTimes(3);
    });
  });

  it("keeps a third account off the compact route and isolates sponsored venues", async () => {
    const fetch = vi
      .spyOn(jupiter, "fetchJupiterSwapLeg")
      .mockResolvedValue(leg)
      .mockRejectedValueOnce(new jupiter.JupiterIntermediateAtaRequiredError());
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const check = vault("sponsored");
      expect(await checkDepositSwapRoutes(sponsored, check)).toEqual({
        swapMints: [],
        unavailable: [],
      });
      expect(check.client.buildVaultDeposit).not.toHaveBeenCalled();
      expect((await checkDepositSwapRoutes(configured, check)).swapMints).toEqual([usdt]);
    });
    const [first, wallet] = fetch.mock.calls.map(([, , request]) => request);
    expect(first).toMatchObject({
      inputMint: usdt,
      outputMint: usdc,
      amount: "100",
      slippageBps: 2,
      sponsored: true,
      payer: expect.any(String),
      ...jupiter.COMPACT_SWAP_ROUTE,
    });
    expect(first?.payer).not.toBe(first?.owner);
    expect(wallet?.sponsored).toBe(false);
    expect(wallet?.payer).toBeUndefined();
  });

  it("reserves provider bytes even when a wallet-paid route is cached and sponsorship is enabled", async () => {
    const fetch = vi.spyOn(jupiter, "fetchJupiterSwapLeg").mockResolvedValue({
      ...leg,
      instructions: [
        { programAddress: usdg, accounts: [], data: Buffer.alloc(850).toString("base64") },
      ],
    });
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const check = vault("custody");
      expect((await checkDepositSwapRoutes(configured, check)).swapMints).toEqual([usdt]);
      const provider = {
        ...check,
        execution: custodyExecutionProfile("fireblocks", "earn.deposit"),
      };
      expect(await checkDepositSwapRoutes(sponsored, provider)).toEqual({
        swapMints: [],
        unavailable: [],
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1]?.[2]).toMatchObject({ sponsored: false, payer: undefined });
    });
  });

  it("hides an oversized route for one vault without hiding the same pair elsewhere", async () => {
    vi.spyOn(jupiter, "fetchJupiterSwapLeg").mockResolvedValue(leg);
    await runInClusterScope({ projectId: null, environment: "production" }, async () => {
      const large = vault("large");
      vi.mocked(large.client.buildVaultDeposit).mockResolvedValue({
        cluster: "mainnet-beta",
        assetIdentity: { depositTokenMint: usdc, shareMint: "shares" },
        instructions: [
          { programAddress: usdg, accounts: [], data: Buffer.alloc(1100).toString("base64") },
        ],
        lookupTables: [],
      });
      expect(await checkDepositSwapRoutes(configured, large)).toEqual({
        swapMints: [],
        unavailable: [],
      });
      const small = vault("small");
      vi.mocked(small.client.buildVaultDeposit).mockRejectedValueOnce(
        serviceUnavailable("Offline")
      );
      expect(await checkDepositSwapRoutes(configured, small)).toEqual({
        swapMints: [],
        unavailable: [usdt],
      });
      expect((await checkDepositSwapRoutes(configured, small)).swapMints).toEqual([usdt]);
    });
  });
});
