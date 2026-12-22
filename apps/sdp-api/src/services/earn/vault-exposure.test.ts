import { runInClusterScope } from "@sdp/rpc/scope";
import type { EarnStrategyRiskMetadata } from "@sdp/types/earn";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EARN_VOLUME_CAP_EVALUATED_EVENT } from "@/runtime/money-path-events";

const logEvent = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/money-path-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/money-path-events")>()),
  logEvent,
}));

/**
 * The cap TABLE is mocked so these tests pin the resolution RULES (absent,
 * explicit, explicit null) rather than whichever vaults are listed today; the
 * default cap is the real one.
 */
const CAPPED_VAULT = "CappedVault11111111111111111111111111111111";
const UNCAPPED_VAULT = "UncappedVault1111111111111111111111111111111";
vi.mock("@/services/earn/vault-exposure-caps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/earn/vault-exposure-caps")>();
  return {
    ...actual,
    VAULT_EXPOSURE_CAPS: {
      devnet: {
        kamino: {
          [CAPPED_VAULT]: { maxShareOfTvlBps: 5000, maxAbsolute: "100" },
          [UNCAPPED_VAULT]: null,
        },
      },
    },
  };
});

const { DEFAULT_VAULT_EXPOSURE_CAP } = await import("@/services/earn/vault-exposure-caps");
const {
  assessVaultExposure,
  evaluateVaultExposure,
  resolveVaultExposureCap,
  strategyTvlForExposure,
} = await import("./vault-exposure");

const figures = {
  provider: "kamino" as const,
  host_cluster: "devnet" as const,
  environment: "sandbox" as const,
  figures_status: "observed" as const,
  metrics_observed_at: new Date().toISOString(),
};

const cap = { maxShareOfTvlBps: 1000, maxAbsolute: "5000000" };

describe("evaluateVaultExposure", () => {
  it("admits a deposit under both bounds", () => {
    const verdict = evaluateVaultExposure({
      cap,
      exposure: "1000",
      tvl: "50000000",
      amount: "10",
    });
    // 10% of 50M ties the 5M ceiling; a tie keeps the absolute bound.
    expect(verdict).toEqual({
      wouldBlock: false,
      reason: "absolute",
      limit: "5000000",
      exposure: "1000",
      projected: "1010",
    });
  });

  it("admits a deposit landing exactly on the ceiling", () => {
    const verdict = evaluateVaultExposure({
      cap,
      exposure: "4999990",
      tvl: null,
      amount: "10",
    });
    expect(verdict.wouldBlock).toBe(false);
    expect(verdict.projected).toBe("5000000");
  });

  it("blocks on the absolute ceiling when TVL would allow more", () => {
    const verdict = evaluateVaultExposure({
      cap,
      exposure: "4999999.5",
      tvl: "1000000000",
      amount: "1",
    });
    expect(verdict).toMatchObject({
      wouldBlock: true,
      reason: "absolute",
      limit: "5000000",
      projected: "5000000.5",
    });
  });

  it("blocks on the share of TVL when that is the tighter bound", () => {
    // 10% of a 2M vault is 200k, well under the 5M ceiling.
    const verdict = evaluateVaultExposure({
      cap,
      exposure: "199999",
      tvl: "2000000",
      amount: "2",
    });
    expect(verdict).toMatchObject({
      wouldBlock: true,
      reason: "share_of_tvl",
      limit: "200000",
      projected: "200001",
    });
  });

  it("falls back to the absolute ceiling alone, and says so, when TVL is unknown", () => {
    for (const tvl of [null, "not-a-number", ""]) {
      const verdict = evaluateVaultExposure({ cap, exposure: "0", tvl, amount: "5000001" });
      expect(verdict).toMatchObject({
        wouldBlock: true,
        reason: "absolute_tvl_unavailable",
        limit: "5000000",
      });
    }
  });

  it("drops the share bound for a TVL-exempt provider and keeps the absolute ceiling", () => {
    const small = evaluateVaultExposure({
      cap,
      exposure: "0",
      tvl: "5",
      amount: "1",
      tvlShareExempt: true,
    });
    expect(small).toMatchObject({
      wouldBlock: false,
      reason: "absolute_tvl_exempt",
      limit: "5000000",
    });
    const over = evaluateVaultExposure({
      cap,
      exposure: "0",
      tvl: "5",
      amount: "5000001",
      tvlShareExempt: true,
    });
    expect(over).toMatchObject({ wouldBlock: true, reason: "absolute_tvl_exempt" });
  });

  it("never blocks an explicitly uncapped vault", () => {
    const verdict = evaluateVaultExposure({
      cap: null,
      exposure: "999999999999",
      tvl: "1",
      amount: "1",
    });
    expect(verdict).toEqual({
      wouldBlock: false,
      reason: "uncapped",
      limit: null,
      exposure: "999999999999",
      projected: "1000000000000",
    });
  });

  it("does decimal math exactly", () => {
    const verdict = evaluateVaultExposure({
      cap: { maxShareOfTvlBps: 3333, maxAbsolute: "0.3" },
      exposure: "0.1",
      tvl: "0.9",
      amount: "0.2",
    });
    // 33.33% of 0.9 is 0.29997, truncated to TVL's scale: 0.2 (never up).
    expect(verdict).toMatchObject({
      wouldBlock: true,
      reason: "share_of_tvl",
      limit: "0.2",
      projected: "0.3",
    });
  });
});

