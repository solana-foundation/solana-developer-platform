import { SdpEarnError } from "@sdp/earn/errors";
import type {
  EarnLiveMetricsProvider,
  EarnVaultProvider,
  ProviderStrategyMetrics,
} from "@sdp/earn/types";
import { runInClusterScope } from "@sdp/rpc/scope";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/types/env";
import {
  EARN_PROVIDER_METRICS_DEADLINE_MS,
  refreshEarnStrategyMetrics,
} from "./earn-metrics-refresh";

// Mutable registry the module reads through the mocked @sdp/earn binding —
// tests install providers per case, proving the refresh is capability-driven
// and picks up a new provider with no change to this module or the job.
const mocks = vi.hoisted(() => ({
  providerClients: {} as Record<string, EarnVaultProvider>,
  updateStrategyMetrics: vi.fn(),
  updateStrategyMetricsBatch: vi.fn(),
  listStrategyFigures: vi.fn(),
  logEvent: vi.fn(),
  guardDepositMints: vi.fn(async () => 0),
}));

vi.mock("@/runtime/money-path-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/money-path-events")>()),
  logEvent: mocks.logEvent,
}));

vi.mock("@sdp/earn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sdp/earn")>();
  return { ...actual, EARN_PROVIDER_CLIENTS: mocks.providerClients };
});

// Every fixture vault counts as on the shelf; `catalogue-anomaly.test.ts` covers what off it logs.
vi.mock("@sdp/types/earn-shelf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sdp/types/earn-shelf")>()),
  isOnEarnShelf: () => true,
}));

vi.mock("@/db/repositories/repository-factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/repositories/repository-factory")>()),
  createEarnRepository: vi.fn(() => ({
    updateStrategyMetrics: mocks.updateStrategyMetrics,
    updateStrategyMetricsBatch: mocks.updateStrategyMetricsBatch,
    listStrategyFigures: mocks.listStrategyFigures,
  })),
}));

// The deposit-mint guard has its own suite; here it only has to be invoked once
// per pass, after the provider passes.
vi.mock("@/services/earn/deposit-mint-guard", () => ({
  guardDepositMints: mocks.guardDepositMints,
}));

const env = { DATABASE_URL: "postgres://unit" } as Env;

/** One refresh pass, as the Worker runs it: inside the environment's cluster scope. */
function refreshIn(environment: SdpEnvironment): Promise<void> {
  return runInClusterScope({ projectId: null, environment }, () => refreshEarnStrategyMetrics(env));
}

/** A provider WITHOUT the capability — the base contract and nothing else. */
function catalogueOnlyProvider(id: string): EarnVaultProvider {
  return {
    provider: id as EarnVaultProvider["provider"],
    declaredSupport: { sourceKinds: ["defi"], depositTokens: ["USDC"] },
    listStrategies: vi.fn(async () => []),
  };
}

function liveMetricsProvider(
  id: string,
  listStrategyMetrics: EarnLiveMetricsProvider["listStrategyMetrics"]
): EarnLiveMetricsProvider {
  return { ...catalogueOnlyProvider(id), listStrategyMetrics } as EarnLiveMetricsProvider;
}

const metrics = (providerReference: string, currentApy?: string): ProviderStrategyMetrics => ({
  providerReference,
  ...(currentApy === undefined ? {} : { currentApy }),
  riskMetadata: { tvlUsd: 1_000_000 },
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(mocks.providerClients)) {
    delete mocks.providerClients[key];
  }
  mocks.updateStrategyMetrics.mockResolvedValue(true);
  mocks.updateStrategyMetricsBatch.mockImplementation(async (inputs: unknown[]) => {
    let updated = 0;
    for (const input of inputs) {
      if (await mocks.updateStrategyMetrics(input)) updated += 1;
    }
    return updated;
  });
  mocks.listStrategyFigures.mockResolvedValue([]);
});

