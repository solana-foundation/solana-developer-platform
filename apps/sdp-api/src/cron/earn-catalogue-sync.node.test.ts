import { SdpEarnError } from "@sdp/earn/errors";
import type {
  EarnRuntimeContext,
  EarnVaultProvider,
  ProviderStrategySnapshot,
} from "@sdp/earn/types";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import { ondoDeployment } from "@sdp/types/ondo-programs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vendorCalls from "@/runtime/vendor-calls";
import { deferred } from "@/test/helpers/deferred";
import type { Env } from "@/types/env";
import {
  EARN_CATALOGUE_SYNC_DEADLINE_SECONDS,
  EARN_CATALOGUE_SYNC_SLOT_TTL_SECONDS,
  EarnCatalogueSyncDeadlineError,
  earnCatalogueSyncCron,
  runEarnCatalogueSyncIfDue,
} from "./earn-catalogue-sync";

const SLOT_KEY = "cron:earn-catalogue-sync:slot";

// Mutable registry the module reads through the mocked @sdp/earn binding —
// tests install providers per case, proving the sync is registry-driven and
// picks up new providers with no changes to this module or the job.
const mocks = vi.hoisted(() => ({
  providerClients: {} as Record<string, EarnVaultProvider>,
  upsertStrategy: vi.fn(),
  upsertStrategies: vi.fn(),
  deprecateUnlistedStrategies: vi.fn(),
  listStrategyFigures: vi.fn(),
  logEvent: vi.fn(),
  get: vi.fn(),
  compareAndSet: vi.fn(),
  compareAndDelete: vi.fn(),
}));

vi.mock("@/runtime/money-path-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/money-path-events")>()),
  logEvent: mocks.logEvent,
}));

vi.mock("@sdp/earn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sdp/earn")>();
  return {
    ...actual,
    EARN_PROVIDER_CLIENTS: mocks.providerClients,
  };
});

vi.mock("@/db/repositories/repository-factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/repositories/repository-factory")>()),
  createEarnRepository: vi.fn(() => ({
    upsertStrategy: mocks.upsertStrategy,
    upsertStrategies: mocks.upsertStrategies,
    deprecateUnlistedStrategies: mocks.deprecateUnlistedStrategies,
    listStrategyFigures: mocks.listStrategyFigures,
  })),
}));

vi.mock("@/runtime/kv-redis", () => ({
  createKVStoreSet: vi.fn(() => ({
    cache: {
      get: mocks.get,
      compareAndSet: mocks.compareAndSet,
      compareAndDelete: mocks.compareAndDelete,
    },
  })),
}));

import { createEarnRepository } from "@/db/repositories/repository-factory";

const env = {
  DATABASE_URL: "postgres://unit",
  REDIS_URL: "redis://unit",
  SDP_RELEASE_CHANNEL: "experimental",
} as Env;

// Matches makeSlotToken's `<expiresAtEpochMs>:<uuid>` wire format.
const TOKEN_PATTERN = /^\d+:[0-9a-f-]{36}$/;

function makeSnapshot(
  ref: string,
  hostCluster: ProviderStrategySnapshot["hostCluster"] = "devnet"
): ProviderStrategySnapshot {
  return {
    providerReference: ref,
    name: `Strategy ${ref}`,
    sourceKind: "defi",
    depositMints: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
    apyType: "variable",
    liquidityTerm: "instant",
    hostCluster,
  };
}

function makeProvider(
  id: string,
  listStrategies: EarnVaultProvider["listStrategies"]
): EarnVaultProvider {
  return {
    provider: id,
    // Envelope matches makeSnapshot() so isStrategyWithinDeclaredSupport
    // (real implementation) admits the fixtures.
    declaredSupport: { sourceKinds: ["defi", "rwa"], depositTokens: ["USDC"] },
    listStrategies,
  } as unknown as EarnVaultProvider;
}

function installProviders(providers: Record<string, EarnVaultProvider>): void {
  for (const key of Object.keys(mocks.providerClients)) {
    delete mocks.providerClients[key];
  }
  Object.assign(mocks.providerClients, providers);
}

function useStatefulSlot(): { value: () => string | null } {
  let stored: string | null = null;
  mocks.get.mockImplementation(async () => stored);
  mocks.compareAndSet.mockImplementation(
    async (_key: string, expected: string | null, next: string) => {
      if (stored !== expected) return false;
      stored = next;
      return true;
    }
  );
  mocks.compareAndDelete.mockImplementation(async (_key: string, expected: string) => {
    if (stored !== expected) return false;
    stored = null;
    return true;
  });
  return { value: () => stored };
}

function holdProviderCatalogue() {
  const catalogue = deferred<ProviderStrategySnapshot[]>();
  const listStrategies = vi.fn(() => catalogue.promise);
  installProviders({ upshift: makeProvider("upshift", listStrategies) });
  return { catalogue, listStrategies };
}

async function runPastDeadline(): Promise<void> {
  const run = runEarnCatalogueSyncIfDue(env);
  const deadlineExceeded = expect(run).rejects.toBeInstanceOf(EarnCatalogueSyncDeadlineError);
  await vi.advanceTimersByTimeAsync(EARN_CATALOGUE_SYNC_DEADLINE_SECONDS * 1000);
  await deadlineExceeded;
}

