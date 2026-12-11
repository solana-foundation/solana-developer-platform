import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { PLUME_CHAIN_ID, PLUME_VAULTS } from "@sdp/types/plume-programs";
import { supportsComposition } from "#/capabilities";
import { PlumeEarnClient } from "./client";

const vault = PLUME_VAULTS[0];
const client = new PlumeEarnClient();

function fixture() {
  const errors: { message: string }[] = [];
  return {
    info: {
      slug: vault.slug,
      name: vault.name,
      decimals: vault.plumeShareDecimals,
      solana: {
        mintAddress: vault.shareMint,
        oftStoreAddress: vault.oftStore,
        decimals: vault.shareDecimals,
      },
      nestComposers: [],
      vaultAddress: "0xvault",
      targetComposition: [{ slug: "credit", name: "Credit fund" }],
      nestVaults: [
        {
          asset: "USDC",
          default: true,
          nestVaultAddress: "0xwindow",
          chainAssets: [{ chainId: PLUME_CHAIN_ID, assetAddress: "0xasset" }],
        },
      ],
    },
    positions: {
      vaultAddress: "0xvault",
      positions: {
        liquidAssets: [{ position: { value: 10 }, pendingTransactions: [] }],
        offChainValue: 20,
        yieldAssets: [
          {
            slug: "credit",
            tokens: [
              {
                position: { value: 60 },
                pendingTransactions: [{ type: "PendingDeposit", value: 10 }],
              },
            ],
          },
        ],
      },
      errors,
    },
    schedule: [
      { date: "2026-12-02", businessDays: 1, liquidityUsd: 20 },
      // Date-based tiers and a zero value must survive unchanged.
      { date: "2026-12-15", businessDays: null, liquidityUsd: 100 },
    ],
    windows: {
      chainId: PLUME_CHAIN_ID,
      redemptionAsset: "0xasset",
      windows: [{ nestVaultAddress: "0xwindow", isDefault: true, fulfillmentTimeHours: 24 }],
    },
  };
}

function serve(data: ReturnType<typeof fixture>) {
  const paths: string[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    paths.push(url.pathname);
    let body: { data: (typeof data)["info" | "positions" | "windows"] } | (typeof data)["schedule"];
    switch (url.pathname.split("/").at(-1)) {
      case "positions":
        body = { data: data.positions };
        break;
      case "liquidity-schedule":
        body = data.schedule;
        break;
      case "redemption-windows": {
        assert.equal(url.searchParams.get("chainId"), String(PLUME_CHAIN_ID));
        assert.equal(url.searchParams.get("redemptionAsset"), "0xasset");
        body = { data: data.windows };
        break;
      }
      default:
        body = { data: data.info };
    }
    return new Response(JSON.stringify(body));
  });
  return paths;
}

afterEach(() => mock.restoreAll());

describe("Plume cached offering details", () => {
  it("uses four HTTP reads, values pending/off-chain assets, and preserves provider tiers", async () => {
    const data = fixture();
    const paths = serve(data);
    assert.equal(supportsComposition(client), true);
    assert.deepEqual(client.compositionClusters, ["mainnet-beta"]);
    const result = await client.readStrategyComposition(vault.shareMint);
    assert.deepEqual(result.allocations, [
      { reserve: "credit", marketName: "Credit fund", actualPct: "70" },
      { reserve: "off-chain", marketName: "off-chain", actualPct: "20" },
    ]);
    assert.equal(result.unallocated.pct, "10");
    assert.equal(result.withdrawalMinimumHours, 24);
    assert.deepEqual(result.liquiditySchedule, data.schedule);
    assert.equal(paths.length, 4);
    assert.equal(new Set(paths).size, 4);
  });

  it("refuses unknown references before provider I/O", async () => {
    const paths = serve(fixture());
    await assert.rejects(client.readStrategyComposition("unapproved"), /approved vault/);
    assert.equal(paths.length, 0);
  });

  it("fails the read when a holding has no published target name", async () => {
    const data = fixture();
    data.positions.positions.yieldAssets[0].slug = "unpublished";
    serve(data);
    await assert.rejects(client.readStrategyComposition(vault.shareMint), /unknown holding/);
  });

  it("does not turn zero assets into 100% RWA or manufacture liquidity tiers", async () => {
    const data = fixture();
    data.positions.positions = { liquidAssets: [], yieldAssets: [], offChainValue: 0 };
    data.schedule = [];
    serve(data);
    const result = await client.readStrategyComposition(vault.shareMint);
    assert.deepEqual(result.allocations, []);
    assert.equal(result.unallocated.pct, "0");
    assert.deepEqual(result.liquiditySchedule, []);
  });

  it("does not count a pending redemption as a holding", async () => {
    const data = fixture();
    // A queued redemption is reported as a positive value while its assets are
    // still in the position; counting it would inflate the holding and shift
    // every other percentage.
    data.positions.positions.yieldAssets[0].tokens[0].pendingTransactions.push({
      type: "PendingWithdrawal",
      value: 30,
    });
    serve(data);
    const result = await client.readStrategyComposition(vault.shareMint);
    assert.deepEqual(result.allocations, [
      { reserve: "credit", marketName: "Credit fund", actualPct: "70" },
      { reserve: "off-chain", marketName: "off-chain", actualPct: "20" },
    ]);
    assert.equal(result.unallocated.pct, "10");
  });

  it("rejects partial holdings so the cache keeps its last complete observation", async () => {
    const data = fixture();
    data.positions.errors.push({ message: "one asset unavailable" });
    serve(data);
    await assert.rejects(client.readStrategyComposition(vault.shareMint), /invalid response/);
  });

  it("rejects a mismatched vault and a different default withdrawal window", async () => {
    const data = fixture();
    data.positions.vaultAddress = "0xother";
    serve(data);
    await assert.rejects(client.readStrategyComposition(vault.shareMint), /approved deployment/);
    data.positions.vaultAddress = "0xvault";
    data.windows.windows[0].nestVaultAddress = "0xother";
    await assert.rejects(
      client.readStrategyComposition(vault.shareMint),
      /different redemption window/
    );
  });

  it("ignores default USDC vaults on other chains and rejects two on Plume", async () => {
    const data = fixture();
    data.info.nestVaults.push({
      asset: "USDC",
      default: true,
      nestVaultAddress: "0xmonad",
      chainAssets: [
        { chainId: 143, assetAddress: "0xmonadasset" },
        { chainId: 43114, assetAddress: "0xavaxasset" },
      ],
    });
    serve(data);
    const result = await client.readStrategyComposition(vault.shareMint);
    assert.equal(result.withdrawalMinimumHours, 24);
    data.info.nestVaults[1].chainAssets.push({ chainId: PLUME_CHAIN_ID, assetAddress: "0xother" });
    await assert.rejects(
      client.readStrategyComposition(vault.shareMint),
      /default redemption window is unavailable/
    );
  });

  it("rejects decreasing commitments instead of presenting them as cumulative", async () => {
    const data = fixture();
    data.schedule[1].liquidityUsd = 10;
    serve(data);
    await assert.rejects(
      client.readStrategyComposition(vault.shareMint),
      /cumulative liquidity schedule/
    );
  });
});