describe("resolveVaultExposureCap", () => {
  it("applies the platform default to an absent entry", () => {
    expect(resolveVaultExposureCap("devnet", "kamino", "SomeOtherVault")).toEqual(
      DEFAULT_VAULT_EXPOSURE_CAP
    );
    // A cluster with no table at all is still capped.
    expect(resolveVaultExposureCap("mainnet-beta", "kamino", CAPPED_VAULT)).toEqual(
      DEFAULT_VAULT_EXPOSURE_CAP
    );
  });

  it("uses an explicit entry for its vault only", () => {
    expect(resolveVaultExposureCap("devnet", "kamino", CAPPED_VAULT)).toEqual({
      maxShareOfTvlBps: 5000,
      maxAbsolute: "100",
    });
    // Same address under another provider is a different key.
    expect(resolveVaultExposureCap("devnet", "veda", CAPPED_VAULT)).toEqual(
      DEFAULT_VAULT_EXPOSURE_CAP
    );
  });

  it("treats an explicit null as uncapped", () => {
    expect(resolveVaultExposureCap("devnet", "kamino", UNCAPPED_VAULT)).toBeNull();
  });
});

describe("strategyTvlForExposure", () => {
  it("reads a numeric tvlUsd and rejects everything else", () => {
    const row = (riskMetadata: EarnStrategyRiskMetadata) => ({
      ...figures,
      risk_metadata: riskMetadata,
    });
    expect(strategyTvlForExposure(row({ tvlUsd: 251_000_000 }))).toBe("251000000");
    expect(
      strategyTvlForExposure({
        ...row({ tvlUsd: 12.5 }),
        metrics_observed_at: "2020-01-01T00:00:00.000Z",
      })
    ).toBeNull();
    expect(strategyTvlForExposure(row({ tvlUsd: 12.5 }))).toBe("12.5");
    expect(strategyTvlForExposure(row({}))).toBeNull();
    expect(strategyTvlForExposure(row({ tvlUsd: "251000000" }))).toBeNull();
    expect(strategyTvlForExposure(row({ tvlUsd: -1 }))).toBeNull();
    expect(strategyTvlForExposure(row({ tvlUsd: Number.NaN }))).toBeNull();
    expect(strategyTvlForExposure(row({ tvlUsd: 1e22 }))).toBeNull();
  });
});