async function drainMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("runEarnCatalogueSyncIfDue", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    mocks.upsertStrategy.mockReset().mockResolvedValue(undefined);
    mocks.upsertStrategies.mockReset().mockImplementation(async (inputs: unknown[]) => {
      for (const input of inputs) await mocks.upsertStrategy(input);
      return inputs.length;
    });
    mocks.deprecateUnlistedStrategies.mockReset().mockResolvedValue([]);
    mocks.listStrategyFigures.mockReset().mockResolvedValue([]);
    mocks.logEvent.mockReset();
    // Default slot state: empty and claimable.
    mocks.get.mockReset().mockResolvedValue(null);
    mocks.compareAndSet.mockReset().mockResolvedValue(true);
    mocks.compareAndDelete.mockReset().mockResolvedValue(true);
    vi.mocked(createEarnRepository)
      .mockReset()
      .mockImplementation(
        () =>
          ({
            upsertStrategy: mocks.upsertStrategy,
            upsertStrategies: mocks.upsertStrategies,
            deprecateUnlistedStrategies: mocks.deprecateUnlistedStrategies,
            listStrategyFigures: mocks.listStrategyFigures,
          }) as never
      );
    installProviders({});
  });

  it("claims an empty slot with a single null-to-token transition and syncs", async () => {
    const listStrategies = vi.fn(async (_ctx: EarnRuntimeContext) => [makeSnapshot("vault-a")]);
    installProviders({ upshift: makeProvider("upshift", listStrategies) });

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("synced");
    expect(mocks.compareAndSet).toHaveBeenCalledExactlyOnceWith(
      SLOT_KEY,
      null,
      expect.stringMatching(TOKEN_PATTERN)
    );
    // The token embeds its own expiry, roughly TTL from now.
    const token = mocks.compareAndSet.mock.calls[0][2] as string;
    const expiresAt = Number(token.slice(0, token.indexOf(":")));
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + EARN_CATALOGUE_SYNC_SLOT_TTL_SECONDS * 1000);
    // One fetch per data source, driven by the registry — production first,
    // because its accepted snapshots double as the mirror source (PRO-1742).
    const environments = listStrategies.mock.calls.map(([ctx]) => ctx.environment);
    expect(environments).toEqual(["production", "sandbox"]);
    expect(mocks.upsertStrategy).toHaveBeenCalledTimes(2);
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("keeps cataloguing hidden Ondo in production and the sandbox mainnet mirror", async () => {
    expect(isEarnProviderOnShelf("ondo")).toBe(false);
    const deployment = ondoDeployment("mainnet-beta");
    if (deployment === null) throw new Error("Expected the registered Ondo deployment");
    const snapshot: ProviderStrategySnapshot = {
      ...makeSnapshot(deployment.usdyMint, "mainnet-beta"),
      name: "Ondo USDY",
      sourceKind: "rwa",
      shareMint: deployment.usdyMint,
    };
    const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
      ctx.environment === "production" ? [snapshot] : []
    );
    installProviders({ ondo: makeProvider("ondo", listStrategies) });

    await expect(runEarnCatalogueSyncIfDue(env)).resolves.toBe("synced");

    expect(listStrategies.mock.calls.map(([ctx]) => ctx.environment)).toEqual([
      "production",
      "sandbox",
    ]);
    expect(mocks.upsertStrategy).toHaveBeenCalledTimes(2);
    for (const environment of ["production", "sandbox"]) {
      expect(mocks.upsertStrategy).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "ondo",
          providerReference: deployment.usdyMint,
          shareMint: deployment.usdyMint,
          sourceKind: "rwa",
          hostCluster: "mainnet-beta",
          status: "active",
          environment,
        })
      );
    }
  });

  it("skips without syncing while a live claim holds the slot", async () => {
    const listStrategies = vi.fn(async () => [makeSnapshot("vault-a")]);
    installProviders({ upshift: makeProvider("upshift", listStrategies) });
    mocks.get.mockResolvedValue(`${Date.now() + 60_000}:11111111-2222-3333-4444-555555555555`);

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("skipped");
    expect(listStrategies).not.toHaveBeenCalled();
    expect(mocks.compareAndSet).not.toHaveBeenCalled();
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("takes over an expired claim atomically on its exact stale value", async () => {
    const stale = `${Date.now() - 1_000}:11111111-2222-3333-4444-555555555555`;
    mocks.get.mockResolvedValue(stale);
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [])
      ),
    });

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("synced");
    expect(mocks.compareAndSet).toHaveBeenCalledExactlyOnceWith(
      SLOT_KEY,
      stale,
      expect.stringMatching(TOKEN_PATTERN)
    );
  });

  it("treats a pre-token legacy value as expired and takes it over", async () => {
    // Older builds claimed via INCR, leaving "1" behind; it must never wedge
    // the slot.
    mocks.get.mockResolvedValue("1");
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [])
      ),
    });

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("synced");
    expect(mocks.compareAndSet).toHaveBeenCalledExactlyOnceWith(
      SLOT_KEY,
      "1",
      expect.stringMatching(TOKEN_PATTERN)
    );
  });

  it("skips when a racing tick wins the same claim transition", async () => {
    const listStrategies = vi.fn(async () => [makeSnapshot("vault-a")]);
    installProviders({ upshift: makeProvider("upshift", listStrategies) });
    mocks.compareAndSet.mockResolvedValue(false);

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("skipped");
    expect(listStrategies).not.toHaveBeenCalled();
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("releases only its own claim token when the sync fails, and rethrows", async () => {
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [])
      ),
    });
    vi.mocked(createEarnRepository).mockImplementation(() => {
      throw new Error("database unreachable");
    });

    await expect(runEarnCatalogueSyncIfDue(env)).rejects.toThrow("database unreachable");

    // compareAndDelete carries this execution's exact token, so the release
    // is an atomic owner check server-side — a newer tick's takeover cannot
    // be cancelled from here, and a still-owned slot is freed for the next
    // five-minute tick to retry.
    const token = mocks.compareAndSet.mock.calls[0][2] as string;
    expect(mocks.compareAndDelete).toHaveBeenCalledExactlyOnceWith(SLOT_KEY, token);
  });

  it("fails a sync that exceeds its deadline and keeps the slot claimed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const slot = useStatefulSlot();
    holdProviderCatalogue();

    await runPastDeadline();

    expect(slot.value()).toMatch(TOKEN_PATTERN);
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("releases the slot when the sync abandoned at its deadline later rejects", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const slot = useStatefulSlot();
    const { catalogue } = holdProviderCatalogue();
    vi.spyOn(vendorCalls, "logVendorCallFailure").mockImplementation(() => {
      throw new Error("telemetry pipeline down");
    });

    await runPastDeadline();
    catalogue.reject(new Error("provider API down"));
    await drainMicrotasks();

    expect(slot.value()).toBeNull();
  });

  it("keeps the slot claimed when the sync abandoned at its deadline later completes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const slot = useStatefulSlot();
    const { catalogue } = holdProviderCatalogue();

    await runPastDeadline();
    const claim = slot.value();
    catalogue.resolve([makeSnapshot("vault-a")]);
    await drainMicrotasks();

    expect(mocks.upsertStrategy).toHaveBeenCalledTimes(2);
    expect(slot.value()).toBe(claim);
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("skips a run five minutes after the deadline while the abandoned sync is still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    useStatefulSlot();
    const { listStrategies } = holdProviderCatalogue();

    await runPastDeadline();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    await expect(runEarnCatalogueSyncIfDue(env)).resolves.toBe("skipped");
    expect(listStrategies).toHaveBeenCalledOnce();
  });

  it("never lets a slot-release failure mask the sync error", async () => {
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [])
      ),
    });
    vi.mocked(createEarnRepository).mockImplementation(() => {
      throw new Error("database unreachable");
    });
    mocks.compareAndDelete.mockRejectedValue(new Error("redis gone too"));

    await expect(runEarnCatalogueSyncIfDue(env)).rejects.toThrow("database unreachable");
  });

  it("logs whether the definition's run synced or skipped", async () => {
    installProviders({});

    await earnCatalogueSyncCron.run(env);
    mocks.get.mockResolvedValue(`${Date.now() + 60_000}:11111111-2222-3333-4444-555555555555`);
    await earnCatalogueSyncCron.run(env);

    expect(mocks.logEvent.mock.calls).toEqual([
      ["info", { event: "sdp_earn_catalogue_sync", outcome: "synced" }],
      ["info", { event: "sdp_earn_catalogue_sync", outcome: "skipped" }],
    ]);
  });

  it("degrades per provider: one failing provider never sinks the others' pass", async () => {
    // Two registered providers — the exact shape a future onboarding takes.
    // The failing one is logged and swallowed inside the pass; the healthy
    // one still syncs and the tick still counts as run.
    const failing = vi.fn(async (): Promise<ProviderStrategySnapshot[]> => {
      throw new Error("provider API down");
    });
    const healthy = vi.fn(async () => [makeSnapshot("vault-b")]);
    installProviders({
      veda: makeProvider("veda", failing),
      upshift: makeProvider("upshift", healthy),
    });

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("synced");
    expect(failing).toHaveBeenCalledTimes(2);
    expect(healthy).toHaveBeenCalledTimes(2);
    expect(mocks.upsertStrategy).toHaveBeenCalledTimes(2);
    expect(mocks.upsertStrategy.mock.calls.every(([row]) => row.provider === "upshift")).toBe(true);
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("writes one provider's catalogue while another provider's read is still pending", async () => {
    const held = deferred<ProviderStrategySnapshot[]>();
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(() => held.promise)
      ),
      kamino: makeProvider(
        "kamino",
        vi.fn(async () => [makeSnapshot("kamino-vault")])
      ),
    });

    const run = runEarnCatalogueSyncIfDue(env);
    await drainMicrotasks();

    const written = mocks.upsertStrategy.mock.calls.map(([row]) => [row.provider, row.environment]);
    expect(written).toEqual([
      ["kamino", "production"],
      ["kamino", "sandbox"],
    ]);

    held.resolve([makeSnapshot("upshift-vault")]);
    await expect(run).resolves.toBe("synced");
    expect(mocks.upsertStrategy).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "upshift", providerReference: "upshift-vault" })
    );
  });

  it("releases the slot only after every provider's pass settles when one pass fails early", async () => {
    const held = deferred<ProviderStrategySnapshot[]>();
    installProviders({
      veda: makeProvider(
        "veda",
        vi.fn(async (): Promise<ProviderStrategySnapshot[]> => {
          throw new Error("provider API down");
        })
      ),
      upshift: makeProvider(
        "upshift",
        vi.fn(() => held.promise)
      ),
    });
    const telemetry = vi.spyOn(vendorCalls, "logVendorCallFailure").mockImplementation(() => {
      throw new Error("telemetry pipeline down");
    });
    const slot = useStatefulSlot();

    const run = runEarnCatalogueSyncIfDue(env);
    await drainMicrotasks();

    expect(telemetry).toHaveBeenCalledOnce();
    const claim = slot.value();
    expect(claim).toMatch(TOKEN_PATTERN);
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();

    held.resolve([makeSnapshot("upshift-vault")]);
    await expect(run).rejects.toThrow("telemetry pipeline down");
    expect(mocks.compareAndDelete).toHaveBeenCalledExactlyOnceWith(SLOT_KEY, claim);
    expect(slot.value()).toBeNull();
    expect(mocks.upsertStrategy).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "upshift", providerReference: "upshift-vault" })
    );
  });

  it("deduplicates provider references before each lane's batch upsert", async () => {
    mocks.upsertStrategies.mockImplementation(
      async (inputs: Array<{ providerReference: string }>) => {
        const references = inputs.map(({ providerReference }) => providerReference);
        if (new Set(references).size !== references.length) {
          throw new Error("batch contains duplicate provider references");
        }
        return inputs.length;
      }
    );
    const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
      ctx.environment === "production"
        ? [
            { ...makeSnapshot("mainnet-vault", "mainnet-beta"), name: "Stale mainnet name" },
            { ...makeSnapshot("mainnet-vault", "mainnet-beta"), name: "Current mainnet name" },
          ]
        : [
            { ...makeSnapshot("devnet-vault"), name: "Stale devnet name" },
            { ...makeSnapshot("devnet-vault"), name: "Current devnet name" },
          ]
    );
    installProviders({ upshift: makeProvider("upshift", listStrategies) });

    await expect(runEarnCatalogueSyncIfDue(env)).resolves.toBe("synced");

    expect(mocks.upsertStrategies).toHaveBeenCalledTimes(3);
    expect(mocks.upsertStrategies).toHaveBeenNthCalledWith(1, [
      expect.objectContaining({
        providerReference: "mainnet-vault",
        environment: "production",
        name: "Current mainnet name",
      }),
    ]);
    expect(mocks.upsertStrategies).toHaveBeenNthCalledWith(2, [
      expect.objectContaining({
        providerReference: "devnet-vault",
        environment: "sandbox",
        name: "Current devnet name",
      }),
    ]);
    expect(mocks.upsertStrategies).toHaveBeenNthCalledWith(3, [
      expect.objectContaining({
        providerReference: "mainnet-vault",
        environment: "sandbox",
        name: "Current mainnet name",
      }),
    ]);
    expect(mocks.upsertStrategy).not.toHaveBeenCalled();
  });

  it("treats stub and un-credentialed providers as steady states, not failures", async () => {
    const notImplemented = vi.fn(async (): Promise<ProviderStrategySnapshot[]> => {
      throw new SdpEarnError("NOT_IMPLEMENTED");
    });
    const notConfigured = vi.fn(async (): Promise<ProviderStrategySnapshot[]> => {
      throw new SdpEarnError("PROVIDER_NOT_CONFIGURED");
    });
    installProviders({
      upshift: makeProvider("upshift", notImplemented),
      perena: makeProvider("perena", notConfigured),
    });

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("synced");
    expect(mocks.upsertStrategy).not.toHaveBeenCalled();
    // A steady state is still a reliable ANSWER: with no production catalogue,
    // the mirror sub-shelf converges to empty (an authorized empty keep set),
    // while the own lanes write and deprecate nothing.
    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledTimes(2);
    for (const provider of ["perena", "upshift"]) {
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider,
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: [],
        allowEmptyKeepSet: true,
      });
    }
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  it("mirrors the mainnet shelf into sandbox on a devnet-only deployment, writing no production lane", async () => {
    const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
      ctx.environment === "production"
        ? [makeSnapshot("mainnet-vault", "mainnet-beta")]
        : [makeSnapshot("devnet-vault", "devnet")]
    );
    installProviders({ kamino: makeProvider("kamino", listStrategies) });

    const outcome = await runEarnCatalogueSyncIfDue({
      ...env,
      SDP_ALLOW_PRODUCTION_PROJECTS: "false",
    });

    expect(outcome).toBe("synced");
    expect(listStrategies.mock.calls.map(([ctx]) => ctx.environment)).toEqual([
      "production",
      "sandbox",
    ]);
    const written = [...mocks.upsertStrategy.mock.calls, ...mocks.upsertStrategies.mock.calls]
      .flat(2)
      .map((row: { environment: string }) => row.environment);
    expect(written).not.toContain("production");
    expect(mocks.upsertStrategy).toHaveBeenCalledWith(
      expect.objectContaining({
        providerReference: "mainnet-vault",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
      })
    );
    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
      provider: "kamino",
      environment: "sandbox",
      hostCluster: "mainnet-beta",
      listedProviderReferences: ["mainnet-vault"],
      allowEmptyKeepSet: true,
    });
    expect(mocks.deprecateUnlistedStrategies).not.toHaveBeenCalledWith(
      expect.objectContaining({ environment: "production" })
    );
  });

  it("reads the mainnet shelf with no provider credential only where production is refused", async () => {
    const credentials = {
      WISDOMTREE_API_KEY: "production-credential",
      WISDOMTREE_SANDBOX_API_KEY: "sandbox-credential",
      WISDOMTREE_DATASPAN_API_KEY: "fund-data-credential",
    };
    const listed = () =>
      vi.fn(async (_ctx: EarnRuntimeContext): Promise<ProviderStrategySnapshot[]> => []);
    const envOf = (listStrategies: ReturnType<typeof listed>, environment: string) =>
      listStrategies.mock.calls.find(([ctx]) => ctx.environment === environment)?.[0].env;

    const devnetOnly = listed();
    installProviders({ wisdomtree: makeProvider("wisdomtree", devnetOnly) });
    await runEarnCatalogueSyncIfDue({
      ...env,
      ...credentials,
      SDP_ALLOW_PRODUCTION_PROJECTS: "false",
    });
    expect(envOf(devnetOnly, "production")).toBeDefined();
    expect(envOf(devnetOnly, "production")?.WISDOMTREE_API_KEY).toBeUndefined();
    expect(envOf(devnetOnly, "production")?.WISDOMTREE_DATASPAN_API_KEY).toBeUndefined();
    expect(envOf(devnetOnly, "sandbox")?.WISDOMTREE_SANDBOX_API_KEY).toBe("sandbox-credential");

    vi.clearAllMocks();
    const both = listed();
    installProviders({ wisdomtree: makeProvider("wisdomtree", both) });
    await runEarnCatalogueSyncIfDue({ ...env, ...credentials });
    expect(envOf(both, "production")?.WISDOMTREE_API_KEY).toBe("production-credential");
    expect(envOf(both, "production")?.WISDOMTREE_DATASPAN_API_KEY).toBe("fund-data-credential");
  });

  it("converges the devnet-only mirror to empty when the mainnet read has no RPC pool", async () => {
    const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) => {
      if (ctx.environment === "production") throw new SdpEarnError("PROVIDER_NOT_CONFIGURED");
      return [makeSnapshot("devnet-vault", "devnet")];
    });
    installProviders({ veda: makeProvider("veda", listStrategies) });

    expect(
      await runEarnCatalogueSyncIfDue({ ...env, SDP_ALLOW_PRODUCTION_PROJECTS: "false" })
    ).toBe("synced");

    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
      provider: "veda",
      environment: "sandbox",
      hostCluster: "mainnet-beta",
      listedProviderReferences: [],
      allowEmptyKeepSet: true,
    });
  });

  it("reads and writes no sandbox shelf on a deployment that serves mainnet only", async () => {
    const listStrategies = vi.fn(async (ctx: { environment: string }) => [
      makeSnapshot(`vault-${ctx.environment}`),
    ]);
    installProviders({ upshift: makeProvider("upshift", listStrategies) });

    const outcome = await runEarnCatalogueSyncIfDue({
      ...env,
      SDP_ALLOW_SANDBOX_PROJECTS: "false",
    });

    expect(outcome).toBe("synced");
    expect(listStrategies.mock.calls.map(([ctx]) => ctx.environment)).toEqual(["production"]);
    const written = mocks.upsertStrategies.mock.calls
      .flat(2)
      .map((row: { environment: string }) => row.environment);
    expect(written).toContain("production");
    expect(written).not.toContain("sandbox");
  });

  it("deprecates rows the provider no longer lists, per provider, environment and lane", async () => {
    // The keep set is what the provider still lists; the repository decides
    // what that leaves behind. This is what makes a tightened catalogue gate
    // reach rows ALREADY stored. Production's delist is environment-wide (its
    // own fetch is the total truth there); a non-production own lane is scoped
    // to the environment's cluster so it can never reach the mirrored shelf.
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [
          makeSnapshot("kamino-allez-usdc"),
          makeSnapshot("kamino-steakhouse-usdc"),
        ])
      ),
    });
    mocks.deprecateUnlistedStrategies.mockResolvedValue(["morpho-gauntlet-usdc", "aave-v3-usdc"]);

    const outcome = await runEarnCatalogueSyncIfDue(env);

    expect(outcome).toBe("synced");
    // Three lanes: production environment-wide, sandbox's own devnet sub-shelf,
    // and the sandbox mirror converging to empty (production listed no mainnet
    // rows this pass: a reliable answer, so the empty keep set is authorized).
    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledTimes(3);
    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
      provider: "upshift",
      environment: "production",
      hostCluster: undefined,
      listedProviderReferences: ["kamino-allez-usdc", "kamino-steakhouse-usdc"],
    });
    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
      provider: "upshift",
      environment: "sandbox",
      hostCluster: "devnet",
      listedProviderReferences: ["kamino-allez-usdc", "kamino-steakhouse-usdc"],
    });
    expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
      provider: "upshift",
      environment: "sandbox",
      hostCluster: "mainnet-beta",
      listedProviderReferences: [],
      allowEmptyKeepSet: true,
    });
  });

  it("never deprecates an OWN shelf off an empty catalogue or a partial write pass", async () => {
    // Both are cases where the pass cannot prove what the provider lists, so a
    // fundable shelf must never be torn down on the strength of them. Only the
    // browse-only mirror sub-shelf converges on an authorized empty keep set.
    const isMirrorConvergence = (call: unknown[]) =>
      (call[0] as { hostCluster?: string; allowEmptyKeepSet?: true }).hostCluster ===
        "mainnet-beta" && (call[0] as { allowEmptyKeepSet?: true }).allowEmptyKeepSet === true;

    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [])
      ),
    });
    expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
    expect(mocks.deprecateUnlistedStrategies.mock.calls.every(isMirrorConvergence)).toBe(true);

    mocks.deprecateUnlistedStrategies.mockClear();
    mocks.get.mockResolvedValue(null);
    mocks.compareAndSet.mockResolvedValue(true);
    mocks.upsertStrategy.mockRejectedValue(new Error("write conflict"));
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [makeSnapshot("kamino-allez-usdc")])
      ),
    });

    expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
    expect(mocks.deprecateUnlistedStrategies.mock.calls.every(isMirrorConvergence)).toBe(true);
  });

  it("keeps a deprecation failure inside the provider's pass", async () => {
    // Same degradation contract as upsert: the catalogue stays stale for an
    // hour, the tick still counts as run, and the slot is not released.
    installProviders({
      upshift: makeProvider(
        "upshift",
        vi.fn(async () => [makeSnapshot("kamino-allez-usdc")])
      ),
    });
    mocks.deprecateUnlistedStrategies.mockRejectedValue(new Error("deadlock detected"));

    expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
    expect(mocks.upsertStrategy).toHaveBeenCalledTimes(2);
    expect(mocks.compareAndDelete).not.toHaveBeenCalled();
  });

  describe("the mainnet mirror (PRO-1742)", () => {
    it("mirrors production's accepted mainnet shelf into sandbox beside sandbox's own rows", async () => {
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
        ctx.environment === "production"
          ? [makeSnapshot("mainnet-vault", "mainnet-beta")]
          : [makeSnapshot("devnet-vault", "devnet")]
      );
      installProviders({ kamino: makeProvider("kamino", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      // The mirror is a second WRITE, never a second read: one fetch per data
      // source, production first because it doubles as the mirror source.
      expect(listStrategies.mock.calls.map(([ctx]) => ctx.environment)).toEqual([
        "production",
        "sandbox",
      ]);

      // Three writes: production's own row, sandbox's own row, and the
      // mirrored mainnet row — cluster taken from the snapshot, never the
      // target environment.
      expect(mocks.upsertStrategy).toHaveBeenCalledTimes(3);
      expect(mocks.upsertStrategy).toHaveBeenCalledWith(
        expect.objectContaining({
          providerReference: "mainnet-vault",
          environment: "production",
          hostCluster: "mainnet-beta",
        })
      );
      expect(mocks.upsertStrategy).toHaveBeenCalledWith(
        expect.objectContaining({
          providerReference: "devnet-vault",
          environment: "sandbox",
          hostCluster: "devnet",
        })
      );
      expect(mocks.upsertStrategy).toHaveBeenCalledWith(
        expect.objectContaining({
          providerReference: "mainnet-vault",
          environment: "sandbox",
          hostCluster: "mainnet-beta",
        })
      );

      // Each lane delists only the sub-shelf it is the truth for, so the next
      // pass over unchanged catalogues deprecates nothing: the devnet keep set
      // cannot reach the mirrored mainnet rows and vice versa.
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledTimes(3);
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "kamino",
        environment: "production",
        hostCluster: undefined,
        listedProviderReferences: ["mainnet-vault"],
      });
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "kamino",
        environment: "sandbox",
        hostCluster: "devnet",
        listedProviderReferences: ["devnet-vault"],
      });
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "kamino",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: ["mainnet-vault"],
        allowEmptyKeepSet: true,
      });
    });

    it("skips only the mirror lane when the production fetch fails; the devnet shelf keeps converging", async () => {
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) => {
        if (ctx.environment === "production") {
          throw new Error("mainnet API down");
        }
        return [makeSnapshot("devnet-vault", "devnet")];
      });
      installProviders({ kamino: makeProvider("kamino", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      // Sandbox's own lane is untouched by the mirror-source failure…
      expect(mocks.upsertStrategy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerReference: "devnet-vault", environment: "sandbox" })
      );
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledExactlyOnceWith({
        provider: "kamino",
        environment: "sandbox",
        hostCluster: "devnet",
        listedProviderReferences: ["devnet-vault"],
      });
      // …and the mirrored mainnet shelf goes stale rather than getting torn
      // down by a keep set nobody could prove this pass.
    });

    it("converges the mirror to empty when production reliably has no catalogue", async () => {
      // The orphaned-mirror shape: production credentials absent (or revoked
      // after rows were mirrored) is a steady-state ANSWER, not an outage, so
      // previously mirrored mainnet rows get a delist path instead of being
      // served forever as a catalogue production no longer vouches for.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) => {
        if (ctx.environment === "production") {
          throw new SdpEarnError("PROVIDER_NOT_CONFIGURED");
        }
        return [makeSnapshot("devnet-vault", "devnet")];
      });
      installProviders({ upshift: makeProvider("upshift", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
      expect(mocks.upsertStrategy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerReference: "devnet-vault", environment: "sandbox" })
      );
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledTimes(2);
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "upshift",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: [],
        allowEmptyKeepSet: true,
      });
    });

    it("converges the mirror to empty on a reliably EMPTY production mainnet shelf", async () => {
      // Production answered, and its accepted mainnet shelf is simply empty:
      // a real all-gone delisting the mirror must follow, not an unreliable
      // pass to warn about every hour while stale rows stay active forever.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
        ctx.environment === "production" ? [] : [makeSnapshot("devnet-vault", "devnet")]
      );
      installProviders({ kamino: makeProvider("kamino", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "kamino",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: [],
        allowEmptyKeepSet: true,
      });
    });

    it("mirrors a mainnet-only provider whose own-environment source is a steady-state skip", async () => {
      // The provider class the mirror exists for: nothing to catalogue in
      // sandbox (PROVIDER_NOT_CONFIGURED there is a reliable "no own shelf",
      // not an outage), so the mirror proceeds with an empty own reference set
      // instead of never materializing.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) => {
        if (ctx.environment === "production") {
          return [makeSnapshot("mainnet-vault", "mainnet-beta")];
        }
        throw new SdpEarnError("PROVIDER_NOT_CONFIGURED");
      });
      installProviders({ veda: makeProvider("veda", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
      expect(mocks.upsertStrategy).toHaveBeenCalledWith(
        expect.objectContaining({
          providerReference: "mainnet-vault",
          environment: "sandbox",
          hostCluster: "mainnet-beta",
        })
      );
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "veda",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: ["mainnet-vault"],
        allowEmptyKeepSet: true,
      });
      // The own lane wrote and delisted nothing: there is no own shelf.
      expect(mocks.upsertStrategy).not.toHaveBeenCalledWith(
        expect.objectContaining({ environment: "sandbox", hostCluster: "devnet" })
      );
      expect(mocks.deprecateUnlistedStrategies).not.toHaveBeenCalledWith(
        expect.objectContaining({ hostCluster: "devnet" })
      );
    });

    it("keeps both sandbox lanes skipped on a TRANSIENT own-fetch failure", async () => {
      // An outage is not an answer: the mirror needs the fresh own reference
      // set (collision rule), so it goes stale alongside the own shelf rather
      // than risking a wrong write or deprecation.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) => {
        if (ctx.environment === "production") {
          return [makeSnapshot("mainnet-vault", "mainnet-beta")];
        }
        throw new Error("devnet RPC down");
      });
      installProviders({ kamino: makeProvider("kamino", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");
      // Production's own lane still converges…
      expect(mocks.upsertStrategy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerReference: "mainnet-vault", environment: "production" })
      );
      // …and nothing touches sandbox at all this pass.
      expect(mocks.deprecateUnlistedStrategies).not.toHaveBeenCalledWith(
        expect.objectContaining({ environment: "sandbox" })
      );
    });

    it("never writes a mirror row whose reference collides with the environment's own shelf, but keeps it delisted-proof", async () => {
      // The upsert key is (provider, reference, environment) with no cluster:
      // a shared reference would flip one row between clusters every pass, so
      // the environment's own (fundable) row wins the WRITE. The reference
      // still rides in the mirror's keep set — production lists it, so the
      // mirror delist must not treat it as delisted.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
        ctx.environment === "production"
          ? [
              makeSnapshot("shared-ref", "mainnet-beta"),
              makeSnapshot("mainnet-only", "mainnet-beta"),
            ]
          : [makeSnapshot("shared-ref", "devnet")]
      );
      installProviders({ upshift: makeProvider("upshift", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      expect(mocks.upsertStrategy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          environment: "sandbox",
          providerReference: "shared-ref",
          hostCluster: "mainnet-beta",
        })
      );
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "upshift",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: ["shared-ref", "mainnet-only"],
        allowEmptyKeepSet: true,
      });
    });

    it("cannot turn a failed own-lane write into a mirror delisting of a collided reference", async () => {
      // The review-flagged corner: a previously mirrored mainnet row whose
      // reference newly appears on the own shelf, in the same pass where that
      // own upsert transiently FAILS. The stored row is then still
      // mainnet-beta, so the mirror delist would deprecate it off a keep set that
      // dropped the reference as a collision — absent from both shelves until
      // a later pass. The collided reference riding in the mirror keep set is
      // what closes that.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
        ctx.environment === "production"
          ? [makeSnapshot("shared-ref", "mainnet-beta")]
          : [makeSnapshot("shared-ref", "devnet")]
      );
      installProviders({ upshift: makeProvider("upshift", listStrategies) });
      mocks.upsertStrategy.mockImplementation(async (input: { hostCluster: string }) => {
        if (input.hostCluster === "devnet") {
          throw new Error("write conflict");
        }
        return undefined;
      });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      // The own lane skipped its delist (upsertFailed) as ever, and the mirror
      // delist ran with the collided reference protected in its keep set.
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledTimes(2);
      expect(mocks.deprecateUnlistedStrategies).toHaveBeenCalledWith({
        provider: "upshift",
        environment: "sandbox",
        hostCluster: "mainnet-beta",
        listedProviderReferences: ["shared-ref"],
        allowEmptyKeepSet: true,
      });
      expect(mocks.deprecateUnlistedStrategies).not.toHaveBeenCalledWith(
        expect.objectContaining({ hostCluster: "devnet" })
      );
    });

    it("drops an own-fetch snapshot on a foreign cluster — the mirror lane owns mainnet rows here", async () => {
      // Successor of the old refusal guard: a provider whose non-production
      // source starts reporting mainnet instruments is drift, not a shelf.
      const listStrategies = vi.fn(async (ctx: EarnRuntimeContext) =>
        ctx.environment === "production"
          ? []
          : [makeSnapshot("rogue-mainnet", "mainnet-beta"), makeSnapshot("devnet-vault", "devnet")]
      );
      installProviders({ upshift: makeProvider("upshift", listStrategies) });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      expect(mocks.upsertStrategy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerReference: "devnet-vault", environment: "sandbox" })
      );
      expect(mocks.upsertStrategy).not.toHaveBeenCalledWith(
        expect.objectContaining({ providerReference: "rogue-mainnet" })
      );
    });
  });

  describe("figure anomalies (PRO-1867, EARN-010)", () => {
    const storedFigure = (
      provider_reference: string,
      current_apy: string | null,
      host_cluster: "devnet" | "mainnet-beta" = "devnet",
      tvl_usd: number | null = null
    ) => ({ provider_reference, host_cluster, status: "active", current_apy, tvl_usd });

    it("emits a figure anomaly on a 10x APY jump against the stored row, and still writes it", async () => {
      // The sync is a mirror of the provider, not a judge of it: the write
      // lands, and the event is what gets a human to look at it. Only sandbox
      // holds a stored row, so production's empty read is a new shelf, not a
      // vanished one.
      mocks.listStrategyFigures.mockImplementation(async ({ environment }) =>
        environment === "sandbox" ? [storedFigure("vault-a", "0.05")] : []
      );
      installProviders({
        upshift: makeProvider("upshift", async (ctx: EarnRuntimeContext) =>
          ctx.environment === "production"
            ? []
            : [{ ...makeSnapshot("vault-a"), currentApy: "0.5" }]
        ),
      });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      expect(mocks.logEvent).toHaveBeenCalledExactlyOnceWith("warn", {
        event: "sdp_api_earn_catalogue_figure_anomaly",
        source: "catalogue_sync",
        provider: "upshift",
        environment: "sandbox",
        provider_reference: "vault-a",
        host_cluster: "devnet",
        metric: "apy",
        reason: "jump",
        previous: 0.05,
        current: 0.5,
        ratio: 10,
      });
      expect(mocks.upsertStrategy).toHaveBeenCalledWith(
        expect.objectContaining({ providerReference: "vault-a", currentApy: "0.5" })
      );
    });

    it("diffs each lane against its own sub-shelf, so the mirror never judges devnet rows", async () => {
      // Sandbox stores a devnet row and a mirrored mainnet row under different
      // references; production stores nothing yet. Only the mirror lane's
      // incoming figure moves.
      mocks.listStrategyFigures.mockImplementation(async ({ environment }) =>
        environment === "sandbox"
          ? [
              storedFigure("devnet-vault", "0.05", "devnet"),
              storedFigure("mainnet-vault", "0.04", "mainnet-beta"),
            ]
          : []
      );
      installProviders({
        upshift: makeProvider("upshift", async (ctx: EarnRuntimeContext) =>
          ctx.environment === "production"
            ? [{ ...makeSnapshot("mainnet-vault", "mainnet-beta"), currentApy: "0.4" }]
            : [{ ...makeSnapshot("devnet-vault"), currentApy: "0.05" }]
        ),
      });

      await runEarnCatalogueSyncIfDue(env);

      // Production has no stored rows in this fixture (new row, exempt); the
      // sandbox mirror lane does, and reports the jump there once.
      const anomalies = mocks.logEvent.mock.calls.filter(
        ([, payload]) => payload.event === "sdp_api_earn_catalogue_figure_anomaly"
      );
      expect(anomalies).toHaveLength(1);
      expect(anomalies[0]?.[1]).toMatchObject({
        environment: "sandbox",
        provider_reference: "mainnet-vault",
        host_cluster: "mainnet-beta",
        ratio: 10,
      });
    });

    it("reports a fundable shelf the provider reliably stopped listing, and does not delist it", async () => {
      mocks.listStrategyFigures.mockResolvedValue([
        storedFigure("vault-a", "0.05"),
        storedFigure("vault-b", "0.06"),
      ]);
      installProviders({
        upshift: makeProvider(
          "upshift",
          vi.fn(async () => [])
        ),
      });

      await runEarnCatalogueSyncIfDue(env);

      // Production's own lane (environment-wide) and sandbox's own devnet lane
      // both held rows and both received an empty list.
      expect(mocks.logEvent).toHaveBeenCalledWith("error", {
        event: "sdp_api_earn_catalogue_shelf_disappeared",
        source: "catalogue_sync",
        provider: "upshift",
        environment: "production",
        delist_scope: "environment",
        previous_count: 2,
        will_delist: false,
      });
      expect(mocks.logEvent).toHaveBeenCalledWith(
        "error",
        expect.objectContaining({
          environment: "sandbox",
          delist_scope: "devnet",
          will_delist: false,
        })
      );
      // The own-shelf refusal to delist on an empty read is untouched.
      expect(mocks.deprecateUnlistedStrategies).not.toHaveBeenCalledWith(
        expect.objectContaining({ hostCluster: "devnet" })
      );
    });

    it("stays quiet on an empty stored shelf and never lets a figure read failure sink the pass", async () => {
      mocks.listStrategyFigures.mockRejectedValue(new Error("figures table unreadable"));
      installProviders({
        upshift: makeProvider(
          "upshift",
          vi.fn(async () => [makeSnapshot("v")])
        ),
      });

      expect(await runEarnCatalogueSyncIfDue(env)).toBe("synced");

      expect(mocks.logEvent).not.toHaveBeenCalled();
      expect(mocks.upsertStrategy).toHaveBeenCalled();
    });
  });
});
