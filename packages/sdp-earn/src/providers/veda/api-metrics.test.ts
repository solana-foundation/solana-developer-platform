import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { readVedaVaultApiMetrics, vedaApyToDecimalString } from "./api-metrics";

// Canonical no-network harness (see src/fetch.test.ts).
const VAULT = "DGeRAzJtHf3uCtTYq1juFdZA4WdmRGVaq68HYJmFVP86";
const NOW = Date.parse("2026-12-21T15:00:00.000Z");

interface Bodies {
  daily?: unknown;
  performance?: unknown;
  status?: number;
}

function dailyEntry(asOf: string, tvlUsd: string, vault = VAULT) {
  return { vault_address: vault, chain: "solana", as_of: asOf, tvl_usd: tvlUsd, daily_apy: 0.05 };
}

function stubApi(bodies: Bodies) {
  const calls: { url: string; authorization: string | null }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, authorization: new Headers(init.headers).get("authorization") });
    const body = url.includes("/dailyData") ? bodies.daily : bodies.performance;
    return new Response(JSON.stringify(body), { status: bodies.status ?? 200 });
  });
  return calls;
}

function performance(apy: number | null | undefined, asOf = "2026-12-21T00:00:00Z") {
  const data: Record<string, unknown> = {
    vault_address: VAULT,
    chain: "solana",
    as_of: asOf,
    real_apy_breakdown: [],
  };
  if (apy !== undefined) data.apy = apy;
  return { data };
}

afterEach(() => {
  mock.restoreAll();
});

describe("readVedaVaultApiMetrics", () => {
  it("reads the latest daily TVL and the seven-day APY with two requests", async () => {
    const calls = stubApi({
      daily: {
        data: [
          dailyEntry("2026-12-19T00:00:00Z", "4.907384"),
          dailyEntry("2026-12-21T00:00:00Z", "4.908682"),
          dailyEntry("2026-12-20T00:00:00Z", "4.90805"),
        ],
      },
      performance: performance(0.0470077662),
    });

    const metrics = await readVedaVaultApiMetrics("test-key", VAULT, NOW);

    assert.deepEqual(metrics, { tvlUsd: 4.908682, currentApy: "0.047007" });
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.authorization, "Bearer test-key");
      assert.ok(call.url.startsWith(`https://api.veda.tech/v1/vaults/solana/${VAULT}/`));
    }
  });

  it("omits a rate Veda has not published yet", async () => {
    for (const apy of [undefined, null]) {
      stubApi({
        daily: { data: [dailyEntry("2026-12-21T00:00:00Z", "5")] },
        performance: performance(apy),
      });
      assert.deepEqual(await readVedaVaultApiMetrics("k", VAULT, NOW), { tvlUsd: 5 });
      mock.restoreAll();
    }
  });

  it("omits figures older than two days, and TVL when there are no daily entries", async () => {
    stubApi({
      daily: { data: [dailyEntry("2026-12-19T14:59:59Z", "5")] },
      performance: performance(0.05, "2026-12-19T14:59:59Z"),
    });
    assert.deepEqual(await readVedaVaultApiMetrics("k", VAULT, NOW), {});
    mock.restoreAll();

    stubApi({ daily: { data: [] }, performance: performance(0.05) });
    assert.deepEqual(await readVedaVaultApiMetrics("k", VAULT, NOW), { currentApy: "0.05" });
  });

  it("throws on a failed request so the last good figures stand", async () => {
    stubApi({ status: 404, daily: { error: { code: "vault_not_found" } }, performance: {} });
    await assert.rejects(readVedaVaultApiMetrics("k", VAULT, NOW), {
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("throws on an unexpected shape or a TVL that is not a decimal string", async () => {
    for (const tvl of [5, "-1", "1e30", "abc"]) {
      stubApi({
        daily: { data: [{ ...dailyEntry("2026-12-21T00:00:00Z", "0"), tvl_usd: tvl }] },
        performance: performance(0.05),
      });
      await assert.rejects(readVedaVaultApiMetrics("k", VAULT, NOW), {
        code: "PROVIDER_UNAVAILABLE",
      });
      mock.restoreAll();
    }
  });

  it("refuses figures for another vault, including a lowercased address", async () => {
    stubApi({
      daily: { data: [dailyEntry("2026-12-21T00:00:00Z", "5", VAULT.toLowerCase())] },
      performance: performance(0.05),
    });
    await assert.rejects(readVedaVaultApiMetrics("k", VAULT, NOW), {
      code: "PROVIDER_UNAVAILABLE",
    });
  });
});

describe("vedaApyToDecimalString", () => {
  it("truncates to six places and never rounds up", () => {
    assert.equal(vedaApyToDecimalString(0.0470077662), "0.047007");
    assert.equal(vedaApyToDecimalString(0.0999999999), "0.099999");
    assert.equal(vedaApyToDecimalString(0.05), "0.05");
    assert.equal(vedaApyToDecimalString(0), "0");
    assert.equal(vedaApyToDecimalString(1.5e-7), "0");
    assert.equal(vedaApyToDecimalString(1.2345e-5), "0.000012");
  });
});
