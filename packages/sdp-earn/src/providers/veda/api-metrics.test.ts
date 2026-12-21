import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { readVedaVaultApiMetrics } from "./api-metrics";

// Canonical no-network harness (see src/fetch.test.ts).
const VAULT = "DGeRAzJtHf3uCtTYq1juFdZA4WdmRGVaq68HYJmFVP86";
const NOW = Date.parse("2026-12-21T15:00:00.000Z");

interface DailyEntryFixture {
  vault_address: string;
  chain: string;
  as_of: string;
  tvl_usd: string | number;
  daily_apy: number;
}

/** A dailyData page, or an error envelope for a failed request. */
type ApiBodyFixture = { data: DailyEntryFixture[] } | { error: { code: string } };

function dailyEntry(asOf: string, tvlUsd: string | number, vault = VAULT): DailyEntryFixture {
  return { vault_address: vault, chain: "solana", as_of: asOf, tvl_usd: tvlUsd, daily_apy: 0.05 };
}

function stubApi(body: ApiBodyFixture, status = 200) {
  const calls: { url: string; authorization: string | null }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify(body), { status });
  });
  return calls;
}

afterEach(() => {
  mock.restoreAll();
});

describe("readVedaVaultApiMetrics", () => {
  it("reads the latest daily TVL with one authenticated request", async () => {
    const calls = stubApi({
      data: [
        dailyEntry("2026-12-19T00:00:00Z", "4.907384"),
        dailyEntry("2026-12-21T00:00:00Z", "4.908682"),
        dailyEntry("2026-12-20T00:00:00Z", "4.90805"),
      ],
    });

    assert.deepEqual(await readVedaVaultApiMetrics("test-key", VAULT, NOW), { tvlUsd: 4.908682 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.authorization, "Bearer test-key");
    assert.ok(
      calls[0]?.url.startsWith(`https://api.veda.tech/v1/vaults/solana/${VAULT}/dailyData?`)
    );
  });

  it("keeps a figure through one missed daily run, and drops it after three days", async () => {
    // No Dec 21 row: the Dec 20 figure is still current the next morning.
    stubApi({ data: [dailyEntry("2026-12-20T00:00:00Z", "5")] });
    const nextMorning = Date.parse("2026-12-22T00:30:00.000Z");
    assert.deepEqual(await readVedaVaultApiMetrics("k", VAULT, nextMorning), { tvlUsd: 5 });
    mock.restoreAll();

    stubApi({ data: [dailyEntry("2026-12-18T14:59:59Z", "5")] });
    assert.deepEqual(await readVedaVaultApiMetrics("k", VAULT, NOW), {});
    mock.restoreAll();

    stubApi({ data: [] });
    assert.deepEqual(await readVedaVaultApiMetrics("k", VAULT, NOW), {});
  });

  it("throws on a failed request so the last good figures stand", async () => {
    stubApi({ error: { code: "vault_not_found" } }, 404);
    await assert.rejects(readVedaVaultApiMetrics("k", VAULT, NOW), {
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("throws on an unexpected shape or a TVL that is not a decimal string", async () => {
    for (const tvl of [5, "-1", "1e30", "abc"]) {
      stubApi({ data: [dailyEntry("2026-12-21T00:00:00Z", tvl)] });
      await assert.rejects(readVedaVaultApiMetrics("k", VAULT, NOW), {
        code: "PROVIDER_UNAVAILABLE",
      });
      mock.restoreAll();
    }
  });

  it("refuses figures for another vault, including a lowercased address", async () => {
    stubApi({ data: [dailyEntry("2026-12-21T00:00:00Z", "5", VAULT.toLowerCase())] });
    await assert.rejects(readVedaVaultApiMetrics("k", VAULT, NOW), {
      code: "PROVIDER_UNAVAILABLE",
    });
  });
});