describe("refreshEarnStrategyMetrics", () => {
  it.each(SDP_ENVIRONMENTS)(
    "refreshes every reported strategy on the %s shelf only",
    async (environment) => {
      mocks.providerClients.kamino = liveMetricsProvider("kamino", async (ctx) => {
        expect(ctx.environment).toBe(environment);
        return [metrics("vault-a", "0.051"), metrics("vault-b", "0.062")];
      });

      await refreshIn(environment);

      expect(mocks.updateStrategyMetrics.mock.calls.map(([update]) => update)).toEqual([
        {
          provider: "kamino",
          providerReference: "vault-a",
          environment,
          currentApy: "0.051",
          rateObservedAt: expect.any(String),
          riskMetadata: { tvlUsd: 1_000_000 },
          observedAt: expect.any(String),
          confirmableStrategyId: null,
        },
        {
          provider: "kamino",
          providerReference: "vault-b",
          environment,
          currentApy: "0.062",
          rateObservedAt: expect.any(String),
          riskMetadata: { tvlUsd: 1_000_000 },
          observedAt: expect.any(String),
          confirmableStrategyId: null,
        },
      ]);
    }
  );

  it("stamps figures with when the provider read started, not when it returned", async () => {
    const readStartedAt = Date.parse("2026-12-14T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(readStartedAt);
      mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => {
        // The response comes back fifteen seconds later.
        vi.setSystemTime(readStartedAt + 15_000);
        return [metrics("vault-a", "0.051")];
      });
      await refreshIn("production");
    } finally {
      vi.useRealTimers();
    }
    const [update] = mocks.updateStrategyMetrics.mock.calls[0] ?? [];
    expect(update).toMatchObject({
      observedAt: new Date(readStartedAt).toISOString(),
      rateObservedAt: new Date(readStartedAt).toISOString(),
    });
  });

  it("emits a figure anomaly on a 10x APY jump against the stored row, and still writes it (PRO-1867)", async () => {
    mocks.listStrategyFigures.mockResolvedValue([
      {
        id: "strategy-a",
        provider_reference: "vault-a",
        host_cluster: "mainnet-beta",
        status: "active",
        current_apy: "0.051",
        tvl_usd: 1_000_000,
      },
    ]);
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [
      metrics("vault-a", "0.51"),
    ]);

    await refreshIn("production");

    expect(mocks.logEvent).toHaveBeenCalledTimes(1);
    expect(mocks.logEvent).toHaveBeenCalledWith("warn", {
      event: "sdp_api_earn_catalogue_figure_anomaly",
      source: "metrics_refresh",
      provider: "kamino",
      environment: "production",
      provider_reference: "vault-a",
      host_cluster: "mainnet-beta",
      metric: "apy",
      reason: "jump",
      previous: 0.051,
      current: 0.51,
      ratio: 10,
    });
    expect(mocks.updateStrategyMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ providerReference: "vault-a", currentApy: "0.51" })
    );
  });

  it("names a stored row as confirmable only when it read the row before the provider", async () => {
    const order: string[] = [];
    mocks.listStrategyFigures.mockImplementation(async () => {
      order.push("stored");
      return [
        {
          id: "strategy-a",
          provider_reference: "vault-a",
          host_cluster: "mainnet-beta",
          status: "active",
          current_apy: "0.05",
          tvl_usd: 20_000_000,
        },
      ];
    });
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => {
      order.push("provider");
      return [metrics("vault-a", "0.05"), metrics("vault-new", "0.05")];
    });

    await refreshIn("production");

    expect(order).toEqual(["stored", "provider"]);
    const [updates] = mocks.updateStrategyMetricsBatch.mock.calls[0] ?? [];
    expect(updates).toEqual([
      expect.objectContaining({
        providerReference: "vault-a",
        confirmableStrategyId: "strategy-a",
      }),
      expect.objectContaining({ providerReference: "vault-new", confirmableStrategyId: null }),
    ]);
  });

  it("never lets a stored-figure read failure cost the refresh its write", async () => {
    mocks.listStrategyFigures.mockRejectedValue(new Error("unreadable"));
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [
      metrics("vault-a", "0.051"),
    ]);

    await refreshIn("sandbox");

    expect(mocks.logEvent).not.toHaveBeenCalled();
    expect(mocks.updateStrategyMetrics).toHaveBeenCalledTimes(1);
    // Without the stored rows it cannot confirm a pending one.
    expect(mocks.updateStrategyMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ confirmableStrategyId: null })
    );
  });

  it("guards the Token-2022 deposit mints once, after the provider passes (PRO-1962)", async () => {
    const order: string[] = [];
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => {
      order.push("metrics");
      return [metrics("vault-a", "0.051")];
    });
    mocks.guardDepositMints.mockImplementation(async () => {
      order.push("guard");
      return 0;
    });

    await refreshIn("production");

    expect(mocks.guardDepositMints).toHaveBeenCalledWith(env);
    expect(order).toEqual(["metrics", "guard"]);
  });

  it("skips providers without the live-metrics capability", async () => {
    // Capability, not a provider list. Upshift has no client at all — a
    // five-minute pass must not re-pay a catalogue cost for the rate alone.
    mocks.providerClients.upshift = catalogueOnlyProvider("upshift");

    await refreshIn("sandbox");

    expect(mocks.updateStrategyMetrics).not.toHaveBeenCalled();
  });

  it("clears a rate the provider has stopped reporting", async () => {
    // Explicit null, not undefined: a stored figure with no source behind it is
    // worse than no figure.
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [metrics("vault-a")]);

    await refreshIn("sandbox");

    expect(mocks.updateStrategyMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ currentApy: null })
    );
  });

  it("degrades per provider — one provider's outage keeps the others fresh", async () => {
    mocks.providerClients.broken = liveMetricsProvider("broken", async () => {
      throw new Error("upstream exploded");
    });
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [
      metrics("vault-a", "0.051"),
    ]);

    await expect(refreshIn("sandbox")).resolves.toBeUndefined();

    expect(mocks.updateStrategyMetrics).toHaveBeenCalledTimes(1);
    expect(mocks.updateStrategyMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "kamino" })
    );
  });

  /**
   * A provider that never answers must not hold the pass: without a deadline
   * it would keep the registration in flight, and the Worker's overlap guard
   * would skip every later slot for as long as it stays slow. Fake timers, so
   * this pins the behaviour without a real 20s wait.
   */
  it("gives up on a provider that outruns the deadline and refreshes the rest", async () => {
    vi.useFakeTimers();
    try {
      mocks.providerClients.hung = liveMetricsProvider(
        "hung",
        () => new Promise(() => {}) // never settles
      );
      mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [
        metrics("vault-a", "0.051"),
      ]);

      const pass = refreshIn("sandbox");
      await vi.advanceTimersByTimeAsync(EARN_PROVIDER_METRICS_DEADLINE_MS + 1);

      await expect(pass).resolves.toBeUndefined();
      expect(mocks.updateStrategyMetrics).toHaveBeenCalledTimes(1);
      expect(mocks.updateStrategyMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "kamino" })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats NOT_IMPLEMENTED and PROVIDER_NOT_CONFIGURED as quiet skips", async () => {
    for (const code of ["NOT_IMPLEMENTED", "PROVIDER_NOT_CONFIGURED"] as const) {
      mocks.providerClients.stub = liveMetricsProvider("stub", async () => {
        throw new SdpEarnError(code, "expected steady state");
      });

      await expect(refreshIn("sandbox")).resolves.toBeUndefined();
    }

    expect(mocks.updateStrategyMetrics).not.toHaveBeenCalled();
  });

  it("keeps going when a single row's write fails", async () => {
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [
      metrics("vault-a", "0.051"),
      metrics("vault-b", "0.062"),
    ]);
    mocks.updateStrategyMetrics.mockRejectedValueOnce(new Error("deadlock"));

    await expect(refreshIn("sandbox")).resolves.toBeUndefined();

    // The atomic batch falls back to isolated writes, so one bad attempt does
    // not cost the rest of the shelf its refresh. The third call is the failed
    // row observed once inside this test's batch adapter and once in fallback.
    expect(mocks.updateStrategyMetricsBatch).toHaveBeenCalledTimes(1);
    expect(mocks.updateStrategyMetrics).toHaveBeenCalledTimes(3);
  });

  it("tolerates references the catalogue does not hold", async () => {
    // Providers hand over their whole shelf; the repository no-ops on anything
    // the catalogue refused. That is what lets the refresh skip re-running the
    // admission gates.
    mocks.providerClients.kamino = liveMetricsProvider("kamino", async () => [
      metrics("catalogued"),
      metrics("refused-by-the-tvl-floor"),
    ]);
    mocks.updateStrategyMetrics.mockImplementation(
      async ({ providerReference }: { providerReference: string }) =>
        providerReference === "catalogued"
    );

    await expect(refreshIn("sandbox")).resolves.toBeUndefined();

    expect(mocks.updateStrategyMetrics).toHaveBeenCalledTimes(2);
  });
});
