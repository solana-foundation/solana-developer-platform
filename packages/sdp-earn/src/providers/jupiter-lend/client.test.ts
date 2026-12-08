import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  JUPITER_LEND_USDC,
  JUPITER_LEND_USDT,
  type JupiterLendMarket,
} from "@sdp/types/jupiter-lend-programs";
import { SdpEarnError } from "#/errors";
import type { EarnRuntimeContext } from "#/types";
import { JupiterLendEarnClient, jupiterRateFromBps } from "./client";

const USDT_MINT = JUPITER_LEND_USDT.assetMint;

const ctx: EarnRuntimeContext = { environment: "production", env: {} };
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

class TestJupiterLendEarnClient extends JupiterLendEarnClient {
  readWithdrawableAssets(market: JupiterLendMarket = JUPITER_LEND_USDT): Promise<string> {
    return this.readMarketWithdrawableAssets(market);
  }
}

afterEach(() => mock.restoreAll());

describe("JupiterLendEarnClient", () => {
  it("catalogues the exact mainnet USDT market and ignores unadmitted assets", async () => {
    mock.method(globalThis, "fetch", async () =>
      response([
        {
          address: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
          assetAddress: USDT_MINT,
          decimals: 6,
          totalAssets: "17848613702332",
          totalRate: 418,
        },
        {
          address: "ignored",
          assetAddress: "So11111111111111111111111111111111111111112",
          decimals: 9,
          totalAssets: "1",
          totalRate: 9999,
        },
      ])
    );

    assert.deepEqual(await new JupiterLendEarnClient().listStrategies(ctx), [
      {
        providerReference: USDT_MINT,
        name: "Jupiter Lend USDT",
        sourceKind: "defi",
        underlyingSource: "Jupiter Lend",
        depositMints: [USDT_MINT],
        shareMint: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
        hostCluster: "mainnet-beta",
        apyType: "variable",
        currentApy: "0.0418",
        liquidityTerm: "instant",
        riskMetadata: { curator: "jupiter", tvlUsd: 17_848_613.702332 },
      },
    ]);
  });

  it("indexes both admitted markets with their own metrics and immediate liquidity", async () => {
    const fetch = mock.method(globalThis, "fetch", async () =>
      response([
        {
          address: JUPITER_LEND_USDC.shareMint,
          assetAddress: JUPITER_LEND_USDC.assetMint,
          decimals: 6,
          totalAssets: "5000000",
          totalRate: "345",
          liquiditySupplyData: { withdrawable: "123" },
        },
        {
          address: JUPITER_LEND_USDT.shareMint,
          assetAddress: JUPITER_LEND_USDT.assetMint,
          decimals: 6,
          totalAssets: "2000000",
          totalRate: "7",
          liquiditySupplyData: { withdrawable: "456" },
        },
      ])
    );
    const client = new TestJupiterLendEarnClient();
    const strategies = await client.listStrategies(ctx);
    assert.deepEqual(
      strategies.map((strategy) => [
        strategy.name,
        strategy.depositMints,
        strategy.shareMint,
        strategy.currentApy,
        strategy.riskMetadata,
      ]),
      [
        [
          "Jupiter Lend USDC",
          [JUPITER_LEND_USDC.assetMint],
          JUPITER_LEND_USDC.shareMint,
          "0.0345",
          { curator: "jupiter", tvlUsd: 5 },
        ],
        [
          "Jupiter Lend USDT",
          [JUPITER_LEND_USDT.assetMint],
          JUPITER_LEND_USDT.shareMint,
          "0.0007",
          { curator: "jupiter", tvlUsd: 2 },
        ],
      ]
    );
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await client.listStrategyMetrics(ctx), [
      {
        providerReference: JUPITER_LEND_USDC.assetMint,
        currentApy: "0.0345",
        riskMetadata: { tvlUsd: 5 },
      },
      {
        providerReference: JUPITER_LEND_USDT.assetMint,
        currentApy: "0.0007",
        riskMetadata: { tvlUsd: 2 },
      },
    ]);
    assert.equal(await client.readWithdrawableAssets(JUPITER_LEND_USDC), "123");
    assert.equal(await client.readWithdrawableAssets(JUPITER_LEND_USDT), "456");
  });

  it("rejects cross-wired, duplicate and malformed USDC markets", async () => {
    const valid = {
      address: JUPITER_LEND_USDC.shareMint,
      assetAddress: JUPITER_LEND_USDC.assetMint,
      decimals: 6,
    };
    for (const body of [
      [{ ...valid, address: JUPITER_LEND_USDT.shareMint }],
      [{ ...valid, decimals: 9 }],
      [valid, valid],
      null,
    ]) {
      mock.restoreAll();
      mock.method(globalThis, "fetch", async () => response(body));
      await assert.rejects(
        new JupiterLendEarnClient().listStrategies(ctx),
        (error) => error instanceof SdpEarnError && error.code === "PROVIDER_UNAVAILABLE"
      );
    }
  });

  it("ignores catalogue rows that cannot be found by an asset mint", async () => {
    mock.method(globalThis, "fetch", async () =>
      response([
        "garbage",
        null,
        {},
        { address: JUPITER_LEND_USDC.shareMint, decimals: 6 },
        {
          address: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
          assetAddress: USDT_MINT,
          decimals: 6,
          totalAssets: "2000000",
          totalRate: "7",
        },
      ])
    );

    const [strategy] = await new JupiterLendEarnClient().listStrategies(ctx);
    assert.equal(strategy?.name, "Jupiter Lend USDT");
    assert.equal(strategy?.riskMetadata?.tvlUsd, 2);
  });

  it("reads USDT exit liquidity while another market's row is invalid or duplicated", async () => {
    const usdtRow = {
      address: JUPITER_LEND_USDT.shareMint,
      assetAddress: JUPITER_LEND_USDT.assetMint,
      decimals: 6,
      liquiditySupplyData: { withdrawable: "456" },
    };
    const usdcRow = {
      address: JUPITER_LEND_USDC.shareMint,
      assetAddress: JUPITER_LEND_USDC.assetMint,
      decimals: 6,
    };
    for (const body of [
      [usdtRow, { ...usdcRow, decimals: 9 }],
      [usdtRow, usdcRow, usdcRow],
      [usdtRow, { assetAddress: JUPITER_LEND_USDC.assetMint, address: 6, decimals: "six" }],
      // A row without a readable asset mint cannot be found for any market,
      // so it is ignored instead of blocking the requested one.
      [usdtRow, { address: JUPITER_LEND_USDC.shareMint, decimals: 6 }],
      [usdtRow, { assetAddress: 42 }],
      [usdtRow, "garbage"],
    ]) {
      mock.restoreAll();
      mock.method(globalThis, "fetch", async () => response(body));
      assert.equal(
        await new TestJupiterLendEarnClient().readWithdrawableAssets(JUPITER_LEND_USDT),
        "456"
      );
    }
  });

  it("never calls the mainnet-only API for a sandbox pass", async () => {
    const fetch = mock.method(globalThis, "fetch", async () => response([]));
    assert.deepEqual(
      await new JupiterLendEarnClient().listStrategies({ environment: "sandbox", env: {} }),
      []
    );
    assert.equal(fetch.mock.callCount(), 0);
  });

  it("returns an empty shelf when Jupiter no longer lists USDT", async () => {
    mock.method(globalThis, "fetch", async () => response([]));
    assert.deepEqual(await new JupiterLendEarnClient().listStrategies(ctx), []);
  });

  it("fails closed on a malformed USDT identity", async () => {
    mock.method(globalThis, "fetch", async () =>
      response([{ assetAddress: USDT_MINT, address: "", decimals: 6 }])
    );
    await assert.rejects(
      new JupiterLendEarnClient().listStrategies(ctx),
      (error) => error instanceof SdpEarnError && error.code === "PROVIDER_UNAVAILABLE"
    );
  });

  it("fails closed when Jupiter reports a different lending-token mint", async () => {
    mock.method(globalThis, "fetch", async () =>
      response([
        {
          assetAddress: USDT_MINT,
          address: "11111111111111111111111111111111",
          decimals: 6,
        },
      ])
    );
    await assert.rejects(
      new JupiterLendEarnClient().listStrategies(ctx),
      (error) => error instanceof SdpEarnError && error.code === "PROVIDER_UNAVAILABLE"
    );
  });

  it("refreshes only volatile metrics", async () => {
    mock.method(globalThis, "fetch", async () =>
      response([
        {
          address: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
          assetAddress: USDT_MINT,
          decimals: 6,
          totalAssets: "2000000",
          totalRate: "7",
        },
      ])
    );
    assert.deepEqual(await new JupiterLendEarnClient().listStrategyMetrics(ctx), [
      {
        providerReference: USDT_MINT,
        currentApy: "0.0007",
        riskMetadata: { tvlUsd: 2 },
      },
    ]);
  });

  it("reads the provider's immediate USDT withdrawal liquidity in asset atoms", async () => {
    mock.method(globalThis, "fetch", async () =>
      response([
        {
          address: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
          assetAddress: USDT_MINT,
          decimals: 6,
          liquiditySupplyData: { withdrawable: "002730863275248" },
        },
      ])
    );

    assert.equal(await new TestJupiterLendEarnClient().readWithdrawableAssets(), "2730863275248");
  });

  it("fails closed when immediate USDT withdrawal liquidity is missing or malformed", async () => {
    for (const withdrawable of [undefined, "1.5", -1]) {
      mock.restoreAll();
      mock.method(globalThis, "fetch", async () =>
        response([
          {
            address: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
            assetAddress: USDT_MINT,
            decimals: 6,
            liquiditySupplyData: { withdrawable },
          },
        ])
      );
      await assert.rejects(
        new TestJupiterLendEarnClient().readWithdrawableAssets(),
        (error) => error instanceof SdpEarnError && error.code === "PROVIDER_UNAVAILABLE"
      );
    }
  });
});

describe("jupiterRateFromBps", () => {
  it("converts basis points exactly", () => {
    assert.equal(jupiterRateFromBps(418), "0.0418");
    assert.equal(jupiterRateFromBps(7), "0.0007");
    assert.equal(jupiterRateFromBps(10_000), "1");
    assert.equal(jupiterRateFromBps(0), "0");
    assert.equal(jupiterRateFromBps(`${"0".repeat(100_000)}418`), "0.0418");
  });

  it("refuses invalid values", () => {
    for (const value of [-1, 1.5, "1.5", "", Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(jupiterRateFromBps(value), undefined);
    }
  });
});
