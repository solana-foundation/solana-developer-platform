import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import type { UpsertEarnStrategyInput } from "./earn.repository";
import { createPostgresEarnRepository } from "./earn.repository.postgres";
import { createEarnCompositionsRepository } from "./earn-compositions.repository";

const snapshot: EarnCachedVaultComposition = {
  asOf: "2026-01-01T00:00:00.000Z",
  fetchedAt: "2026-01-01T00:00:01.000Z",
  allocations: [{ reserve: "reserve-a", marketName: "Main market", actualPct: "90" }],
  unallocated: { pct: "10" },
};

describe("Earn composition database cache", () => {
  const db = getDb(env);
  const repo = createEarnCompositionsRepository(db);
  const strategies = createPostgresEarnRepository(db);

  beforeAll(async () => {
    await seedTestDatabase(env);
  });
  beforeEach(async () => {
    await db.prepare("DELETE FROM earn_vault_compositions").run();
    await db.prepare("DELETE FROM earn_movements").run();
    await db.prepare("DELETE FROM earn_positions").run();
    await db.prepare("DELETE FROM earn_strategies").run();
  });

  async function seed(overrides: Partial<UpsertEarnStrategyInput> = {}) {
    const row = await strategies.upsertStrategy({
      observedAt: new Date().toISOString(),
      provider: "kamino",
      providerReference: "vault-a",
      name: "Vault A",
      sourceKind: "defi",
      underlyingSource: "kamino",
      depositMints: [],
      shareMint: null,
      apyType: "variable",
      currentApy: "0.04",
      liquidityTerm: "instant",
      redemptionDelayDays: null,
      riskMetadata: {},
      status: "active",
      hostCluster: "mainnet-beta",
      environment: "production",
      ...overrides,
    });
    if (!row) throw new Error("Expected strategy fixture");
    return row;
  }

  it("claims once across replicas and mirrored catalogues, then serves the same snapshot", async () => {
    const production = await seed();
    const mirror = await seed({ environment: "sandbox" });
    const claims = (
      await Promise.all([
        repo.claim("kamino", SDP_ENVIRONMENTS, ["mainnet-beta"]),
        repo.claim("kamino", SDP_ENVIRONMENTS, ["mainnet-beta"]),
      ])
    ).flat();
    expect(claims).toHaveLength(1);
    const claim = claims[0];
    if (!claim) throw new Error("Missing claim");
    await repo.save("kamino", claim, snapshot);
    expect(await repo.claim("kamino", ["production"], ["mainnet-beta"])).toEqual([]);
    expect(await repo.read([production, mirror])).toEqual(
      new Map([
        [production.id, snapshot],
        [mirror.id, snapshot],
      ])
    );
    // An hourly catalogue upsert must not erase or re-date the composition.
    await seed({ riskMetadata: { holders: 42 } });
    expect((await repo.read([production])).get(production.id)).toEqual(snapshot);
  });

  it("locks in cache-key order when a global claim overlaps a single environment", async () => {
    const shared = Array.from({ length: 50 }, (_, i) => `vault-${String(i).padStart(2, "0")}`);
    for (const providerReference of shared) {
      await seed({ providerReference });
      await seed({ providerReference, environment: "sandbox" });
    }
    // The first eight keys are stale, so candidate selection puts them last.
    await db.execute(
      `INSERT INTO earn_vault_compositions (provider, provider_reference, host_cluster, last_attempt_slot)
       SELECT provider, provider_reference, host_cluster, 0 FROM earn_strategies
       WHERE environment = 'production' AND provider_reference < 'vault-08'`
    );
    await seed({ providerReference: "production-only" });
    await seed({ providerReference: "sandbox-only", environment: "sandbox" });

    const batches = await Promise.all([
      repo.claim("kamino", SDP_ENVIRONMENTS, ["mainnet-beta"]),
      repo.claim("kamino", ["sandbox"], ["mainnet-beta"]),
    ]);
    const keys = batches.map((batch) => batch.map((claim) => claim.provider_reference));
    for (const batch of keys) expect(batch).toEqual([...batch].sort());
    expect(keys.flat().sort()).toEqual(["production-only", "sandbox-only", ...shared]);
  });

  it("limits claims to the requested environment, supported cluster and admitted strategies", async () => {
    await seed({ environment: "sandbox" });
    await seed({ providerReference: "devnet", hostCluster: "devnet" });
    await seed({ providerReference: "retired", status: "deprecated" });
    expect(await repo.claim("kamino", ["production"], ["mainnet-beta"])).toEqual([]);
    expect(await repo.claim("veda", ["sandbox"], ["mainnet-beta"])).toEqual([]);
    expect(await repo.claim("kamino", ["sandbox"], ["mainnet-beta"])).toHaveLength(1);
  });

  it("counts mirrors once before the limit and rotates the oldest attempts first", async () => {
    const references = Array.from({ length: 105 }, (_, i) => `vault-${String(i).padStart(3, "0")}`);
    for (const providerReference of references) {
      await seed({ providerReference });
      await seed({ providerReference, environment: "sandbox" });
    }
    const first = await repo.claim("kamino", SDP_ENVIRONMENTS, ["mainnet-beta"]);
    expect(first).toHaveLength(100);
    // Simulate the next refresh slot: the claimed hundred become stale again,
    // the last five have never been attempted.
    await db
      .prepare("UPDATE earn_vault_compositions SET last_attempt_slot = last_attempt_slot - 1")
      .run();
    const second = await repo.claim("kamino", SDP_ENVIRONMENTS, ["mainnet-beta"]);
    const alreadyClaimed = new Set(first.map((claim) => claim.provider_reference));
    const missing = references.filter((reference) => !alreadyClaimed.has(reference));
    // Never-attempted vaults come ahead of re-claims, so the unclaimed tail
    // drains instead of starving behind the same first hundred addresses.
    expect(second).toHaveLength(100);
    expect(second.map((claim) => claim.provider_reference)).toEqual(
      expect.arrayContaining(missing)
    );
    const covered = new Set([
      ...alreadyClaimed,
      ...second.map((claim) => claim.provider_reference),
    ]);
    expect(covered).toEqual(new Set(references));
  });

  it("retains old timestamps after a failed attempt and fences a late writer from an earlier slot", async () => {
    const strategy = await seed();
    const [first] = await repo.claim("kamino", ["production"], ["mainnet-beta"]);
    if (!first) throw new Error("Missing first claim");
    await repo.save("kamino", first, snapshot);
    await db
      .prepare("UPDATE earn_vault_compositions SET last_attempt_slot = last_attempt_slot - 1")
      .run();
    const [retry] = await repo.claim("kamino", ["production"], ["mainnet-beta"]);
    if (!retry) throw new Error("Missing retry claim");
    // No save is made on failure: the snapshot and its source age stay intact.
    expect((await repo.read([strategy])).get(strategy.id)).toEqual(snapshot);
    await repo.save(
      "kamino",
      { ...first, last_attempt_slot: first.last_attempt_slot - 1 },
      { ...snapshot, asOf: "2026-01-02T00:00:00.000Z" }
    );
    expect((await repo.read([strategy])).get(strategy.id)).toEqual(snapshot);
    await repo.save("kamino", retry, { ...snapshot, asOf: "2025-12-31T00:00:00.000Z" });
    expect((await repo.read([strategy])).get(strategy.id)).toEqual(snapshot);
  });

  it("never overlays a mainnet snapshot onto the same reference on devnet or another provider", async () => {
    const mainnet = await seed();
    const devnet = await seed({ environment: "sandbox", hostCluster: "devnet" });
    const other = await seed({ provider: "veda" });
    const [claim] = await repo.claim("kamino", SDP_ENVIRONMENTS, ["mainnet-beta"]);
    if (!claim) throw new Error("Missing claim");
    await repo.save("kamino", claim, snapshot);
    expect(await repo.read([mainnet, devnet, other])).toEqual(new Map([[mainnet.id, snapshot]]));
  });
});