describe("assessVaultExposure", () => {
  const strategy = {
    provider_reference: CAPPED_VAULT,
    risk_metadata: {},
    ...figures,
  };

  beforeEach(() => {
    logEvent.mockClear();
  });

  /** The evaluation as a sandbox request runs it: inside that cluster scope. */
  function assessInSandbox(input: Parameters<typeof assessVaultExposure>[0]) {
    return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      assessVaultExposure(input)
    );
  }

  function evaluatedEvents() {
    return logEvent.mock.calls.filter(
      ([, payload]) => payload?.event === EARN_VOLUME_CAP_EVALUATED_EVENT
    );
  }

  it("emits the evaluated event on an admitted deposit", async () => {
    const verdict = await assessInSandbox({
      env: {},
      strategy,
      amount: "10",
      stage: "admission" as const,
      readExposure: async () => "50",
    });
    expect(verdict).toEqual({
      enforced: false,
      key: { environment: "sandbox", provider: "kamino", vaultAddress: CAPPED_VAULT },
      evaluation: expect.objectContaining({ wouldBlock: false, projected: "60", limit: "100" }),
    });
    expect(evaluatedEvents()).toEqual([
      [
        "info",
        {
          event: EARN_VOLUME_CAP_EVALUATED_EVENT,
          cap: "vault_exposure",
          stage: "admission",
          environment: "sandbox",
          provider: "kamino",
          vault_address: CAPPED_VAULT,
          exposure: "50",
          tvl: null,
          amount: "10",
          projected: "60",
          limit: "100",
          reason: "absolute_tvl_unavailable",
          would_block: false,
          enforced: false,
        },
      ],
    ]);
  });

  it("reports would_block in both modes and marks the verdict enforced only under the flag", async () => {
    const input = {
      strategy,
      amount: "10",
      stage: "admission" as const,
      readExposure: async () => "95",
    };
    const shadow = await assessInSandbox({ ...input, env: {} });
    expect(shadow).toEqual({
      enforced: false,
      key: { environment: "sandbox", provider: "kamino", vaultAddress: CAPPED_VAULT },
      evaluation: expect.objectContaining({ wouldBlock: true, projected: "105", limit: "100" }),
    });
    expect(evaluatedEvents().at(-1)).toEqual([
      "warn",
      expect.objectContaining({ would_block: true, enforced: false }),
    ]);

    const enforced = await assessInSandbox({
      ...input,
      env: { EARN_VOLUME_CAPS_ENFORCED: "true" },
    });
    expect(enforced.enforced).toBe(true);
    expect(evaluatedEvents().at(-1)).toEqual([
      "warn",
      expect.objectContaining({ would_block: true, enforced: true }),
    ]);
  });

  it("fails closed with a 503 when the exposure cannot be read, in shadow mode too", async () => {
    const read = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("ledger down"), { code: "ECONN" }));
    await expect(
      assessInSandbox({
        env: {},
        strategy,
        amount: "10",
        stage: "admission" as const,
        readExposure: read,
      })
    ).rejects.toMatchObject({ statusCode: 503, code: "SERVICE_UNAVAILABLE" });
    expect(evaluatedEvents()).toEqual([
      [
        "error",
        expect.objectContaining({
          cap: "vault_exposure",
          vault_address: CAPPED_VAULT,
          amount: "10",
          enforced: false,
          error_name: "Error",
          error_code: "ECONN",
          error_message: "ledger down",
        }),
      ],
    ]);
  });

  it("applies a zero share limit only when the catalogue reports zero TVL", async () => {
    const input = {
      env: {},
      amount: "1",
      stage: "admission" as const,
      readExposure: async () => "0",
    };
    const zero = await assessInSandbox({
      ...input,
      strategy: { ...strategy, risk_metadata: { tvlUsd: 0 } },
    });
    const missing = await assessInSandbox({ ...input, strategy });
    expect(zero.evaluation).toMatchObject({
      wouldBlock: true,
      reason: "share_of_tvl",
      limit: "0",
    });
    expect(missing.evaluation).toMatchObject({
      wouldBlock: false,
      reason: "absolute_tvl_unavailable",
      limit: "100",
    });
  });

  it.each(["plume", "veda"] as const)(
    "applies only the absolute ceiling to a small %s vault",
    async (provider) => {
      const verdict = await assessInSandbox({
        env: {},
        strategy: { ...strategy, provider, risk_metadata: { tvlUsd: 5 } },
        amount: "1",
        stage: "admission" as const,
        readExposure: async () => "0",
      });
      expect(verdict.evaluation).toMatchObject({
        wouldBlock: false,
        reason: "absolute_tvl_exempt",
        limit: "5000000",
      });
    }
  );

  it("uses the catalogue TVL for the share bound", async () => {
    const verdict = await assessInSandbox({
      env: {},
      strategy: { ...strategy, risk_metadata: { tvlUsd: 100 } },
      amount: "1",
      stage: "admission" as const,
      readExposure: async () => "50",
    });
    // Explicit devnet cap: 50% of a 100 TVL is 50, tighter than the 100 ceiling.
    expect(verdict.evaluation).toMatchObject({
      wouldBlock: true,
      reason: "share_of_tvl",
      limit: "50",
      projected: "51",
    });
    expect(evaluatedEvents()).toEqual([["warn", expect.objectContaining({ tvl: "100" })]]);
  });
});
