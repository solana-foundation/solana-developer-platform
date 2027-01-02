import type { EarnVaultPositionSnapshot } from "@sdp/earn/types";
import { currentMinimumRpcSlot, observeRpcRead } from "@sdp/rpc/read-context";
import type { EarnDiscoveryResponse, EarnPositionsResponse } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { getDb } from "@/db/client";
import type { UpsertEarnStrategyInput } from "@/db/repositories/earn.repository";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import { createEarnCompositionsRepository } from "@/db/repositories/earn-compositions.repository";
import * as movements from "@/db/repositories/earn-movements.repository";
import {
  claimDiscoveredStrategyPosition,
  createPostgresEarnMovementsRepository,
  generateEarnMovementId,
  generateEarnPositionId,
} from "@/db/repositories/earn-movements.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { app } from "@/index";
import { encodeKeysetCursor } from "@/lib/keyset-cursor";
import {
  earnCustomersResponseSchema,
  earnDiscoveryResponseSchema,
  earnPositionsResponseSchema,
} from "@/openapi/schemas/earn-core";
import { earnJurisdictionRulesFor } from "@/routes/earn/handlers/jurisdictions";
import * as moneyEvents from "@/runtime/money-path-events";
import {
  projectEarnOperation,
  projectEarnOperations,
} from "@/services/earn/strategy-operations.service";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { clerkHeaders } from "@/test/helpers/clerk";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import {
  type EarnAuthzTenant,
  type EarnTestApiKey,
  seedEarnApiKey,
  seedEarnAuthzTenant,
  seedEarnCustomerPosition,
  seedEarnCustomerWatch,
} from "@/test/helpers/earn";
import { admitToTestEarnShelf, resetTestEarnShelf } from "@/test/helpers/earn-shelf";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import {
  encodeDiscoveredEarnPositionLocator,
  parseDiscoveredEarnPositionLocator,
} from "./discovered-position";
import {
  earnDashboardDiscoveryQuerySchema,
  earnDiscoveryQuerySchema,
  earnPositionsQuerySchema,
} from "./read-schemas";

// Seeded rows stand in for confirmed figures: the metrics refresh coverage
// policy is swapped out so a covered row is not inserted awaiting_metrics.
vi.mock("@/services/earn/strategy-figure-freshness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/earn/strategy-figure-freshness")>()),
  isCoveredByMetricsRefresh: vi.fn(() => false),
}));

const { readVaultPositions } = vi.hoisted(() => ({ readVaultPositions: vi.fn() }));
vi.mock("@/services/earn/execution-registry", async (original) => ({
  ...(await original<typeof import("@/services/earn/execution-registry")>()),
  resolveVaultDirectClient: () => ({ readVaultPositions }),
}));

// A writable test shelf, so discovery is tested without today's picks: a seeded
// row is on the shelf only after `admitToTestEarnShelf`.
vi.mock("@sdp/types/earn-shelf", async (original) => {
  const { withTestEarnShelf } = await import("@/test/helpers/earn-shelf");
  return withTestEarnShelf(await original<typeof import("@sdp/types/earn-shelf")>());
});

const rpc = installClusterRpcStub();

const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const TOKEN = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const SHARE = SOL_MINT;
let tenant: EarnAuthzTenant;
let key: EarnTestApiKey;

function projectedOperation(resourceRef: NonNullable<Operation["resourceRef"]>): Operation {
  return {
    id: `operation-${resourceRef.id}`,
    kind: "earn.deposit",
    status: "submitted",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { ownerAddress: OWNER },
      amount: { mint: TOKEN, value: "1" },
    },
    actionId: `action-${resourceRef.id}`,
    version: 1,
    nextAction: { type: "wait", reason: "Waiting for transaction confirmation" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef,
    canCancel: false,
    cancelRequestedAt: null,
    result: null,
    error: null,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z",
  };
}

beforeEach(async () => {
  resetTestEarnShelf();
  await seedTestDatabase(env);
  await clearKVStores(env);
  tenant = await seedEarnAuthzTenant(env, "core_reads", { environment: "sandbox" });
  key = await seedEarnApiKey(env, tenant, {
    id: "core_reads",
    grants: ["earn.read"],
    environment: "sandbox",
  });
  vi.clearAllMocks();
  let bank = 200;
  readVaultPositions.mockImplementation(
    async (
      _runtime: unknown,
      input: { owner: string; providerReferences: string[] }
    ): Promise<EarnVaultPositionSnapshot[]> => {
      observeRpcRead({ method: "getMultipleAccounts" }, { result: { context: { slot: bank++ } } });
      const references =
        input.providerReferences.length > 0
          ? input.providerReferences
          : (
              await getDb(env)
                .prepare(
                  "SELECT provider_reference FROM earn_strategies WHERE environment = 'sandbox'"
                )
                .all<{ provider_reference: string }>()
            ).results.map((row) => row.provider_reference);
      return references.map((providerReference) => ({
        owner: input.owner,
        providerReference,
        cluster: "devnet",
        tokenMint: TOKEN,
        shareMint: SHARE,
        shares: "2",
        withdrawableShares: "2",
        tokenValue: "10",
      }));
    }
  );
});

async function get(path: string) {
  return app.request(`/v1/earn/${path}`, { headers: { Authorization: `Bearer ${key.raw}` } }, env);
}

/** A signed-in dashboard session, the only caller that may name a `cluster`. */
async function getAsDashboard(path: string) {
  return app.request(
    `/v1/earn/${path}`,
    { headers: clerkHeaders(tenant.token, tenant.project.id) },
    env
  );
}

async function seedPosition(input: {
  reference: string;
  organizationId?: string;
  walletId?: string;
  projectId?: string;
  ownerAddress?: string;
  createdAt?: string;
  environment?: "sandbox" | "production";
}) {
  const id = generateEarnPositionId();
  const movementId = generateEarnMovementId();
  const projectId = input.projectId ?? tenant.project.id;
  const organizationId = input.organizationId ?? tenant.org.id;
  const ownerAddress = input.ownerAddress ?? OWNER;
  const environment = input.environment ?? "sandbox";
  const db = getDb(env);
  await db
    .prepare(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider, kind, custody_wallet_id, owner_address, vault_address, share_mint, token_mint, label, activated_at, created_at) VALUES (?, ?, ?, ?, 'veda', 'vault_direct', ?, ?, ?, ?, ?, 'Strategy holding', sdp_iso_now(), ?)`
    )
    .bind(
      id,
      organizationId,
      projectId,
      environment,
      input.walletId ?? null,
      input.walletId ? null : ownerAddress,
      input.reference,
      SHARE,
      TOKEN,
      input.createdAt ?? "2026-11-18T10:00:00.000Z"
    )
    .run();
  await db
    .prepare(
      `INSERT INTO earn_movements (id, organization_id, project_id, environment, provider, execution_model, direction, position_id, status, denomination, amount_requested, custody_wallet_id, owner_address, vault_address, source_address, destination_address, signature, signed_transaction, last_valid_block_height, request_id, idempotency_fingerprint) VALUES (?, ?, ?, ?, 'veda', 'vault_direct', 'deposit', ?, 'requested', ?, '1', ?, ?, ?, ?, ?, ?, 'AQ==', '12345', ?, ?)`
    )
    .bind(
      movementId,
      organizationId,
      projectId,
      environment,
      id,
      TOKEN,
      input.walletId ?? null,
      input.walletId ? null : ownerAddress,
      input.reference,
      ownerAddress,
      input.reference,
      `sig_${crypto.randomUUID()}`,
      crypto.randomUUID(),
      `fp_${id}`
    )
    .run();
  return { id, movementId };
}

async function seedWallet(scope = { organizationId: tenant.org.id, projectId: tenant.project.id }) {
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    provider: "privy",
    id: "cwlt_core_read",
    publicKey: OWNER,
  });
  return "cwlt_core_read";
}

async function seedStrategy(reference: string, overrides: Partial<UpsertEarnStrategyInput> = {}) {
  const row = await createPostgresEarnRepository(getDb(env)).upsertStrategy({
    observedAt: new Date().toISOString(),
    provider: "veda",
    providerReference: reference,
    name: "Indexed strategy",
    sourceKind: "defi",
    underlyingSource: null,
    depositMints: [TOKEN],
    shareMint: SHARE,
    apyType: "variable",
    currentApy: "0.06",
    liquidityTerm: "instant",
    redemptionDelayDays: null,
    riskMetadata: {},
    status: "active",
    hostCluster: "devnet",
    environment: "sandbox",
    ...overrides,
  });
  if (!row) throw new Error("missing strategy");
  admitToTestEarnShelf(row);
  return row;
}

describe("Earn core read contracts", () => {
  it("rejects conflicting owner filters and invalid summary disclosure options", () => {
    expect(
      earnPositionsQuerySchema.safeParse({ walletId: "wallet", ownerAddress: OWNER }).success
    ).toBe(false);
    expect(earnPositionsQuerySchema.safeParse({ discover: "true" }).success).toBe(false);
    expect(
      earnPositionsQuerySchema.safeParse({ ownerAddress: OWNER, sourceType: "wallet" }).success
    ).toBe(false);
    expect(
      earnPositionsQuerySchema.safeParse({ includeSummary: "true", includePositions: "true" })
        .success
    ).toBe(false);
    expect(earnDiscoveryQuerySchema.safeParse({ minApy: "0.08", maxApy: "0.01" }).success).toBe(
      false
    );
    expect(earnDiscoveryQuerySchema.safeParse({ includeCatalogueOnly: "yes" }).success).toBe(false);
    expect(earnDiscoveryQuerySchema.parse({ includeCatalogueOnly: "false" })).toMatchObject({
      includeCatalogueOnly: false,
    });
    expect(earnDiscoveryQuerySchema.safeParse({ cluster: "mainnet-beta" }).success).toBe(false);
    expect(earnDashboardDiscoveryQuerySchema.parse({ cluster: "mainnet-beta" })).toMatchObject({
      cluster: "mainnet-beta",
    });
    expect(
      earnDashboardDiscoveryQuerySchema.safeParse({ minApy: "0.08", maxApy: "0.01" }).success
    ).toBe(false);
  });

  it("returns cached mainnet composition with its original timestamps and performs no provider read", async () => {
    const row = await seedStrategy("kamino-composition", {
      provider: "kamino",
      hostCluster: "mainnet-beta",
      riskMetadata: { tvlUsd: 10_000_000 },
    });
    const cache = createEarnCompositionsRepository(getDb(env));
    const [claim] = await cache.claim("kamino", ["sandbox"], ["mainnet-beta"]);
    if (!claim) throw new Error("Missing composition claim");
    const composition = {
      asOf: "2026-01-01T00:00:00.000Z",
      fetchedAt: "2026-01-01T00:00:01.000Z",
      allocations: [{ reserve: "reserve-a", marketName: "Main market", actualPct: "90" }],
      unallocated: { pct: "10" },
    };
    await cache.save("kamino", claim, composition);
    // Only Earn's Strategies tab, a dashboard session, reads the mainnet preview.
    const response = await getAsDashboard(`discovery?id=${row.id}&cluster=mainnet-beta`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { strategies: [{ id: row.id, fundable: false, composition }] },
    });
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("returns stable strategy IDs, narrowed filters and actual rate provenance", async () => {
    const row = await createPostgresEarnRepository(getDb(env)).upsertStrategy({
      observedAt: new Date().toISOString(),
      provider: "veda",
      providerReference: "core-strategy",
      name: "Core strategy",
      sourceKind: "defi",
      underlyingSource: null,
      depositMints: [TOKEN],
      shareMint: SHARE,
      apyType: "variable",
      currentApy: "0.06",
      rateObservedAt: "2026-11-18T09:00:00.000Z",
      liquidityTerm: "instant",
      redemptionDelayDays: null,
      riskMetadata: {},
      status: "active",
      hostCluster: "devnet",
      environment: "sandbox",
    });
    if (!row) throw new Error("missing strategy");
    admitToTestEarnShelf(row);
    const response = await get(
      `discovery?id=${row.id}&provider=veda&depositMint=${TOKEN}&minApy=0.05`
    );
    expect(response.status).toBe(200);
    const payload = earnDiscoveryResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({
      data: {
        total: 1,
        strategies: [
          {
            id: row.id,
            requiresKyc: null,
            requiresKyb: null,
            geographicallyRestricted: true,
            termsUrl: "https://veda.tech/terms",
            rate: { value: "0.06", measure: "apy", observedAt: "2026-11-18T09:00:00.000Z" },
          },
        ],
      },
    });
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("lists only shelf vaults unless catalogue-only rows are requested", async () => {
    const repo = createPostgresEarnRepository(getDb(env));
    const ids = new Map<string, string>();
    for (const reference of ["shelf-kamino-vault", "off-shelf-kamino-vault"]) {
      const row = await repo.upsertStrategy({
        observedAt: new Date().toISOString(),
        provider: "kamino",
        providerReference: reference,
        name: reference,
        sourceKind: "defi",
        underlyingSource: null,
        depositMints: [TOKEN],
        shareMint: SHARE,
        apyType: "variable",
        currentApy: "0.05",
        liquidityTerm: "instant",
        redemptionDelayDays: null,
        riskMetadata: {},
        status: "active",
        hostCluster: "devnet",
        environment: "sandbox",
      });
      if (!row) throw new Error("missing strategy");
      if (reference === "shelf-kamino-vault") admitToTestEarnShelf(row);
      ids.set(reference, row.id);
    }
    const listed = async (query: string) => {
      const body: { data: EarnDiscoveryResponse } = await (
        await get(`discovery?provider=kamino${query}`)
      ).json();
      return body.data;
    };

    const shelf = await listed("");
    expect(shelf.total).toBe(1);
    expect(shelf.strategies.map((strategy) => strategy.id)).toEqual([
      ids.get("shelf-kamino-vault"),
    ]);

    const catalogue = await listed("&includeCatalogueOnly=true");
    expect(catalogue.total).toBe(2);
    const reasons = new Map(
      catalogue.strategies.map((strategy) => [
        strategy.providerReference,
        strategy.capabilities.depositUnavailableReason,
      ])
    );
    expect(reasons.get("off-shelf-kamino-vault")).toBe("catalogue_only");
    expect(reasons.get("shelf-kamino-vault")).not.toBe("catalogue_only");
    // Every row publishes the gate's rules, sandbox included.
    for (const strategy of catalogue.strategies) {
      expect(strategy.jurisdictionRules).toEqual(
        earnJurisdictionRulesFor("kamino", strategy.providerReference)
      );
    }
  });

  it("retains provider defaults across metrics refresh despite unused stored participation", async () => {
    const participation = {
      requiresKyc: true,
      requiresKyb: false,
      geographicallyRestricted: null,
      termsUrl: "https://example.com/vault-terms",
    };
    const row = await seedStrategy("strategy-specific-requirements", {
      riskMetadata: { participation },
    });
    await createPostgresEarnRepository(getDb(env)).updateStrategyMetrics({
      observedAt: new Date().toISOString(),
      confirmableStrategyId: null,
      provider: "veda",
      providerReference: row.provider_reference,
      environment: "sandbox",
      currentApy: "0.07",
      riskMetadata: { tvlUsd: 100 },
    });
    const response = await get(`discovery?id=${row.id}`);
    expect(response.status).toBe(200);
    const payload = earnDiscoveryResponseSchema.parse(await response.json());
    expect(payload.data.strategies).toHaveLength(1);
    expect(payload.data.strategies[0]).toMatchObject(earnStrategyParticipation("veda"));
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("gives an API key its own cluster's shelf and only a dashboard session another", async () => {
    const repo = createPostgresEarnRepository(getDb(env));
    const seed = async (reference: string, hostCluster: "devnet" | "mainnet-beta") => {
      const row = await repo.upsertStrategy({
        observedAt: new Date().toISOString(),
        provider: "kamino",
        providerReference: reference,
        name: reference,
        sourceKind: "defi",
        underlyingSource: null,
        depositMints: [TOKEN],
        shareMint: SHARE,
        apyType: "variable",
        currentApy: "0.05",
        liquidityTerm: "instant",
        redemptionDelayDays: null,
        riskMetadata: { tvlUsd: 10_000_000 },
        status: "active",
        hostCluster,
        environment: "sandbox",
      });
      if (!row) throw new Error("missing strategy");
      if (!reference.startsWith("off-shelf")) admitToTestEarnShelf(row);
      return row.id;
    };
    const devnet = await seed("shelf-kamino-vault", "devnet");
    const mainnet = await seed("shelf-mainnet-vault", "mainnet-beta");
    await seed("off-shelf-mainnet-vault", "mainnet-beta");
    const ids = async (response: Response) => {
      expect(response.status).toBe(200);
      const body: { data: EarnDiscoveryResponse } = await response.json();
      return body.data.strategies.map(({ id, fundable }) => ({ id, fundable }));
    };

    expect(await ids(await get("discovery?provider=kamino"))).toEqual([
      { id: devnet, fundable: true },
    ]);
    expect((await get("discovery?provider=kamino&cluster=mainnet-beta")).status).toBe(400);

    // The Strategies tab's mainnet preview: the mainnet shelf, never fundable from sandbox.
    const preview = await getAsDashboard("discovery?provider=kamino&cluster=mainnet-beta");
    expect(await ids(preview)).toEqual([{ id: mainnet, fundable: false }]);
  });

  it("rounds a stored boundary TVL figure for listing exactly as admission does", async () => {
    const repo = createPostgresEarnRepository(getDb(env));
    const seed = async (reference: string, tvlUsd: number) => {
      const row = await repo.upsertStrategy({
        observedAt: new Date().toISOString(),
        provider: "kamino",
        providerReference: reference,
        name: reference,
        sourceKind: "defi",
        underlyingSource: null,
        depositMints: [TOKEN],
        shareMint: SHARE,
        apyType: "variable",
        currentApy: "0.05",
        liquidityTerm: "instant",
        redemptionDelayDays: null,
        riskMetadata: { tvlUsd },
        status: "active",
        hostCluster: "mainnet-beta",
        environment: "sandbox",
      });
      if (!row) throw new Error("missing strategy");
      admitToTestEarnShelf(row);
      return row.id;
    };
    const admitted = await seed("shelf-kamino-vault", Number("9999999.9999999999"));
    await seed("off-shelf-kamino-vault", 9_999_999.99);
    // JavaScript rounded the first fixture's figure up to exactly the floor the
    // moment it was written. Store the sub-floor decimal as SQL text instead, so
    // the row carries the number admission rounds up to 10000000 when it reads
    // it through the driver: listing must keep that row, or a strategy can be
    // depositable yet absent from every page.
    await getDb(env).execute(
      `UPDATE earn_strategies SET risk_metadata = '{"tvlUsd": 9999999.9999999999}'::jsonb
        WHERE id = ?`,
      [admitted]
    );
    // The dashboard's mainnet preview: an API key's own view stays devnet.
    const body: { data: EarnDiscoveryResponse } = await (
      await getAsDashboard("discovery?provider=kamino&cluster=mainnet-beta")
    ).json();
    expect(body.data.total).toBe(1);
    expect(body.data.strategies.map(({ id }) => id)).toEqual([admitted]);
  });

  it("keeps owner-address reads exact-project scoped", async () => {
    const visible = await seedPosition({ reference: "visible" });
    await seedPosition({ reference: "sibling", projectId: "prj_core_reads_production" });
    const response = await get(`positions?ownerAddress=${OWNER}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: EarnPositionsResponse };
    expect(body.data.positions).toEqual([
      expect.objectContaining({
        id: visible.id,
        source: { ownerAddress: OWNER },
        tokenValue: "10",
      }),
    ]);
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
    expect(readVaultPositions.mock.calls[0]?.[1].providerReferences).toEqual(["visible"]);
  });

  it("merges owner shapes into one complete keyset sequence", async () => {
    const walletId = await seedWallet();
    const first = await seedPosition({
      reference: "custody",
      walletId,
      createdAt: "2026-11-18T11:00:00.000Z",
    });
    const second = await seedPosition({
      reference: "external",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    const page = (await (await get("positions?limit=1")).json()) as { data: EarnPositionsResponse };
    expect(page.data.positions).toEqual([
      expect.objectContaining({ id: first.id, source: { walletId } }),
    ]);
    expect(page.data.hasMore).toBe(true);
    const next = (await (
      await get(`positions?limit=1&before=${encodeURIComponent(page.data.nextCursor ?? "")}`)
    ).json()) as { data: EarnPositionsResponse };
    expect(next.data.positions.map((position) => position.id)).toEqual([second.id]);
    expect(next.data.hasMore).toBe(false);
  });

  it.each([false, true])(
    "pages tied custody and address holdings exactly once with includeSummary=%s",
    async (includeSummary) => {
      const walletId = await seedWallet();
      const createdAt = "2026-11-18T10:00:00.123Z";
      const custody = await seedPosition({ reference: "custody-tie", walletId, createdAt });
      const address = await seedPosition({ reference: "address-tie", createdAt });
      const [first, second] = [custody.id, address.id].sort().reverse();
      const query = includeSummary ? "positions?limit=1&includeSummary=true" : "positions?limit=1";
      const page = earnPositionsResponseSchema.parse(await (await get(query)).json()).data;
      expect(page.positions).toMatchObject([{ id: first, createdAt }]);
      expect(page.nextCursor).toBe(encodeKeysetCursor(createdAt, first));

      const next = await get(`${query}&before=${page.nextCursor}`);
      const tail = earnPositionsResponseSchema.parse(await next.json()).data;
      expect(tail.positions).toMatchObject([{ id: second, createdAt }]);
      expect(tail.nextCursor).toBeNull();
      if (includeSummary) expect(tail.summary?.positionCount).toBe(2);
    }
  );

  it("uses the UTC catalogue instant to page discovered holdings without inventing dates", async () => {
    const strategy = await seedStrategy("discovered-newest");
    await getDb(env).execute("UPDATE earn_strategies SET created_at = ? WHERE id = ?", [
      "2026-11-18T05:30:00-05:00",
      strategy.id,
    ]);
    await seedStrategy("tracked-older");
    const tracked = await seedPosition({
      reference: "tracked-older",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    const query = `positions?ownerAddress=${OWNER}&discover=true&limit=1`;
    const page = earnPositionsResponseSchema.parse(await (await get(query)).json()).data;
    expect(page.positions).toMatchObject([{ strategyId: strategy.id, createdAt: null }]);
    const id = page.positions[0].id;
    expect(page.nextCursor).toBe(encodeKeysetCursor("2026-11-18T10:30:00.000Z", id));
    const next = await get(`${query}&before=${page.nextCursor}`);
    const tail = earnPositionsResponseSchema.parse(await next.json()).data;
    expect(tail.positions).toMatchObject([{ id: tracked.id }]);
    expect(tail.nextCursor).toBeNull();
    expect((await get(`${query}&before=${encodeKeysetCursor("zzzz", id)}`)).status).toBe(400);
  });

  it.each([
    { closedCount: 0, expectedReads: 1, expectedScanned: 2 },
    { closedCount: 1, expectedReads: 2, expectedScanned: 4 },
    { closedCount: 2, expectedReads: 2, expectedScanned: 4 },
    { closedCount: 5, expectedReads: 3, expectedScanned: 5 },
  ])(
    "fills a mixed-source page after $closedCount leading holdings close during hydration",
    async ({ closedCount, expectedReads, expectedScanned }) => {
      const walletId = await seedWallet();
      const positions = [];
      const ledger = createPostgresEarnMovementsRepository(getDb(env));
      for (let index = 0; index < 5; index += 1) {
        const position = await seedPosition({
          reference: `paging-${index}`,
          walletId: index % 2 === 0 ? walletId : undefined,
          createdAt: `2026-11-18T0${5 - index}:00:00.000Z`,
        });
        await ledger.advanceVaultMovement({
          movementId: position.movementId,
          organizationId: tenant.org.id,
          toStatus: "finalized",
          confirmedAt: "2026-11-24T00:00:00.000Z",
          settledAt: "2026-11-24T00:00:00.000Z",
        });
        positions.push(position);
      }
      readVaultPositions.mockImplementation(async (_runtime, input) => {
        observeRpcRead({ method: "getMultipleAccounts" }, { result: { context: { slot: 200 } } });
        return input.providerReferences.map((providerReference: string) => {
          const closed = Number(providerReference.replace("paging-", "")) < closedCount;
          return {
            owner: input.owner,
            providerReference,
            cluster: "devnet",
            tokenMint: TOKEN,
            shareMint: SHARE,
            shares: closed ? "0" : "2",
            withdrawableShares: closed ? "0" : "2",
            tokenValue: closed ? "0" : "10",
          };
        });
      });

      const response = await get("positions?limit=2");
      expect(response.status).toBe(200);
      const body = earnPositionsResponseSchema.parse(await response.json());
      expect(body.data.positions.map((position) => position.id)).toEqual(
        positions.slice(closedCount, closedCount + 2).map((position) => position.id)
      );
      expect(body.data.hasMore).toBe(closedCount + 2 < positions.length);
      expect(body.data.nextCursor === null).toBe(!body.data.hasMore);
      const scanned = readVaultPositions.mock.calls.flatMap((call) => call[1].providerReferences);
      expect(scanned).toEqual(
        Array.from({ length: expectedScanned }, (_, index) => `paging-${index}`)
      );
      expect(readVaultPositions).toHaveBeenCalledTimes(expectedReads);
      const remaining: string[] = [];
      let cursor = body.data.nextCursor;
      while (cursor !== null) {
        const next = await get(`positions?limit=2&before=${encodeURIComponent(cursor)}`);
        expect(next.status).toBe(200);
        const page = earnPositionsResponseSchema.parse(await next.json());
        if (page.data.hasMore) expect(page.data.positions).toHaveLength(2);
        expect(page.data.nextCursor === null).toBe(!page.data.hasMore);
        remaining.push(...page.data.positions.map((position) => position.id));
        cursor = page.data.nextCursor;
      }
      expect(remaining).toEqual(positions.slice(closedCount + 2).map((position) => position.id));
    }
  );

  it("summarizes the complete scope with one hydration, preserving unknown totals", async () => {
    await seedPosition({ reference: "known" });
    await seedPosition({ reference: "unavailable" });
    readVaultPositions.mockImplementation(
      async (_runtime: unknown, input: { owner: string }): Promise<EarnVaultPositionSnapshot[]> => [
        {
          owner: input.owner,
          providerReference: "known",
          cluster: "devnet",
          tokenMint: TOKEN,
          shareMint: SHARE,
          shares: "2",
          withdrawableShares: "2",
          tokenValue: "10",
        },
      ]
    );
    const response = await get(
      "positions?sourceType=address&limit=1&includeSummary=true&includeOwnerAddresses=true&includePositions=true"
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: EarnPositionsResponse };
    expect(body.data.positions).toHaveLength(1);
    expect(body.data.hasMore).toBe(true);
    expect(body.data.summary).toMatchObject({
      positionCount: 2,
      unavailablePositionCount: 1,
      totalsByToken: [{ tokenMint: TOKEN, unavailablePositionCount: 1 }],
    });
    expect(body.data.summary?.totalsByToken[0]).not.toHaveProperty("tokenValue");
    expect(body.data.summary?.totalsByStrategy).toHaveLength(2);
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
  });

  it("returns an empty tracked summary without reading strategies or providers", async () => {
    await seedWallet();
    const reads = vi.spyOn(getDb(env), "prepare");
    try {
      const response = await get("positions?sourceType=wallet&includeSummary=true");
      expect(response.status).toBe(200);
      const { data } = earnPositionsResponseSchema.parse(await response.json());
      expect(data.positions).toEqual([]);
      expect(data.summary).toMatchObject({ positionCount: 0, totalsByStrategy: [] });
      expect(reads.mock.calls.some(([sql]) => sql.includes("FROM earn_strategies"))).toBe(false);
      expect(readVaultPositions).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  it("uses a tracked position's strategy ID without a catalogue read", async () => {
    const walletId = await seedWallet();
    const strategy = await seedStrategy("already-linked");
    const position = await seedPosition({ reference: "already-linked", walletId });
    await getDb(env)
      .prepare("UPDATE earn_positions SET strategy_id = ? WHERE id = ?")
      .bind(strategy.id, position.id)
      .run();
    const reads = vi.spyOn(getDb(env), "prepare");
    try {
      const response = await get("positions?sourceType=wallet&includeSummary=true");
      expect(response.status).toBe(200);
      const { data } = earnPositionsResponseSchema.parse(await response.json());
      expect(data.positions).toMatchObject([{ id: position.id, strategyId: strategy.id }]);
      expect(reads.mock.calls.some(([sql]) => sql.includes("FROM earn_strategies"))).toBe(false);
      expect(readVaultPositions).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it("refuses unreadable custody wallets before provider reads", async () => {
    await seedWallet();
    const response = await get("positions?walletId=cwlt_other_project");
    expect(response.status).toBe(404);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("rejects sibling-project movement floors before chain reads", async () => {
    const sibling = await seedPosition({
      reference: "sibling",
      projectId: "prj_core_reads_production",
    });
    const response = await get(
      `positions?sourceType=address&afterMovementIds=${sibling.movementId}`
    );
    expect(response.status).toBe(404);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("does not double-count one physical holding represented by both owner shapes", async () => {
    const walletId = await seedWallet();
    await seedPosition({ reference: "same-holding", walletId });
    await seedPosition({ reference: "same-holding" });
    const body = (await (await get("positions?includeSummary=true")).json()) as {
      data: EarnPositionsResponse;
    };
    expect(body.data.positions).toHaveLength(2);
    expect(body.data.summary).toMatchObject({
      positionCount: 1,
      totalsByToken: [{ tokenValue: "10" }],
    });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
  });

  it("discovers verified existing holdings without persisting claims or inventing dates", async () => {
    const strategy = await seedStrategy("outside-sdp");
    const response = await get(
      `positions?ownerAddress=${OWNER}&discover=true&includeSummary=true&includeOwnerAddresses=true&includePositions=true`
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: EarnPositionsResponse };
    expect(body.data.positions).toHaveLength(1);
    const position = body.data.positions[0];
    expect(position).toMatchObject({
      strategyId: strategy.id,
      discovered: true,
      createdAt: null,
      source: { ownerAddress: OWNER },
      tokenValue: "10",
      costBasisKnown: false,
      costBasis: null,
      earned: null,
    });
    expect(body.data.summary).toMatchObject({
      costBasisCoverage: "unknown",
      totalsByToken: [{ tokenValue: "10", costBasis: null, earned: null }],
    });
    expect(parseDiscoveredEarnPositionLocator(position?.id ?? "")).toEqual({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    expect(body.data.summary?.totalsByStrategy[0]?.positions?.[0]).toMatchObject({
      createdAt: null,
      discovered: true,
    });
    expect(
      await getDb(env).prepare("SELECT COUNT(*)::int AS count FROM earn_positions").first()
    ).toEqual({ count: 0 });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
    expect(readVaultPositions.mock.calls[0]?.[1].providerReferences).toEqual([]);
  });

  it("counts a discovered balance once across concurrent refreshes and detail reads", async () => {
    await seedStrategy("external-metric");
    const log = vi.spyOn(moneyEvents, "logEvent");
    const query = `positions?ownerAddress=${OWNER}&discover=true`;
    try {
      const [first, second] = await Promise.all([get(query), get(query)]);
      expect(second.status).toBe(200);
      const { data } = earnPositionsResponseSchema.parse(await first.json());
      expect((await get(`positions/${data.positions[0].id}`)).status).toBe(200);
      expect((await get(query)).status).toBe(200);
      expect(
        log.mock.calls.filter(
          ([, event]) => event.event === "sdp_api_earn_external_positions_detected"
        )
      ).toEqual([
        [
          "info",
          { event: "sdp_api_earn_external_positions_detected", environment: "sandbox", count: 1 },
        ],
      ]);
      expect(
        await getDb(env).queryMany(
          "SELECT length(holding_digest) AS size FROM earn_external_position_detections"
        )
      ).toEqual([{ size: 64 }]);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps discovered selectors when the strategy is delisted and does not leak another project's history", async () => {
    const strategy = await seedStrategy("retained-strategy", { status: "deprecated" });
    await seedPosition({ reference: "retained-strategy", projectId: "prj_core_reads_production" });
    const body = (await (await get(`positions?ownerAddress=${OWNER}&discover=true`)).json()) as {
      data: EarnPositionsResponse;
    };
    expect(body.data.positions).toEqual([
      expect.objectContaining({
        id: encodeDiscoveredEarnPositionLocator({
          strategyId: strategy.id,
          source: { ownerAddress: OWNER },
        }),
        discovered: true,
      }),
    ]);
    expect(
      await getDb(env)
        .prepare("SELECT COUNT(*)::int AS count FROM earn_positions WHERE project_id = ?")
        .bind(tenant.project.id)
        .first()
    ).toEqual({ count: 0 });
  });

  it("does not report unreadable discovered holdings as zero or as stored positions", async () => {
    await seedStrategy("unreadable-strategy");
    readVaultPositions.mockRejectedValue(new Error("Provider discovery unavailable"));
    const body = (await (await get(`positions?ownerAddress=${OWNER}&discover=true`)).json()) as {
      data: EarnPositionsResponse;
    };
    expect(body.data.positions).toEqual([]);
    expect(body.data.discovery).toEqual({ strategyCount: 1, unavailableStrategyCount: 1 });
    expect(await getDb(env).queryMany("SELECT 1 FROM earn_external_position_detections")).toEqual(
      []
    );
  });

  it("rejects malformed selectors, oversized selectors and conflicting embedded sources", () => {
    const locator = encodeDiscoveredEarnPositionLocator({
      strategyId: "strategy",
      source: { ownerAddress: OWNER },
    });
    expect(parseDiscoveredEarnPositionLocator(locator)).toEqual({
      strategyId: "strategy",
      source: { ownerAddress: OWNER },
    });
    expect(parseDiscoveredEarnPositionLocator(`${locator}!`)).toBeNull();
    expect(parseDiscoveredEarnPositionLocator(`earn_discovered_${"a".repeat(1024)}`)).toBeNull();
    const conflicting = Buffer.from(
      JSON.stringify({
        strategyId: "strategy",
        source: { ownerAddress: OWNER, walletId: "wallet" },
      })
    ).toString("base64url");
    expect(parseDiscoveredEarnPositionLocator(`earn_discovered_${conflicting}`)).toBeNull();
  });

  it("claims a signed-discovered holding without fabricating deposits or cost basis", async () => {
    const strategy = await seedStrategy("signed-existing");
    const row = await getDb(env).transaction((tx) =>
      claimDiscoveredStrategyPosition(
        {
          organizationId: tenant.org.id,
          projectId: tenant.project.id,
          environment: "sandbox",
          provider: "veda",
          strategyId: strategy.id,
          strategyReference: strategy.provider_reference,
          tokenMint: TOKEN,
          shareMint: SHARE,
          label: strategy.name,
          source: { ownerAddress: OWNER },
        },
        tx
      )
    );
    expect(row).toMatchObject({
      strategy_id: strategy.id,
      strategy_reference: "signed-existing",
      vault_address: "signed-existing",
      owner_address: OWNER,
      project_id: tenant.project.id,
      cost_basis_known: false,
    });
    expect(
      await getDb(env).prepare("SELECT COUNT(*)::int AS count FROM earn_movements").first()
    ).toEqual({ count: 0 });
  });

  it("does not invent acquisition cost when a discovered holding later receives an SDP deposit", async () => {
    const strategy = await seedStrategy("custody-existing");
    const walletId = await seedWallet();
    const position = await getDb(env).transaction((tx) =>
      claimDiscoveredStrategyPosition(
        {
          organizationId: tenant.org.id,
          projectId: tenant.project.id,
          environment: "sandbox",
          provider: "veda",
          strategyId: strategy.id,
          strategyReference: strategy.provider_reference,
          tokenMint: TOKEN,
          shareMint: SHARE,
          label: strategy.name,
          source: { walletId },
        },
        tx
      )
    );
    const result = await createPostgresEarnMovementsRepository(
      getDb(env)
    ).createSignedVaultDepositIntent({
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      environment: "sandbox",
      provider: "veda",
      vaultAddress: strategy.provider_reference,
      custodyWalletId: walletId,
      tokenMint: TOKEN,
      shareMint: SHARE,
      label: strategy.name,
      requestedAmount: "1",
      sourceAddress: OWNER,
      signature: "signed_later_deposit",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
      requestId: "later-deposit",
      idempotencyFingerprint: "later-deposit-fingerprint",
    });
    expect(result.position).toMatchObject({ id: position.id, cost_basis_known: false });
    const response = (await (
      await get(`positions?walletId=${walletId}&includeSummary=true`)
    ).json()) as {
      data: EarnPositionsResponse;
    };
    expect(response.data.positions[0]).toMatchObject({
      id: position.id,
      costBasisKnown: false,
      costBasis: null,
      earned: null,
    });
    expect(response.data.summary).toMatchObject({
      costBasisCoverage: "unknown",
      unknownCostBasisPositionCount: 1,
      totalsByToken: [{ costBasis: null, earned: null }],
    });
  });

  it("resolves a selector that names a tracked holding without forgetting its cost basis", async () => {
    const strategy = await seedStrategy("tracked-reference");
    const holding = await seedPosition({ reference: "tracked-reference" });
    const row = await getDb(env).transaction((tx) =>
      claimDiscoveredStrategyPosition(
        {
          organizationId: tenant.org.id,
          projectId: tenant.project.id,
          environment: "sandbox",
          provider: "veda",
          strategyId: strategy.id,
          strategyReference: strategy.provider_reference,
          tokenMint: TOKEN,
          shareMint: SHARE,
          label: strategy.name,
          source: { ownerAddress: OWNER },
        },
        tx
      )
    );
    expect(row).toMatchObject({ id: holding.id, strategy_id: strategy.id, cost_basis_known: true });
  });

  it("keeps an imported holding listed and active after its first withdrawal fails", async () => {
    const strategy = await seedStrategy("imported-reference");
    const walletId = await seedWallet();
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    const position = await getDb(env).transaction((tx) =>
      claimDiscoveredStrategyPosition(
        {
          organizationId: tenant.org.id,
          projectId: tenant.project.id,
          environment: "sandbox",
          provider: "veda",
          strategyId: strategy.id,
          strategyReference: strategy.provider_reference,
          tokenMint: TOKEN,
          shareMint: SHARE,
          label: strategy.name,
          source: { walletId },
        },
        tx
      )
    );
    const { movement } = await ledger.createSignedVaultWithdrawalIntent({
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      environment: "sandbox",
      provider: "veda",
      positionId: position.id,
      vaultAddress: strategy.provider_reference,
      custodyWalletId: walletId,
      shareMint: SHARE,
      requestedShares: "1",
      walletAddress: OWNER,
      signature: "imported_failed_exit",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
      requestId: "imported-failed-exit",
      idempotencyFingerprint: "imported-failed-exit-fingerprint",
    });
    await ledger.advanceVaultMovement({
      movementId: movement.id,
      organizationId: tenant.org.id,
      toStatus: "failed",
      failureReason: "Transaction expired",
    });
    const tracked = await ledger.getReadablePositionByInstrument({
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      environment: "sandbox",
      provider: "veda",
      providerReference: strategy.provider_reference,
      tokenMint: TOKEN,
      shareMint: SHARE,
      source: { walletId },
    });
    expect(tracked).toMatchObject({ id: position.id, cost_basis_known: false });
    expect(tracked?.activated_at).not.toBeNull();
    const response = (await (await get(`positions?walletId=${walletId}`)).json()) as {
      data: EarnPositionsResponse;
    };
    expect(response.data.positions.map((listed) => listed.id)).toEqual([position.id]);
    expect(response.data.positions[0]).toMatchObject({ costBasisKnown: false });
  });

  it("rejects a signed claim whose strategy metadata disagrees and rolls it back", async () => {
    const strategy = await seedStrategy("correct-reference");
    await expect(
      getDb(env).transaction((tx) =>
        claimDiscoveredStrategyPosition(
          {
            organizationId: tenant.org.id,
            projectId: tenant.project.id,
            environment: "sandbox",
            provider: "veda",
            strategyId: strategy.id,
            strategyReference: "wrong-reference",
            tokenMint: TOKEN,
            shareMint: SHARE,
            label: strategy.name,
            source: { ownerAddress: OWNER },
          },
          tx
        )
      )
    ).rejects.toThrow("Position strategy identity");
    expect(
      await getDb(env).prepare("SELECT COUNT(*)::int AS count FROM earn_positions").first()
    ).toEqual({ count: 0 });
  });

  it("keeps legacy and canonical strategy reference writers compatible without changing order references", async () => {
    const holding = await seedPosition({ reference: "original-reference" });
    await getDb(env)
      .prepare("UPDATE earn_movements SET provider_reference = ? WHERE id = ?")
      .bind("provider-order-123", holding.movementId)
      .run();
    expect(
      await getDb(env)
        .prepare("SELECT strategy_reference, provider_reference FROM earn_movements WHERE id = ?")
        .bind(holding.movementId)
        .first()
    ).toEqual({
      strategy_reference: "original-reference",
      provider_reference: "provider-order-123",
    });
    await expect(
      getDb(env)
        .prepare("UPDATE earn_positions SET strategy_reference = ? WHERE id = ?")
        .bind("canonical-reference", holding.id)
        .run()
    ).rejects.toMatchObject({ code: "23503" });
    // Only an unreferenced fixture can change identity: the compatibility
    // trigger must preserve the ledger's existing compound foreign key.
    await getDb(env)
      .prepare("DELETE FROM earn_movements WHERE id = ?")
      .bind(holding.movementId)
      .run();
    await getDb(env)
      .prepare("UPDATE earn_positions SET strategy_reference = ? WHERE id = ?")
      .bind("canonical-reference", holding.id)
      .run();
    expect(
      await getDb(env)
        .prepare("SELECT strategy_reference, vault_address FROM earn_positions WHERE id = ?")
        .bind(holding.id)
        .first()
    ).toEqual({ strategy_reference: "canonical-reference", vault_address: "canonical-reference" });
    await getDb(env)
      .prepare("UPDATE earn_positions SET vault_address = ? WHERE id = ?")
      .bind("legacy-reference", holding.id)
      .run();
    expect(
      await getDb(env)
        .prepare("SELECT strategy_reference, vault_address FROM earn_positions WHERE id = ?")
        .bind(holding.id)
        .first()
    ).toEqual({ strategy_reference: "legacy-reference", vault_address: "legacy-reference" });
  });
});

describe("Earn position detail", () => {
  it("projects 50 movements in two reads while preserving individual results and scope", async () => {
    const seeds = await Promise.all(
      Array.from({ length: 50 }, (_, i) => seedPosition({ reference: `batch-${i}` }))
    );
    const operations = seeds.map(({ movementId }) =>
      projectedOperation({ kind: "earn.movement", id: movementId })
    );
    const scope = {
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      environment: "sandbox" as const,
    };
    const reads = vi.spyOn(getDb(env), "prepare");
    try {
      const individual = await Promise.all(
        operations.map((operation) => projectEarnOperation(env, scope, operation))
      );
      expect(reads).toHaveBeenCalledTimes(100);
      reads.mockClear();
      expect(await projectEarnOperations(env, scope, operations)).toEqual(individual);
      expect(reads).toHaveBeenCalledTimes(2);
      await expect(
        projectEarnOperations(env, { ...scope, projectId: "different-project" }, operations)
      ).rejects.toThrow("Operation movement");
      await expect(
        projectEarnOperations(env, { ...scope, environment: "production" }, operations)
      ).rejects.toThrow("Operation movement");
      await expect(
        projectEarnOperations(
          env,
          { ...scope, organizationId: "different-organization" },
          operations
        )
      ).rejects.toThrow("Operation movement");
    } finally {
      reads.mockRestore();
    }
  });

  it("returns the list's canonical position with one targeted provider read", async () => {
    const position = await seedPosition({ reference: "target" });
    await seedPosition({ reference: "unrelated" });
    await seedStrategy("target");
    const page = (await (await get(`positions?ownerAddress=${OWNER}`)).json()) as {
      data: EarnPositionsResponse;
    };
    const listed = page.data.positions.find((candidate) => candidate.id === position.id);
    readVaultPositions.mockClear();
    const response = await get(`positions/${position.id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: listed });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
    expect(readVaultPositions.mock.calls[0]?.[1]).toEqual({
      owner: OWNER,
      providerReferences: ["target"],
    });
  });

  it("keeps missing, foreign-project and foreign-environment IDs private before RPC", async () => {
    const sibling = await seedPosition({
      reference: "sibling-detail",
      projectId: "prj_core_reads_production",
    });
    const production = await seedPosition({
      reference: "production-detail",
      projectId: "prj_core_reads_production",
      environment: "production",
    });
    for (const id of ["absent", sibling.id, production.id]) {
      const response = await get(`positions/${id}`);
      expect(response.status).toBe(404);
    }
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("requires earn.read before a detail can reach provider I/O", async () => {
    const position = await seedPosition({ reference: "read-grant" });
    key = await seedEarnApiKey(env, tenant, {
      id: "detail_without_read",
      grants: [],
      environment: "sandbox",
    });
    expect((await get(`positions/${position.id}`)).status).toBe(403);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("does not expose an unsigned preparation as a holding", async () => {
    const position = await seedPosition({ reference: "not-activated" });
    await getDb(env).execute("UPDATE earn_positions SET activated_at = NULL WHERE id = ?", [
      position.id,
    ]);
    expect((await get(`positions/${position.id}`)).status).toBe(404);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("uses project wallet read visibility even when the key has no signing wallets", async () => {
    const walletId = await seedWallet();
    const position = await seedPosition({ reference: "wallet-read", walletId });
    await getDb(env).execute("UPDATE api_keys SET wallet_scope = 'selected' WHERE id = ?", [
      key.id,
    ]);
    const response = await get(`positions/${position.id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { source: { walletId } } });
  });

  it("refuses a custody holding owned by another organization before provider I/O", async () => {
    const foreign = await seedEarnAuthzTenant(env, "foreign_detail", { environment: "sandbox" });
    const walletId = await seedWallet({
      organizationId: foreign.org.id,
      projectId: foreign.project.id,
    });
    const position = await seedPosition({
      reference: "foreign-wallet",
      walletId,
      organizationId: foreign.org.id,
      projectId: foreign.project.id,
    });
    expect((await get(`positions/${position.id}`)).status).toBe(404);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("refuses a sibling-project wallet despite legacy position attribution", async () => {
    const walletId = "cwlt_sibling_detail";
    await seedUnreadPrivyWallet(getDb(env), {
      organizationId: tenant.org.id,
      projectId: "prj_core_reads_production",
      createdBy: tenant.user.id,
      custodyWalletId: walletId,
      walletId: "privy_sibling_detail",
      publicKey: OWNER,
    });
    const position = await seedPosition({
      reference: "sibling-wallet",
      walletId,
      projectId: tenant.project.id,
    });
    expect((await get(`positions/${position.id}`)).status).toBe(404);
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("retains custody visibility when its historical position project stamp is null", async () => {
    const walletId = await seedWallet();
    const position = await seedPosition({ reference: "retained-wallet", walletId });
    await getDb(env).execute("UPDATE earn_positions SET project_id = NULL WHERE id = ?", [
      position.id,
    ]);
    const listed = await get(`positions?walletId=${walletId}`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      data: { positions: [expect.objectContaining({ id: position.id })] },
    });
    const response = await get(`positions/${position.id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { id: position.id, source: { walletId } },
    });
  });

  it("keeps tracked values unavailable after a failed live read", async () => {
    const position = await seedPosition({ reference: "unavailable-detail" });
    readVaultPositions.mockRejectedValue(new Error("Provider unavailable"));
    const response = await get(`positions/${position.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data.id).toBe(position.id);
    expect(body.data.shares).toBeUndefined();
    expect(body.data.tokenValue).toBeUndefined();
    expect(
      await getDb(env).queryOne("SELECT closed_at FROM earn_positions WHERE id = ?", [position.id])
    ).toEqual({ closed_at: null });
  });

  it("reads a discovered holding without importing it or fabricating acquisition history", async () => {
    const strategy = await seedStrategy("discovered-detail", { status: "deprecated" });
    const id = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    const response = await get(`positions/${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        id,
        strategyId: strategy.id,
        discovered: true,
        createdAt: null,
        costBasisKnown: false,
        tokenValue: "10",
      },
    });
    expect(await getDb(env).queryOne("SELECT COUNT(*)::int AS count FROM earn_positions")).toEqual({
      count: 0,
    });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
    expect(readVaultPositions.mock.calls[0]?.[1].providerReferences).toEqual(["discovered-detail"]);
  });

  it("rejects malformed or unreadable discovered selectors before provider I/O", async () => {
    const strategy = await seedStrategy("discovered-authority");
    const foreignWallet = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { walletId: "cwlt_foreign" },
    });
    for (const id of ["earn_discovered_invalid", foreignWallet]) {
      expect((await get(`positions/${id}`)).status).toBe(404);
    }
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("distinguishes an unverified discovered holding from a proven empty one", async () => {
    const strategy = await seedStrategy("discovered-unknown");
    const id = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    readVaultPositions.mockRejectedValueOnce(new Error("Provider unavailable"));
    expect((await get(`positions/${id}`)).status).toBe(503);
    readVaultPositions.mockResolvedValueOnce([
      {
        owner: OWNER,
        providerReference: "discovered-unknown",
        cluster: "devnet",
        tokenMint: TOKEN,
        shareMint: SHARE,
        shares: "0",
        withdrawableShares: "0",
        tokenValue: "0",
      },
    ]);
    expect((await get(`positions/${id}`)).status).toBe(404);
    expect(await getDb(env).queryMany("SELECT 1 FROM earn_external_position_detections")).toEqual(
      []
    );
    expect(await getDb(env).queryOne("SELECT COUNT(*)::int AS count FROM earn_positions")).toEqual({
      count: 0,
    });
  });

  it("retains a discovered intermediate holding when wallet shares are zero", async () => {
    const strategy = await seedStrategy("intermediate-detail");
    const id = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    readVaultPositions.mockResolvedValueOnce([
      {
        owner: OWNER,
        providerReference: "intermediate-detail",
        cluster: "devnet",
        tokenMint: TOKEN,
        shareMint: SHARE,
        shares: "0",
        withdrawableShares: "0",
        tokenValue: "0",
        parIntermediate: { mint: TOKEN, amount: "5", withdrawableAmount: "5", tokenValue: "5" },
      },
    ]);
    const response = await get(`positions/${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { shares: "0", parIntermediate: { amount: "5" } },
    });
  });

  it("resolves a discovered selector to its tracked queue holding even at zero wallet shares", async () => {
    const strategy = await seedStrategy("queued-detail");
    const position = await seedPosition({ reference: "queued-detail" });
    await getDb(env).execute(
      "UPDATE earn_movements SET status = 'finalized', confirmed_at = sdp_iso_now(), settled_at = sdp_iso_now() WHERE id = ?",
      [position.movementId]
    );
    await getDb(env).execute(
      `INSERT INTO earn_vault_withdrawal_requests (
        id, organization_id, project_id, environment, provider, position_id,
        owner_address, vault_address, token_mint, share_mint, request_address,
        status, shares, quoted_assets, share_decimals, asset_decimals, discount_bps,
        maturity_timestamp, deadline_timestamp, client_request_id, idempotency_fingerprint,
        creation_signature)
       VALUES ('queued-detail-request', ?, ?, 'sandbox', 'veda', ?, ?, 'queued-detail', ?, ?,
         'queued-detail-address', 'pending', '2', '10', 6, 6, 0, 10, 20,
         'queued-detail-client', 'queued-detail-fingerprint', 'queued-detail-signature')`,
      [tenant.org.id, tenant.project.id, position.id, OWNER, TOKEN, SHARE]
    );
    readVaultPositions.mockResolvedValueOnce([
      {
        owner: OWNER,
        providerReference: "queued-detail",
        cluster: "devnet",
        tokenMint: TOKEN,
        shareMint: SHARE,
        shares: "0",
        withdrawableShares: "0",
        tokenValue: "0",
      },
    ]);
    const id = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    const response = await get(`positions/${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { id: position.id, shares: "0", closedAt: null },
    });
    expect(
      await getDb(env).queryOne("SELECT closed_at FROM earn_positions WHERE id = ?", [position.id])
    ).toEqual({ closed_at: null });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "dates same-version movement progress monotonically (operation newer: %s)",
    async (operationNewer) => {
      const position = await seedPosition({ reference: "movement-progress-time" });
      const ledger = createPostgresEarnMovementsRepository(getDb(env));
      await ledger.advanceVaultMovement({
        movementId: position.movementId,
        organizationId: tenant.org.id,
        toStatus: "confirmed",
        confirmedAt: new Date().toISOString(),
      });
      const movement = await ledger.recordVaultMovementChainFinalization({
        movementId: position.movementId,
        organizationId: tenant.org.id,
        observedAt: new Date().toISOString(),
      });
      if (!movement) throw new Error("Missing finalized movement evidence");
      const operation = {
        ...projectedOperation({ kind: "earn.movement", id: movement.id }),
        updatedAt: new Date(
          Date.parse(movement.updated_at) + (operationNewer ? 1_000 : -1_000)
        ).toISOString(),
      };
      const scope = {
        organizationId: tenant.org.id,
        projectId: tenant.project.id,
        environment: "sandbox" as const,
      };
      const projected = await projectEarnOperation(env, scope, operation);
      expect(projected).toMatchObject({
        status: "settling",
        version: operation.version,
        updatedAt: operationNewer ? operation.updatedAt : movement.updated_at,
      });
      expect(await projectEarnOperations(env, scope, [operation])).toEqual([projected]);
    }
  );

  it("projects queued operations in bulk without changing escrow semantics", async () => {
    const position = await seedPosition({ reference: "batch-queue" });
    const requests = Array.from({ length: 50 }, (_, index) => `batch-request-${index}`);
    await Promise.all(
      requests.map((id) =>
        getDb(env).execute(
          `INSERT INTO earn_vault_withdrawal_requests (
        id, organization_id, project_id, environment, provider, position_id,
        owner_address, vault_address, token_mint, share_mint, request_address,
        status, shares, quoted_assets, share_decimals, asset_decimals, discount_bps,
        maturity_timestamp, deadline_timestamp, client_request_id, idempotency_fingerprint,
        creation_signature)
       VALUES (?, ?, ?, 'sandbox', 'veda', ?, ?, 'batch-queue', ?, ?, ?,
         'pending', '2', '10', 6, 6, 0, 10, 20, ?, ?, ?)`,
          [
            id,
            tenant.org.id,
            tenant.project.id,
            position.id,
            OWNER,
            TOKEN,
            SHARE,
            `${id}-address`,
            `${id}-client`,
            `${id}-fingerprint`,
            `${id}-signature`,
          ]
        )
      )
    );
    const operations: Operation[] = requests.map((id) => ({
      ...projectedOperation({ kind: "earn.withdrawal_request", id }),
      kind: "earn.withdraw",
      intent: { kind: "earn.withdraw", positionId: position.id, amount: { kind: "all" } },
    }));
    const scope = {
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      environment: "sandbox" as const,
    };
    const reads = vi.spyOn(getDb(env), "prepare");
    try {
      const individual = await Promise.all(
        operations.map((operation) => projectEarnOperation(env, scope, operation))
      );
      expect(reads).toHaveBeenCalledTimes(100);
      reads.mockClear();
      expect(await projectEarnOperations(env, scope, operations)).toEqual(individual);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(individual[0]).toMatchObject({
        status: "settling",
        result: { settlementOutcome: null, settledAmount: null },
      });
      const direct = projectedOperation({ kind: "earn.movement", id: position.movementId });
      const projectedDirect = await projectEarnOperation(env, scope, direct);
      reads.mockClear();
      expect(await projectEarnOperations(env, scope, [direct, ...operations])).toEqual([
        projectedDirect,
        ...individual,
      ]);
      expect(reads).toHaveBeenCalledTimes(3);
      await expect(
        projectEarnOperations(env, { ...scope, projectId: "other-project" }, operations)
      ).rejects.toThrow("Operation withdrawal request");
    } finally {
      reads.mockRestore();
    }
  });

  it("applies a ledger confirmation floor to the same discovered instrument ID", async () => {
    const strategy = await seedStrategy("confirmed-detail");
    const position = await seedPosition({ reference: "confirmed-detail" });
    await getDb(env).execute("UPDATE earn_movements SET signature = ? WHERE id = ?", [
      "3".repeat(88),
      position.movementId,
    ]);
    await getDb(env).execute("UPDATE earn_positions SET activated_at = NULL WHERE id = ?", [
      position.id,
    ]);
    rpc.answer("getSignatureStatuses", {
      value: [{ slot: 103, confirmations: 0, confirmationStatus: "confirmed", err: null }],
    });
    const id = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    readVaultPositions.mockImplementationOnce(async () => {
      expect(currentMinimumRpcSlot()).toBe(103);
      observeRpcRead(
        { method: "getAccountInfo" },
        { result: { context: { slot: 103 }, value: null } }
      );
      return [
        {
          owner: OWNER,
          providerReference: "confirmed-detail",
          cluster: "devnet",
          tokenMint: TOKEN,
          shareMint: SHARE,
          shares: "2",
          withdrawableShares: "2",
          tokenValue: "10",
        },
      ];
    });
    const response = await get(`positions/${id}?afterMovementIds=${position.movementId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        id,
        tokenValue: "10",
        balanceReadContext: { afterMovementIds: [position.movementId], minimumSlot: 103 },
      },
    });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
  });

  it("refuses another instrument's movement floor before any chain reads", async () => {
    const position = await seedPosition({ reference: "detail-floor" });
    const other = await seedPosition({ reference: "other-floor" });
    expect(
      (await get(`positions/${position.id}?afterMovementIds=${other.movementId}`)).status
    ).toBe(404);
    expect(readVaultPositions).not.toHaveBeenCalled();
    expect(rpc.calls.filter((call) => call.method === "getSignatureStatuses")).toEqual([]);
  });

  it.each([true, false])(
    "returns a verified full exit on the first refresh (already closed: %s)",
    async (alreadyClosed) => {
      const position = await seedPosition({ reference: "closed-detail" });
      const ledger = createPostgresEarnMovementsRepository(getDb(env));
      await ledger.advanceVaultMovement({
        movementId: position.movementId,
        organizationId: tenant.org.id,
        toStatus: "finalized",
        confirmedAt: "2026-11-24T00:00:00.000Z",
        settledAt: "2026-11-24T00:00:00.000Z",
      });
      if (alreadyClosed)
        await getDb(env).execute("UPDATE earn_positions SET closed_at = ? WHERE id = ?", [
          "2026-11-24 00:00:00",
          position.id,
        ]);
      await getDb(env).execute("UPDATE earn_movements SET signature = ? WHERE id = ?", [
        "3".repeat(88),
        position.movementId,
      ]);
      if (alreadyClosed) expect((await get(`positions/${position.id}`)).status).toBe(404);
      expect((await get(`positions/${position.id}?afterMovementIds=missing`)).status).toBe(404);
      expect(readVaultPositions).not.toHaveBeenCalled();
      rpc.answer("getSignatureStatuses", {
        value: [{ slot: 105, confirmations: null, confirmationStatus: "finalized", err: null }],
      });
      readVaultPositions.mockImplementationOnce(async () => {
        expect(currentMinimumRpcSlot()).toBe(105);
        observeRpcRead(
          { method: "getAccountInfo" },
          { result: { context: { slot: 105 }, value: null } }
        );
        return [
          {
            owner: OWNER,
            providerReference: "closed-detail",
            cluster: "devnet",
            tokenMint: TOKEN,
            shareMint: SHARE,
            shares: "0",
            withdrawableShares: "0",
            tokenValue: "0",
          },
        ];
      });
      const response = await get(
        `positions/${position.id}?afterMovementIds=${position.movementId}`
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: {
          id: position.id,
          shares: "0",
          tokenValue: "0",
          closedAt: alreadyClosed
            ? "2026-11-24T00:00:00.000Z"
            : expect.stringMatching(/T.*[.]\d{3}Z$/),
          balanceReadContext: { afterMovementIds: [position.movementId], minimumSlot: 105 },
        },
      });
    }
  );

  it("returns a closed tracked holding through its discovered ID", async () => {
    const strategy = await seedStrategy("closed-discovered");
    const position = await seedPosition({ reference: "closed-discovered" });
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    await ledger.advanceVaultMovement({
      movementId: position.movementId,
      organizationId: tenant.org.id,
      toStatus: "finalized",
      confirmedAt: "2026-11-24T00:00:00.000Z",
      settledAt: "2026-11-24T00:00:00.000Z",
    });
    await getDb(env).execute("UPDATE earn_positions SET closed_at = ? WHERE id = ?", [
      "2026-11-24 00:00:00",
      position.id,
    ]);
    await getDb(env).execute("UPDATE earn_movements SET signature = ? WHERE id = ?", [
      "3".repeat(88),
      position.movementId,
    ]);
    rpc.answer("getSignatureStatuses", {
      value: [{ slot: 105, confirmations: null, confirmationStatus: "finalized", err: null }],
    });
    readVaultPositions.mockImplementationOnce(async () => {
      observeRpcRead(
        { method: "getAccountInfo" },
        { result: { context: { slot: 105 }, value: null } }
      );
      return [
        {
          owner: OWNER,
          providerReference: "closed-discovered",
          cluster: "devnet",
          tokenMint: TOKEN,
          shareMint: SHARE,
          shares: "0",
          withdrawableShares: "0",
          tokenValue: "0",
        },
      ];
    });
    const id = encodeDiscoveredEarnPositionLocator({
      strategyId: strategy.id,
      source: { ownerAddress: OWNER },
    });
    const response = await get(`positions/${id}?afterMovementIds=${position.movementId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { id: position.id, shares: "0", closedAt: "2026-11-24T00:00:00.000Z" },
    });
  });
});

describe("Earn position earnings", () => {
  const SETTLED_AT = "2026-11-24T00:00:00.000Z";
  const ledger = () => createPostgresEarnMovementsRepository(getDb(env));
  const scope = (provider = "veda") => ({
    organizationId: tenant.org.id,
    projectId: tenant.project.id,
    environment: "sandbox" as const,
    provider,
  });
  const signed = () => ({
    signature: `sig_${crypto.randomUUID()}`,
    signedTransaction: "AQ==",
    lastValidBlockHeight: "12345",
    requestId: crypto.randomUUID(),
    idempotencyFingerprint: crypto.randomUUID(),
  });

  /** The build an owner-signed movement consumes; deposits are in the token, exits in shares. */
  async function build(
    reference: string,
    direction: "deposit" | "withdrawal",
    denomination: string,
    amountRequested: string,
    provider?: string
  ) {
    const id = `earn_ewt_${crypto.randomUUID()}`;
    await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
      id,
      ...scope(provider),
      direction,
      ownerAddress: OWNER,
      vaultAddress: reference,
      tokenMint: TOKEN,
      shareMint: SHARE,
      label: "Strategy holding",
      denomination,
      amountRequested,
      createsShareAccount: false,
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
    });
    return id;
  }

  /** A signed SDP deposit into `reference`, still unsettled. */
  async function signDeposit(input: {
    reference: string;
    amount: string;
    walletId: string | null;
    provider?: string;
  }) {
    const holding = {
      ...scope(input.provider),
      vaultAddress: input.reference,
      shareMint: SHARE,
      tokenMint: TOKEN,
      label: "Strategy holding",
      requestedAmount: input.amount,
    };
    const deposit =
      input.walletId === null
        ? await ledger().createSignedWalletDepositIntent({
            ...holding,
            ownerAddress: OWNER,
            ...signed(),
            walletTransactionId: await build(
              input.reference,
              "deposit",
              TOKEN,
              input.amount,
              input.provider
            ),
          })
        : await ledger().createSignedVaultDepositIntent({
            ...holding,
            custodyWalletId: input.walletId,
            sourceAddress: OWNER,
            ...signed(),
          });
    return { positionId: deposit.position.id, movementId: deposit.movement.id };
  }

  /** A signed SDP exit of `shares` from the position, still unsettled. */
  async function signExit(input: {
    reference: string;
    positionId: string;
    shares: string;
    walletId: string | null;
  }): Promise<string> {
    const exit = {
      ...scope(),
      positionId: input.positionId,
      vaultAddress: input.reference,
      shareMint: SHARE,
      requestedShares: input.shares,
    };
    const withdrawal =
      input.walletId === null
        ? await ledger().createSignedWalletWithdrawalIntent({
            ...exit,
            ownerAddress: OWNER,
            ...signed(),
            walletTransactionId: await build(input.reference, "withdrawal", SHARE, input.shares),
          })
        : await ledger().createSignedVaultWithdrawalIntent({
            ...exit,
            custodyWalletId: input.walletId,
            walletAddress: OWNER,
            ...signed(),
          });
    return withdrawal.movement.id;
  }

  /** Finalize a movement; an exit without `payout` has no observed payout. */
  async function finalize(movementId: string, payout: string | undefined, sharesOut?: string) {
    await ledger().advanceVaultMovement({
      movementId,
      organizationId: tenant.org.id,
      toStatus: "finalized",
      confirmedAt: SETTLED_AT,
      settledAt: SETTLED_AT,
      tokenAmountSettled: payout,
      sharesOut,
    });
  }

  /** Stamp a position's movements long before the live read, so none reads as a fresh change. */
  async function backdateLedger(positionId: string) {
    await getDb(env).execute("UPDATE earn_movements SET updated_at = ? WHERE position_id = ?", [
      SETTLED_AT,
      positionId,
    ]);
  }

  /** Finalized history through the ledger's own writers, backdated so `earned` isn't withheld. */
  async function seedSettledHistory(input: {
    reference: string;
    deposit: string;
    sharesOut?: string;
    walletId: string | null;
    exits?: readonly { shares: string; payout: string | undefined }[];
  }): Promise<string> {
    const deposit = await signDeposit({
      reference: input.reference,
      amount: input.deposit,
      walletId: input.walletId,
    });
    await finalize(deposit.movementId, undefined, input.sharesOut ?? "2");
    for (const exit of input.exits ?? []) {
      const movementId = await signExit({
        reference: input.reference,
        positionId: deposit.positionId,
        shares: exit.shares,
        walletId: input.walletId,
      });
      await finalize(movementId, exit.payout);
    }
    await backdateLedger(deposit.positionId);
    return deposit.positionId;
  }

  // Only this clock spy: the file installs other spies once, at load.
  let clock: MockInstance<() => number> | undefined;
  afterEach(() => {
    clock?.mockRestore();
    clock = undefined;
  });

  /**
   * Settle a movement while the live read is in flight, after its balance was
   * taken, then move the API clock past the margin. A cutoff taken after the
   * live read would then miss the change, so these tests pin it before.
   */
  function settleDuringLiveRead(settle: () => Promise<void>) {
    const answer = readVaultPositions.getMockImplementation();
    if (!answer) throw new Error("readVaultPositions has no answer to wrap");
    readVaultPositions.mockImplementationOnce(async (...args: Parameters<typeof answer>) => {
      const snapshots = await answer(...args);
      await settle();
      clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      return snapshots;
    });
  }

  async function readPositions(query: string) {
    const response = await get(`positions${query}`);
    expect(response.status).toBe(200);
    const body = earnPositionsResponseSchema.parse(await response.json());
    return {
      ...body.data,
      byId: (id: string) => body.data.positions.find((position) => position.id === id),
    };
  }

  it.each(["owner", "custody"])(
    "remembers an outside inflow for a later proportional %s redemption",
    async (source) => {
      const walletId = source === "owner" ? null : await seedWallet();
      const reference = "mixed-holding";
      const positionId = await seedSettledHistory({
        reference,
        deposit: "100",
        sharesOut: "100",
        walletId,
      });
      const snapshot = readVaultPositions.getMockImplementation();
      if (!snapshot) throw new Error("Missing position fixture");
      let shares = "200";
      let tokenValue = "220";
      readVaultPositions.mockImplementation(async (...args: Parameters<typeof snapshot>) =>
        (await snapshot(...args)).map((row: EarnVaultPositionSnapshot) => ({
          ...row,
          shares,
          withdrawableShares: shares,
          tokenValue,
        }))
      );
      const first = await readPositions("?includeSummary=true");
      expect(first.byId(positionId)).toMatchObject({
        costBasis: "100",
        earned: "10",
        tokenValue: "220",
        attribution: { sdpShares: "100", externalShares: "100", sdpTokenValue: "110" },
      });
      expect(readVaultPositions).toHaveBeenCalledTimes(1);
      tokenValue = "240";
      expect((await readPositions("")).byId(positionId)?.earned).toBe("20");
      const exit = await signExit({ reference, walletId, positionId, shares: "100" });
      await finalize(exit, "120");
      await backdateLedger(positionId);
      shares = "100";
      tokenValue = "130";
      const read = await readPositions("?includeSummary=true");
      expect(read.byId(positionId)).toMatchObject({
        costBasis: "40",
        earned: "25",
        attribution: {
          sdpShares: "50",
          externalShares: "50",
          sdpTokenValue: "65",
          externalTokenValue: "65",
          lifetimeEarned: "25",
        },
      });
      expect(read.summary?.totalsByToken[0]).toMatchObject({
        tokenValue: "130",
        sdpTokenValue: "65",
        earned: "25",
      });
      expect(read.summary?.totalsByStrategy[0]?.totalsByToken[0]).toMatchObject({
        tokenValue: "130",
        sdpTokenValue: "65",
        earned: "25",
      });
      expect(await (await get(`positions/${positionId}`)).json()).toMatchObject({
        data: { earned: "25" },
      });
      // One outside deposit and one confirmation after the withdrawal
      // without a receipt pre-balance. Price changes and detail add no rows.
      expect(
        await getDb(env).queryMany(
          "SELECT shares FROM earn_position_observations WHERE position_id = ? ORDER BY observed_at",
          [positionId]
        )
      ).toEqual([{ shares: "200" }, { shares: "100" }]);
    }
  );

  it("counts a sibling's cancelled redemption until its last intermediate units leave", async () => {
    const reference = "shared-intermediate";
    // Keep receipts ordered independently of the test database's clock precision.
    let minute = 0;
    const start = Date.now() - 4 * 60_000;
    const nextTime = () => new Date(start + minute++ * 60_000).toISOString();
    const walletId = await seedWallet();
    const db = getDb(env);
    const deposit = async (walletId: string | null, amount: string, shares: string) => {
      const row = await signDeposit({ reference, provider: "hastra", amount, walletId });
      await finalize(row.movementId, undefined, shares);
      await db.execute("UPDATE earn_movements SET created_at = ?, updated_at = ? WHERE id = ?", [
        nextTime(),
        SETTLED_AT,
        row.movementId,
      ]);
      return row.positionId;
    };
    const custody = await deposit(walletId, "100", "80");
    const request = async (status: "cancelled" | "fulfilled", amount: string, before: string) => {
      const id = crypto.randomUUID();
      const cancelled = status === "cancelled";
      const createdAt = nextTime();
      const closedAt = nextTime();
      await db.execute(
        `INSERT INTO earn_vault_withdrawal_requests
           (id, organization_id, project_id, environment, provider, position_id, custody_wallet_id,
            owner_address, vault_address, token_mint, share_mint, request_address, mechanism,
            status, shares, quoted_assets, share_decimals, asset_decimals, intermediate_mint,
            intermediate_amount, client_request_id, idempotency_fingerprint, creation_signature,
            closing_signature, assets_paid, cancelled_at, fulfilled_at, created_at, updated_at)
         VALUES (?, ?, ?, 'sandbox', 'hastra', ?, ?, ?, ?, ?, ?, ?, 'operator_redemption',
                 ?, ?, ?, 6, 6, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          tenant.org.id,
          tenant.project.id,
          custody,
          walletId,
          OWNER,
          reference,
          TOKEN,
          SHARE,
          id,
          status,
          cancelled ? "80" : "0",
          amount,
          OWNER,
          amount,
          id,
          id,
          id,
          `close-${id}`,
          cancelled ? null : amount,
          cancelled ? closedAt : null,
          cancelled ? null : closedAt,
          createdAt,
          SETTLED_AT,
        ]
      );
      await db.execute(
        `INSERT INTO earn_request_balances (request_id, organization_id, environment, units_before)
         VALUES (?, ?, 'sandbox', ?)`,
        [id, tenant.org.id, before]
      );
    };
    await request("cancelled", "105", "80");
    const owner = await deposit(null, "4", "2");
    const snapshot = readVaultPositions.getMockImplementation();
    if (!snapshot) throw new Error("Missing position fixture");
    // The combined balance is now saved. Each later request must follow that read.
    clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(nextTime()));
    let residual = "125";
    readVaultPositions.mockImplementation(async (...args: Parameters<typeof snapshot>) =>
      (await snapshot(...args)).map((row: EarnVaultPositionSnapshot) => ({
        ...row,
        parIntermediate:
          residual === "0"
            ? undefined
            : { mint: OWNER, amount: residual, withdrawableAmount: residual, tokenValue: residual },
      }))
    );
    const page = await readPositions("?includeSummary=true");
    expect(page.byId(owner)?.costBasis).toBeNull();
    expect(page.summary?.totalsByToken[0]).toMatchObject({
      tokenValue: "135",
      sdpTokenValue: "115",
      costBasis: "104",
      earned: "11",
    });
    expect(await (await get(`positions/${owner}`)).json()).toMatchObject({
      data: { costBasis: null },
    });

    // A stale close flag on the other claim cannot transfer its remaining units.
    await db.execute("UPDATE earn_positions SET closed_at = sdp_iso_now() WHERE id = ?", [custody]);
    expect(await (await get(`positions/${owner}`)).json()).toMatchObject({
      data: { costBasis: null },
    });
    await db.execute("UPDATE earn_positions SET closed_at = NULL WHERE id = ?", [custody]);

    // Spending the original amount is only a partial recovery because 20 units came from outside.
    await request("fulfilled", "105", residual);
    clock.mockReturnValue(Date.parse(nextTime()));
    residual = "20";
    expect((await readPositions("?includeSummary=true")).summary?.totalsByToken[0]).toMatchObject({
      tokenValue: "30",
      sdpTokenValue: "26.8",
      costBasis: "15.8",
      earned: "11",
    });

    await request("fulfilled", "20", residual);
    clock.mockReturnValue(Date.parse(nextTime()));
    residual = "0";
    const recovered = await readPositions("?includeSummary=true");
    expect(recovered.byId(owner)).toMatchObject({ costBasis: "4", earned: "6" });
    expect(recovered.summary?.totalsByToken[0]).toMatchObject({ costBasis: "4", earned: "6" });
  });

  it("keeps unrelated free Hastra intermediate tokens in the wallet value and out of earnings", async () => {
    const { positionId, movementId } = await signDeposit({
      reference: "hastra-prime",
      provider: "hastra",
      amount: "100",
      walletId: await seedWallet(),
    });
    await finalize(movementId, undefined, "80");
    await backdateLedger(positionId);
    const snapshot = readVaultPositions.getMockImplementation();
    if (!snapshot) throw new Error("Missing position fixture");
    readVaultPositions.mockImplementation(async (...args: Parameters<typeof snapshot>) =>
      (await snapshot(...args)).map((row: EarnVaultPositionSnapshot) => ({
        ...row,
        shares: "80",
        withdrawableShares: "80",
        tokenValue: "100",
        parIntermediate: { mint: OWNER, amount: "25", withdrawableAmount: "25", tokenValue: "25" },
      }))
    );
    const page = await readPositions("?includeSummary=true");
    const figures = {
      costBasis: "100",
      earned: "0",
      attribution: {
        sdpTokenValue: "100",
        externalTokenValue: "25",
        sdpIntermediateAmount: "0",
        externalIntermediateAmount: "25",
      },
    };
    expect(page.byId(positionId)).toMatchObject(figures);
    expect(page.summary?.totalsByToken[0]).toMatchObject({
      tokenValue: "125",
      sdpTokenValue: "100",
      earned: "0",
    });
    expect(await (await get(`positions/${positionId}`)).json()).toMatchObject({ data: figures });
  });

  it("uses a finalized pre-balance when the user never refreshed between an inflow and a withdrawal", async () => {
    const reference = "outside-before-sdp-exit";
    const positionId = await seedSettledHistory({
      reference,
      deposit: "4",
      sharesOut: "2",
      walletId: null,
    });
    const movementId = await signExit({ reference, walletId: null, positionId, shares: "2" });
    await ledger().advanceVaultMovement({
      movementId,
      organizationId: tenant.org.id,
      toStatus: "finalized",
      confirmedAt: SETTLED_AT,
      settledAt: SETTLED_AT,
      tokenAmountSettled: "6",
      sharesBefore: "4",
    });
    await backdateLedger(positionId);
    expect((await readPositions("")).byId(positionId)).toMatchObject({
      costBasis: "1",
      earned: "4",
      attribution: { sdpShares: "1", externalShares: "1" },
    });
  });

  function nextHolding(shares: string, tokenValue: string) {
    const snapshot = readVaultPositions.getMockImplementation();
    if (!snapshot) throw new Error("Missing position fixture");
    readVaultPositions.mockImplementationOnce(async (...args: Parameters<typeof snapshot>) =>
      (await snapshot(...args)).map((row: EarnVaultPositionSnapshot) => ({
        ...row,
        shares,
        withdrawableShares: shares,
        tokenValue,
      }))
    );
  }

  it("keeps a surplus of unknown timing even after shares return to the ledger total", async () => {
    const id = await seedSettledHistory({
      reference: "ambiguous",
      deposit: "100",
      sharesOut: "100",
      walletId: null,
      exits: [{ shares: "50", payout: "60" }],
    });
    nextHolding("150", "180");
    expect((await readPositions("")).byId(id)).toMatchObject({ costBasis: null, earned: null });
    nextHolding("50", "60");
    expect((await readPositions("")).byId(id)).toMatchObject({ costBasis: null, earned: null });
  });

  it("reopens after an ambiguous exit even when outside shares precede the new deposit", async () => {
    const reference = "ambiguous-reentry";
    const id = await seedSettledHistory({
      reference,
      deposit: "100",
      sharesOut: "100",
      walletId: null,
      exits: [{ shares: "50", payout: "60" }],
    });
    nextHolding("150", "180");
    expect((await readPositions("")).byId(id)?.earned).toBeNull();
    nextHolding("0", "0");
    expect((await readPositions("")).positions).toHaveLength(0);

    const deposit = await signDeposit({ reference, amount: "9", walletId: null });
    expect(deposit.positionId).toBe(id);
    await ledger().advanceVaultMovement({
      movementId: deposit.movementId,
      organizationId: tenant.org.id,
      toStatus: "finalized",
      confirmedAt: SETTLED_AT,
      settledAt: SETTLED_AT,
      sharesOut: "10",
      sharesBefore: "100",
      receiptSlot: "150",
    });
    await backdateLedger(id);
    nextHolding("110", "110");
    const result = await readPositions("?includeSummary=true");
    expect(result.byId(id)).toMatchObject({
      costBasis: "9",
      earned: "1",
      attribution: { sdpTokenValue: "10", externalTokenValue: "100", lifetimeEarned: null },
    });
    expect(result.summary?.totalsByToken[0]).toMatchObject({ costBasis: "9", earned: "1" });
  });

  it("records a plain read's outside full exit before same-ID re-entry", async () => {
    const reference = "outside-close";
    const id = await seedSettledHistory({
      reference,
      deposit: "100",
      sharesOut: "100",
      walletId: null,
    });
    nextHolding("0", "0");
    expect((await readPositions("")).positions).toHaveLength(0);
    expect(await seedSettledHistory({ reference, deposit: "9", walletId: null })).toBe(id);
    expect((await readPositions("")).byId(id)).toMatchObject({
      costBasis: "9",
      earned: "1",
      attribution: { lifetimeEarned: null },
    });
  });

  it("records the empty boundary even when the settlement margin skips live replay", async () => {
    const reference = "near-settlement";
    const id = await seedSettledHistory({
      reference,
      deposit: "100",
      sharesOut: "100",
      walletId: null,
    });
    await getDb(env).execute(
      "UPDATE earn_movements SET updated_at = sdp_iso_now() WHERE position_id = ?",
      [id]
    );
    // Without a bank slot the cleanup must wait for another read.
    readVaultPositions.mockResolvedValueOnce([
      {
        owner: OWNER,
        providerReference: reference,
        cluster: "devnet",
        tokenMint: TOKEN,
        shareMint: SHARE,
        shares: "0",
        withdrawableShares: "0",
        tokenValue: "0",
      },
    ]);
    expect((await readPositions("")).byId(id)).toMatchObject({ shares: "0", closedAt: null });
    nextHolding("0", "0");
    expect((await readPositions("")).positions).toHaveLength(0);
    expect(
      await getDb(env).queryMany(
        "SELECT shares FROM earn_position_observations WHERE position_id = ?",
        [id]
      )
    ).toEqual([{ shares: "0" }]);
    const deposit = await signDeposit({ reference, amount: "9", walletId: null });
    expect(deposit.positionId).toBe(id);
    await ledger().advanceVaultMovement({
      movementId: deposit.movementId,
      organizationId: tenant.org.id,
      toStatus: "finalized",
      confirmedAt: SETTLED_AT,
      settledAt: SETTLED_AT,
      sharesOut: "10",
      receiptSlot: "150",
    });
    await backdateLedger(id);
    nextHolding("110", "110");
    expect((await readPositions("")).byId(id)).toMatchObject({
      costBasis: "9",
      earned: "1",
      attribution: { externalShares: "100", lifetimeEarned: null },
    });
  });

  it.each(["list", "detail", "customers"])(
    "keeps a zero holding open after a failed %s write until a read saves the zero",
    async (surface) => {
      const reference = "retry-zero";
      const id = await seedSettledHistory({
        reference,
        deposit: "100",
        sharesOut: "100",
        walletId: null,
      });
      const repo = ledger();
      const factory = vi
        .spyOn(movements, "createPostgresEarnMovementsRepository")
        .mockReturnValue(repo);
      const write = vi.spyOn(repo, "recordPositionObservations");
      const closure = () =>
        getDb(env).queryOne("SELECT closed_at FROM earn_positions WHERE id = ?", [id]);
      try {
        write.mockRejectedValueOnce(new Error("Observation write failed"));
        nextHolding("0", "0");
        const response =
          surface === "customers"
            ? await getAsDashboard(
                "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true&includeOwnerAddresses=true"
              )
            : await get(surface === "detail" ? `positions/${id}` : "positions");
        expect(response.status).toBe(200);
        const { data } = await response.json();
        expect(surface === "detail" ? data : data.positions[0]).toMatchObject({
          id,
          shares: "0",
          closedAt: null,
          costBasis: null,
          earned: null,
        });
        expect(await closure()).toEqual({ closed_at: null });
        // An overlapping read can also reject this position without throwing.
        write.mockResolvedValueOnce(new Set());
        nextHolding("0", "0");
        expect((await readPositions("")).byId(id)).toMatchObject({ closedAt: null, earned: null });
        expect(await closure()).toEqual({ closed_at: null });
        nextHolding("0", "0");
        expect((await readPositions("")).positions).toHaveLength(0);
        expect(await closure()).toEqual({ closed_at: expect.any(String) });
        expect(
          await getDb(env).queryMany(
            "SELECT shares FROM earn_position_observations WHERE position_id = ?",
            [id]
          )
        ).toEqual([{ shares: "0" }]);
        expect(write).toHaveBeenCalledTimes(3);
      } finally {
        write.mockRestore();
        factory.mockRestore();
      }
      const deposit = await signDeposit({ reference, amount: "9", walletId: null });
      expect(deposit.positionId).toBe(id);
      await ledger().advanceVaultMovement({
        movementId: deposit.movementId,
        organizationId: tenant.org.id,
        toStatus: "finalized",
        confirmedAt: SETTLED_AT,
        settledAt: SETTLED_AT,
        sharesOut: "10",
        sharesBefore: "100",
        receiptSlot: "150",
      });
      await backdateLedger(id);
      nextHolding("110", "110");
      expect((await readPositions("")).byId(id)).toMatchObject({
        costBasis: "9",
        earned: "1",
        attribution: { externalShares: "100", lifetimeEarned: null },
      });
    }
  );

  it("returns balances when an observation write fails and retries on the next read", async () => {
    const changed = await seedSettledHistory({
      reference: "outside-inflow",
      deposit: "4",
      sharesOut: "1",
      walletId: null,
    });
    const unchanged = await seedSettledHistory({
      reference: "matching",
      deposit: "4",
      walletId: null,
    });
    const repo = ledger();
    const factory = vi
      .spyOn(movements, "createPostgresEarnMovementsRepository")
      .mockReturnValue(repo);
    const write = vi.spyOn(repo, "recordPositionObservations");
    const failed = new Error("Observation write failed");
    try {
      write.mockRejectedValueOnce(failed);
      const page = await readPositions("?includeSummary=true");
      expect(page.byId(changed)).toMatchObject({
        shares: "2",
        tokenValue: "10",
        costBasis: null,
        earned: null,
      });
      expect(page.byId(changed)?.attribution).toBeUndefined();
      expect(page.byId(unchanged)).toMatchObject({ costBasis: "4", earned: "6" });
      expect(page.summary?.totalsByToken[0]).toMatchObject({
        tokenValue: "20",
        costBasis: null,
        earned: null,
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[0].observations).toMatchObject([{ positionId: changed }]);

      write.mockRejectedValueOnce(failed);
      const detail = await get(`positions/${changed}`);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        data: { id: changed, tokenValue: "10", costBasis: null, earned: null },
      });

      write.mockRejectedValueOnce(failed);
      const dashboard = await getAsDashboard(
        "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true&includeOwnerAddresses=true"
      );
      expect(dashboard.status).toBe(200);
      expect(await dashboard.json()).toMatchObject({
        data: {
          summary: {
            customerHistory: {
              positions: expect.arrayContaining([
                expect.objectContaining({ id: changed, deposits: "4", earned: null }),
                expect.objectContaining({ id: unchanged, earned: "6" }),
              ]),
            },
          },
        },
      });

      const retry = await readPositions("");
      expect(retry.byId(changed)).toMatchObject({
        costBasis: "4",
        earned: "1",
        attribution: { sdpTokenValue: "5", externalTokenValue: "5" },
      });
      expect(write).toHaveBeenCalledTimes(4);
      await readPositions("");
      expect(write).toHaveBeenCalledTimes(4);
    } finally {
      write.mockRestore();
      factory.mockRestore();
    }
  });

  it("uses the SDP share of wallet value in customer history and the current period", async () => {
    const id = await seedSettledHistory({
      reference: "customer-mixed",
      deposit: "100",
      sharesOut: "100",
      walletId: null,
    });
    nextHolding("200", "220");
    const response = await getAsDashboard(
      "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true&includeOwnerAddresses=true"
    );
    expect(await response.json()).toMatchObject({
      data: {
        positions: [{ id, earned: "10" }],
        summary: { customerHistory: { positions: [{ id, earned: "10" }] } },
      },
    });
    expect(readVaultPositions).toHaveBeenCalledTimes(1);
  });

  it("replays deposits by finalized slot even when the first signature landed last", async () => {
    const input = { reference: "reordered", walletId: null, amount: "100" };
    const first = await signDeposit(input);
    const second = await signDeposit(input);
    const settle = (movementId: string, receiptSlot: string, sharesBefore: string) =>
      ledger().advanceVaultMovement({
        movementId,
        organizationId: tenant.org.id,
        toStatus: "finalized",
        confirmedAt: SETTLED_AT,
        settledAt: SETTLED_AT,
        sharesOut: "100",
        sharesBefore,
        receiptSlot,
      });
    await settle(second.movementId, "9", "0");
    await settle(first.movementId, "10", "100");
    await backdateLedger(first.positionId);
    nextHolding("200", "220");
    expect((await readPositions("")).byId(first.positionId)).toMatchObject({
      costBasis: "200",
      earned: "20",
      attribution: { sdpShares: "200", externalShares: "0" },
    });
  });

  it("rejects a lagging bank even on a later request and never closes from its zero", async () => {
    const reference = "lagging-bank";
    const id = await seedSettledHistory({
      reference,
      deposit: "100",
      sharesOut: "100",
      walletId: null,
    });
    const readAt = (slot: number, shares: string, tokenValue = shares) => {
      readVaultPositions.mockImplementationOnce(async () => {
        observeRpcRead({ method: "getAccountInfo" }, { result: { context: { slot } } });
        return [
          {
            owner: OWNER,
            providerReference: reference,
            cluster: "devnet",
            tokenMint: TOKEN,
            shareMint: SHARE,
            shares,
            withdrawableShares: shares,
            tokenValue,
          },
        ];
      });
      return readPositions("");
    };
    expect((await readAt(102, "200")).byId(id)?.earned).toBe("0");
    for (const shares of ["100", "0"]) {
      const stale = (await readAt(101, shares)).byId(id);
      expect(stale).toMatchObject({ earned: null, costBasis: null, closedAt: null });
      expect(stale?.attribution).toBeUndefined();
    }
    expect((await readAt(103, "200", "220")).byId(id)).toMatchObject({
      costBasis: "100",
      earned: "10",
      attribution: { sdpShares: "100", externalShares: "100", lifetimeEarned: "10" },
    });
    expect(
      await getDb(env).queryMany(
        "SELECT shares FROM earn_position_observations WHERE position_id = ?",
        [id]
      )
    ).toEqual([{ shares: "200" }]);
  });

  it("only accepts one of two overlapping balance reads", async () => {
    const positionId = await seedSettledHistory({
      reference: "overlap",
      deposit: "10",
      walletId: null,
    });
    const record = (start: string, end: string, shares: string, slot = 100) =>
      ledger().recordPositionObservations({
        organizationId: tenant.org.id,
        environment: "sandbox",
        readStartedAt: start,
        observedAt: end,
        observations: [
          {
            positionId,
            shares,
            intermediateMint: null,
            intermediateAmount: "0",
            oldestSlot: slot,
            newestSlot: slot,
          },
        ],
      });
    const saved = await Promise.all([
      record("2026-12-01T11:00:00Z", "2026-12-01T11:00:03Z", "200"),
      record("2026-12-01T11:00:01Z", "2026-12-01T11:00:02Z", "100"),
    ]);
    expect(saved.filter((ids) => ids.has(positionId))).toHaveLength(1);
    expect(
      (await record("2026-12-01T11:00:04Z", "2026-12-01T11:00:05Z", "90", 99)).has(positionId)
    ).toBe(false);
    expect(
      (await record("2026-12-01T11:00:04Z", "2026-12-01T11:00:05Z", "220")).has(positionId)
    ).toBe(true);
  });

  it("orders overlapping observations across the custody and address claims of a holding", async () => {
    const reference = "shared-overlap";
    const custody = await seedSettledHistory({
      reference,
      deposit: "100",
      walletId: await seedWallet(),
    });
    const address = await seedSettledHistory({ reference, deposit: "100", walletId: null });
    const other = await seedSettledHistory({
      reference: "different-vault",
      deposit: "10",
      walletId: null,
    });
    const time = (second: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, second)).toISOString();
    const save = (positionId: string, start: number, end: number, slot: number) =>
      ledger().recordPositionObservations({
        organizationId: tenant.org.id,
        environment: "sandbox",
        readStartedAt: time(start),
        observedAt: time(end),
        observations: [
          {
            positionId,
            shares: "4",
            intermediateMint: null,
            intermediateAmount: "0",
            oldestSlot: slot,
            newestSlot: slot,
          },
        ],
      });
    const [first, second] = await Promise.all([save(custody, 0, 3, 100), save(address, 1, 2, 100)]);
    expect(first.size + second.size).toBe(1);
    const sibling = first.has(custody) ? address : custody;
    expect((await save(sibling, 4, 5, 99)).size).toBe(0);
    expect(await save(other, 0, 3, 99)).toContain(other);
    const row = await getDb(env).queryOne<{ updated_at: string }>(
      "SELECT updated_at FROM earn_positions WHERE id = ?",
      [sibling]
    );
    if (!row) throw new Error("Missing sibling");
    expect(
      await ledger().closeVaultPositionIfEmpty({
        positionId: sibling,
        organizationId: tenant.org.id,
        observedUpdatedAt: row.updated_at,
        oldestSlot: 99,
        zero: {
          readStartedAt: time(4),
          observedAt: time(5),
          newestSlot: 99,
          intermediateMint: null,
        },
      })
    ).toBe(false);
    expect(await save(sibling, 4, 5, 101)).toContain(sibling);
    const original = sibling === custody ? address : custody;
    expect((await save(original, 6, 7, 100)).size).toBe(0);
  });

  it("leaves realized earnings in lifetime history after reopening the same position", async () => {
    const reference = "reopened";
    const positionId = await seedSettledHistory({
      reference,
      deposit: "4",
      walletId: null,
      exits: [{ shares: "2", payout: "5" }],
    });
    const reopened = await seedSettledHistory({ reference, deposit: "9", walletId: null });
    expect(reopened).toBe(positionId);
    const read = await readPositions("?includeSummary=true");
    expect(read.byId(positionId)).toMatchObject({
      costBasis: "9",
      earned: "1",
      attribution: { lifetimeEarned: "2" },
    });
    expect(read.summary?.totalsByToken[0]).toMatchObject({ costBasis: "9", earned: "1" });
    const dashboard = await getAsDashboard(
      "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true&includeOwnerAddresses=true"
    );
    expect(await dashboard.json()).toMatchObject({
      data: {
        positions: [{ id: positionId, earned: "1" }],
        summary: { customerHistory: { positions: [{ id: positionId, earned: "2" }] } },
      },
    });
  });

  it("returns earned as live value minus net settled principal for custody and owner-address holdings", async () => {
    const walletId = await seedWallet();
    const custody = await seedSettledHistory({
      reference: "custody-history",
      sharesOut: "2.5",
      deposit: "4",
      walletId,
      exits: [{ shares: "0.5", payout: "1.5" }],
    });
    const address = await seedSettledHistory({
      reference: "address-history",
      deposit: "3.25",
      walletId: null,
    });

    const page = await readPositions("");
    expect(page.byId(custody)).toMatchObject({
      source: { walletId },
      tokenValue: "10",
      costBasisKnown: true,
      costBasis: "2.5",
      earned: "7.5",
    });
    expect(page.byId(address)).toMatchObject({
      source: { ownerAddress: OWNER },
      tokenValue: "10",
      costBasis: "3.25",
      earned: "6.75",
    });
    // One live read per owner, as before: the figures add one ledger query, no RPC.
    expect(readVaultPositions).toHaveBeenCalledTimes(1);

    const detail = await get(`positions/${custody}`);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      data: { id: custody, costBasis: "2.5", earned: "7.5" },
    });

    const summary = await readPositions("?includeSummary=true");
    expect(summary.byId(custody)).toMatchObject({ costBasis: "2.5", earned: "7.5" });
    expect(summary.summary).toMatchObject({
      costBasisCoverage: "complete",
      totalsByToken: [{ tokenValue: "20", costBasis: "5.75", earned: "14.25" }],
    });
    expect(summary.summary?.totalsByStrategy.map((total) => total.totalsByToken[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ costBasis: "2.5", earned: "7.5" }),
        expect.objectContaining({ costBasis: "3.25", earned: "6.75" }),
      ])
    );
  });

  it.each(["wisdomtree", "plume"])(
    "checks %s units only after the provider delivers",
    async (provider) => {
      const { positionId, movementId } = await signDeposit({
        provider,
        reference: "provider-order",
        amount: "9",
        walletId: await seedWallet(),
      });
      await ledger().advanceVaultMovement({
        movementId,
        organizationId: tenant.org.id,
        toStatus: "confirmed",
        confirmedAt: SETTLED_AT,
      });
      const read = async () => (await readPositions("?includeSummary=true")).byId(positionId);
      expect(await read()).toMatchObject({ costBasis: null, earned: null });
      await finalize(movementId, undefined, "2");
      await backdateLedger(positionId);
      expect(await read()).toMatchObject({ costBasis: "9", earned: "1" });
      const snapshot = readVaultPositions.getMockImplementation();
      if (!snapshot) throw new Error("Missing live position fixture");
      readVaultPositions.mockImplementationOnce(async (...args: Parameters<typeof snapshot>) =>
        (await snapshot(...args)).map((row: EarnVaultPositionSnapshot) => ({
          ...row,
          shares: "1",
          withdrawableShares: "1",
          tokenValue: "5",
        }))
      );
      expect(await read()).toMatchObject({ costBasis: null, earned: null });
    }
  );

  it("keeps a custody holding's history when its project stamps are null", async () => {
    const walletId = await seedWallet();
    const id = await seedSettledHistory({
      reference: "unstamped",
      deposit: "4",
      walletId,
    });
    await getDb(env).execute("UPDATE earn_positions SET project_id = NULL WHERE id = ?", [id]);
    await getDb(env).execute("UPDATE earn_movements SET project_id = NULL WHERE position_id = ?", [
      id,
    ]);
    const page = await readPositions(`?walletId=${walletId}`);
    expect(page.byId(id)).toMatchObject({ costBasis: "4", earned: "6" });
  });

  it("states a negative cost basis once payouts exceed deposits", async () => {
    const id = await seedSettledHistory({
      reference: "paid-out",
      sharesOut: "3",
      deposit: "4",
      walletId: null,
      exits: [{ shares: "1", payout: "5" }],
    });
    expect((await readPositions("")).byId(id)).toMatchObject({ costBasis: "-1", earned: "11" });
  });

  it("withholds both figures, never 0, while the ledger can't state them", async () => {
    const unobserved = await seedSettledHistory({
      reference: "unobserved-payout",
      deposit: "4",
      walletId: null,
      exits: [{ shares: "1", payout: undefined }],
    });
    const settling = await seedPosition({ reference: "settling-deposit" });
    const page = await readPositions("?includeSummary=true");
    expect(page.byId(unobserved)).toMatchObject({
      costBasisKnown: true,
      costBasis: null,
      earned: null,
    });
    expect(page.byId(settling.id)).toMatchObject({ costBasis: null, earned: null });
    expect(page.summary).toMatchObject({
      costBasisCoverage: "complete",
      totalsByToken: [{ tokenValue: "20", costBasis: null, earned: null }],
    });
  });

  it("keeps a known cost basis when only the live value is unavailable", async () => {
    const id = await seedSettledHistory({
      reference: "unread-value",
      deposit: "4",
      walletId: null,
    });
    readVaultPositions.mockRejectedValue(new Error("Provider unavailable"));
    const position = (await readPositions("")).byId(id);
    expect(position?.tokenValue).toBeUndefined();
    expect(position).toMatchObject({
      costBasis: "4",
      earned: null,
      periodStartedAt: expect.any(String),
    });
    expect(position?.attribution).toBeUndefined();
  });

  async function importAddressHolding(reference: string) {
    const strategy = await seedStrategy(reference);
    return getDb(env).transaction((tx) =>
      claimDiscoveredStrategyPosition(
        {
          ...scope(),
          strategyId: strategy.id,
          strategyReference: strategy.provider_reference,
          tokenMint: TOKEN,
          shareMint: SHARE,
          label: strategy.name,
          source: { ownerAddress: OWNER },
        },
        tx
      )
    );
  }

  it("reads only the deposit route for Customers when the same owner imported another vault to exit", async () => {
    const deposited = await seedSettledHistory({
      reference: "deposited-vault",
      deposit: "4",
      walletId: null,
    });
    const imported = await importAddressHolding("withdrawal-only");
    await signExit({
      reference: "withdrawal-only",
      positionId: imported.id,
      shares: "1",
      walletId: null,
    });

    const list = await readPositions(`?ownerAddress=${OWNER}`);
    expect(list.positions.map((position) => position.id).sort()).toEqual(
      [deposited, imported.id].sort()
    );
    readVaultPositions.mockClear();
    const response = await getAsDashboard(
      "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true"
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        positions: [{ id: deposited }],
        summary: {
          walletCount: 1,
          positionCount: 1,
          totalsByToken: [{ tokenValue: "10", costBasis: "4", earned: "6" }],
        },
      },
    });
    expect(readVaultPositions).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      owner: OWNER,
      providerReferences: ["deposited-vault"],
    });
  });

  const EMPTY_HOLDING = { shares: "0", withdrawableShares: "0", tokenValue: "0" };
  const instrument = (vaultAddress: string, tokenMint: string) => ({
    provider: "veda" as const,
    vaultAddress,
    tokenMint,
    shareMint: SHARE,
  });

  function answerVault(reference: string, answered: Partial<EarnVaultPositionSnapshot> | Error) {
    const answer = required(readVaultPositions.getMockImplementation());
    readVaultPositions.mockImplementation(async (...args: Parameters<typeof answer>) => {
      const snapshots: EarnVaultPositionSnapshot[] = await answer(...args);
      return snapshots.map((snapshot) => {
        if (snapshot.providerReference !== reference) return snapshot;
        if (answered instanceof Error) throw answered;
        return { ...snapshot, ...answered };
      });
    });
  }

  it("counts a tracked holding the read just closed as closed, without the ledger history", async () => {
    await seedSettledHistory({ reference: "held-vault", deposit: "4", walletId: null });
    await seedEarnCustomerPosition(env, scope(), TEST_SOLANA_ADDRESSES.wallet1, {
      instrument: instrument("emptied-vault", TOKEN),
      deposit: { status: "finalized", amount: "3" },
    });
    answerVault("emptied-vault", EMPTY_HOLDING);
    const response = await getAsDashboard(
      "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true"
    );
    expect(response.status).toBe(200);
    const { summary } = (await response.json()).data;
    expect(summary.customerTotals).toMatchObject({
      active: {
        walletCount: 1,
        deposits: [{ tokenMint: TOKEN, value: "4" }],
        earned: [{ tokenMint: TOKEN, value: "6" }],
        strategies: [{ providerReference: "held-vault", walletCount: 1 }],
      },
      closed: {
        walletCount: 1,
        deposits: [{ tokenMint: TOKEN, value: "3" }],
        strategies: [{ providerReference: "emptied-vault", walletCount: 1 }],
      },
      all: { walletCount: 2, deposits: [{ tokenMint: TOKEN, value: "7" }] },
    });
    expect(summary).not.toHaveProperty("customerHistory");
  });

  it("counts the active wallets the customers list shows when an open holding reads empty or unread", async () => {
    const { wallet1: emptied, wallet2: unread } = TEST_SOLANA_ADDRESSES;
    const usdg = WELL_KNOWN_TOKENS.USDG.mints["mainnet-beta"].address;
    const pyusd = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
    await seedSettledHistory({ reference: "held-vault", deposit: "4", walletId: null });
    const strategy = await seedStrategy("emptied-watch", { depositMints: [usdg] });
    await seedEarnCustomerWatch(env, scope(), emptied, {
      instrument: instrument("emptied-watch", usdg),
      strategyId: strategy.id,
    });
    answerVault("emptied-watch", { ...EMPTY_HOLDING, tokenMint: usdg });
    await seedEarnCustomerPosition(env, scope(), unread, {
      instrument: instrument("unread-vault", pyusd),
      deposit: { status: "finalized", amount: "3" },
    });
    answerVault("unread-vault", new Error("provider unavailable"));

    const response = await getAsDashboard(
      "positions?sourceType=address&includeSummary=true&includeCustomerRoutes=true"
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.summary.customerTotals).toMatchObject({
      active: {
        walletCount: 3,
        deposits: [
          { tokenMint: pyusd, value: "3" },
          { tokenMint: TOKEN, value: "4" },
        ],
        earned: [
          { tokenMint: pyusd, value: null },
          { tokenMint: usdg, value: null },
          { tokenMint: TOKEN, value: "6" },
        ],
        strategies: [
          { providerReference: "emptied-watch", walletCount: 1 },
          { providerReference: "held-vault", walletCount: 1 },
          { providerReference: "unread-vault", walletCount: 1 },
        ],
      },
      closed: { walletCount: 0, strategies: [] },
    });

    const customers = await getAsDashboard("customers?view=active");
    expect(customers.status).toBe(200);
    const { data } = earnCustomersResponseSchema.parse(await customers.json());
    expect(data.total).toBe(3);
    expect(
      Object.fromEntries(
        data.customers.map((customer) => [
          customer.ownerAddress,
          {
            strategies: customer.strategies.map((named) => named.providerReference),
            values: customer.positions.map((position) => position.tokenValue),
          },
        ])
      )
    ).toEqual({
      [OWNER]: { strategies: ["held-vault"], values: ["10"] },
      [emptied]: { strategies: ["emptied-watch"], values: [] },
      [unread]: { strategies: ["unread-vault"], values: [undefined] },
    });
  });

  it("leaves every summary total null while cost basis coverage is unknown", async () => {
    const known = await seedSettledHistory({
      reference: "known-history",
      deposit: "4",
      walletId: null,
    });
    await importAddressHolding("imported-holding");
    const page = await readPositions("?includeSummary=true");
    expect(page.byId(known)).toMatchObject({ costBasis: "4", earned: "6" });
    expect(page.summary).toMatchObject({
      costBasisCoverage: "unknown",
      unknownCostBasisPositionCount: 1,
      totalsByToken: [{ tokenValue: "20", costBasis: null, earned: null }],
    });
    for (const strategyTotal of page.summary?.totalsByStrategy ?? []) {
      expect(strategyTotal.totalsByToken).toEqual([
        expect.objectContaining({ costBasis: null, earned: null }),
      ]);
    }
  });

  it("recognizes a closed sibling whose remaining shares left outside SDP", async () => {
    const reference = "closed-outside";
    const owner = await seedSettledHistory({ reference, deposit: "3", walletId: null });
    const db = getDb(env);
    await db.execute("UPDATE earn_movements SET created_at = ? WHERE position_id = ?", [
      SETTLED_AT,
      owner,
    ]);
    await db.execute("UPDATE earn_positions SET closed_at = sdp_iso_now() WHERE id = ?", [owner]);
    const custody = await seedSettledHistory({
      reference,
      deposit: "4",
      walletId: await seedWallet(),
    });
    const detail = async () => (await get(`positions/${custody}`)).json();
    // A close flag alone cannot establish zero inventory.
    expect(await detail()).toMatchObject({ data: { costBasis: null } });
    const now = new Date().toISOString();
    await ledger().recordPositionObservations({
      organizationId: tenant.org.id,
      environment: "sandbox",
      readStartedAt: now,
      observedAt: now,
      observations: [
        {
          positionId: owner,
          oldestSlot: 10,
          newestSlot: 10,
          shares: "0",
          intermediateMint: null,
          intermediateAmount: "0",
        },
      ],
    });
    expect(await detail()).toMatchObject({ data: { costBasis: "4", earned: "6" } });
  });

  it("checks in-flight deposits even when the opposite claim was closed", async () => {
    const reference = "closed-claim";
    const custody = await seedSettledHistory({
      reference,
      walletId: await seedWallet(),
      deposit: "4",
      sharesOut: "2",
    });
    const owner = await signDeposit({ reference, amount: "3", walletId: null });
    await getDb(env).execute("UPDATE earn_positions SET closed_at = sdp_iso_now() WHERE id = ?", [
      owner.positionId,
    ]);
    expect((await readPositions("?includeSummary=true")).byId(custody)?.costBasis).toBeNull();
  });

  it.each(["failed", "exited"])(
    "ignores a %s owner claim on the same custody holding",
    async (status) => {
      const reference = "inactive-owner";
      const walletId = await seedWallet();
      const custody = await seedSettledHistory({
        reference,
        deposit: "4",
        sharesOut: "2",
        walletId,
      });
      if (status === "exited") {
        await seedSettledHistory({
          reference,
          deposit: "3",
          walletId: null,
          exits: [{ shares: "2", payout: "5" }],
        });
      } else {
        const other = await signDeposit({ reference, amount: "3", walletId: null });
        await ledger().advanceVaultMovement({
          movementId: other.movementId,
          organizationId: tenant.org.id,
          toStatus: "failed",
          failureReason: "Transaction expired",
        });
      }
      const result = await readPositions("?includeSummary=true");
      expect(result.byId(custody)).toMatchObject({ costBasis: "4", earned: "6" });
      expect(result.summary?.totalsByToken[0]).toMatchObject({ costBasis: "4", earned: "6" });
      const isolated = await ledger().aggregatePositionLedgers({
        organizationId: tenant.org.id,
        environment: "sandbox",
        positionIds: [custody],
        changedSince: SETTLED_AT,
      });
      expect(isolated.get(custody)?.sharedHolding).toBe(false);
    }
  );

  it("totals one physical holding against both of its claims' ledgers", async () => {
    const walletId = await seedWallet();
    const custody = await seedSettledHistory({
      reference: "same-holding",
      sharesOut: "1.5",
      deposit: "3",
      walletId,
    });
    const address = await seedSettledHistory({
      reference: "same-holding",
      sharesOut: "0.5",
      deposit: "2",
      walletId: null,
    });
    const page = await readPositions("");
    const summarized = await readPositions("?includeSummary=true");
    for (const read of [page, summarized]) {
      expect(read.byId(custody)).toMatchObject({ costBasis: null, earned: null });
      expect(read.byId(address)).toMatchObject({ costBasis: null, earned: null });
    }
    expect(summarized.summary).toMatchObject({
      positionCount: 1,
      totalsByToken: [{ tokenValue: "10", costBasis: "5", earned: "5" }],
    });
  });

  it("remembers a shared holding's unexplained outflow after a later inflow", async () => {
    const walletId = await seedWallet();
    const reference = "shared-outflow";
    const custody = await seedSettledHistory({
      reference,
      sharesOut: "1.5",
      deposit: "3",
      walletId,
    });
    const address = await seedSettledHistory({
      reference,
      sharesOut: "0.5",
      deposit: "2",
      walletId: null,
    });
    nextHolding("1", "5");
    expect((await readPositions("?includeSummary=true")).summary?.totalsByToken[0]).toMatchObject({
      tokenValue: "5",
      earned: null,
    });
    expect(
      await getDb(env).queryMany(
        "SELECT shares FROM earn_position_observations WHERE position_id IN (?, ?)",
        [custody, address]
      )
    ).toEqual([{ shares: "1" }]);
    nextHolding("3", "15");
    expect((await readPositions("?includeSummary=true")).summary?.totalsByToken[0]).toMatchObject({
      tokenValue: "15",
      earned: null,
    });
  });

  it.each(["stale", "recent"])(
    "rejects a scoped observation when the sibling evidence is %s",
    async (reason) => {
      const reference = "shared-unverified";
      const custody = await seedSettledHistory({
        reference,
        deposit: "4",
        walletId: await seedWallet(),
      });
      const { movementId } = await signDeposit({ reference, amount: "4", walletId: null });
      await ledger().advanceVaultMovement({
        movementId,
        organizationId: tenant.org.id,
        toStatus: "finalized",
        sharesOut: "2",
        receiptSlot: reason === "stale" ? "201" : "198",
        confirmedAt: SETTLED_AT,
        settledAt: SETTLED_AT,
      });
      if (reason === "stale") {
        await getDb(env).execute("UPDATE earn_movements SET updated_at = ? WHERE id = ?", [
          SETTLED_AT,
          movementId,
        ]);
      }
      nextHolding("2", "4");
      expect(await (await get(`positions/${custody}`)).json()).toMatchObject({
        data: { tokenValue: "4", costBasis: null, earned: null },
      });
      expect(
        await getDb(env).queryMany(
          "SELECT shares FROM earn_position_observations WHERE position_id = ?",
          [custody]
        )
      ).toEqual([]);
    }
  );

  it.each(["summary", "wallet", "detail"])(
    "retains a shared outflow seen by a %s read after the other claim exits",
    async (scope) => {
      const walletId = await seedWallet();
      const reference = "shared-then-exclusive";
      const deposit = { reference, sharesOut: "100", deposit: "100" };
      const custody = await seedSettledHistory({ ...deposit, walletId });
      const owner = await seedSettledHistory({ ...deposit, walletId: null });
      nextHolding("100", "100");
      if (scope === "summary") {
        expect(
          (await readPositions("?includeSummary=true")).summary?.totalsByToken[0]?.earned
        ).toBeNull();
      } else if (scope === "wallet") {
        const result = await readPositions(`?walletId=${walletId}`);
        expect(result.byId(custody)).toMatchObject({ earned: null, costBasis: null });
        expect(result.byId(owner)).toBeUndefined();
      } else {
        expect(await (await get(`positions/${owner}`)).json()).toMatchObject({
          data: { tokenValue: "100", costBasis: null, earned: null },
        });
      }
      const observation = await getDb(env).queryOne<{ position_id: string }>(
        "SELECT position_id FROM earn_position_observations WHERE position_id IN (?,?)",
        [custody, owner]
      );
      if (!observation) throw new Error("Missing shared observation");
      const remaining = observation.position_id;
      const exiting = remaining === custody ? owner : custody;
      const movementId = await signExit({
        reference,
        positionId: exiting,
        walletId: exiting === custody ? walletId : null,
        shares: "100",
      });
      await ledger().advanceVaultMovement({
        movementId,
        organizationId: tenant.org.id,
        toStatus: "finalized",
        confirmedAt: SETTLED_AT,
        settledAt: SETTLED_AT,
        tokenAmountSettled: "100",
        sharesBefore: "100",
        receiptSlot: "201",
      });
      await backdateLedger(exiting);
      // The wallet refilled outside SDP. The first 100 shares left without a known payout.
      nextHolding("100", "120");
      expect(await (await get(`positions/${remaining}`)).json()).toMatchObject({
        data: { tokenValue: "120", costBasis: null, earned: null },
      });
      nextHolding("100", "120");
      const result = await readPositions("?includeSummary=true");
      expect(result.byId(remaining)).toMatchObject({ costBasis: null, earned: null });
      expect(result.summary?.totalsByToken[0]).toMatchObject({
        tokenValue: "120",
        costBasis: null,
        earned: null,
      });
    }
  );

  it("uses the sibling withdrawal pre-balance without an intervening portfolio read", async () => {
    const walletId = await seedWallet();
    const deposit = { reference: "shared-exit-receipt", sharesOut: "100", deposit: "100" };
    const custody = await seedSettledHistory({ ...deposit, walletId });
    const address = await seedSettledHistory({ ...deposit, walletId: null });
    const movementId = await signExit({
      reference: deposit.reference,
      positionId: address,
      walletId: null,
      shares: "100",
    });
    // The receipt proves that half of the 200 deposited shares had already left.
    await ledger().advanceVaultMovement({
      movementId,
      organizationId: tenant.org.id,
      toStatus: "finalized",
      confirmedAt: SETTLED_AT,
      settledAt: SETTLED_AT,
      tokenAmountSettled: "100",
      sharesBefore: "100",
      receiptSlot: "200",
    });
    await backdateLedger(address);
    nextHolding("150", "180");
    expect(await (await get(`positions/${custody}`)).json()).toMatchObject({
      data: { tokenValue: "180", costBasis: null, earned: null },
    });
    nextHolding("150", "180");
    const result = await readPositions("?includeSummary=true");
    expect(result.summary?.totalsByToken[0]).toMatchObject({
      tokenValue: "180",
      costBasis: null,
      earned: null,
    });
  });

  it("withholds earned when a deposit settles during the live read", async () => {
    const walletId = await seedWallet();
    const id = await seedSettledHistory({
      reference: "racing-deposit",
      deposit: "4",
      walletId,
    });
    const pending = await signDeposit({ reference: "racing-deposit", amount: "6", walletId });
    expect(pending.positionId).toBe(id);
    // The balance predates the deposit, which finalizes before the ledger read.
    settleDuringLiveRead(() => finalize(pending.movementId, undefined));
    const page = await readPositions("?includeSummary=true");
    expect(page.byId(id)).toMatchObject({
      tokenValue: "10",
      costBasis: "10",
      earned: null,
      periodStartedAt: expect.any(String),
    });
    expect(page.byId(id)?.attribution).toBeUndefined();
    expect(page.summary?.totalsByToken).toEqual([
      expect.objectContaining({ tokenValue: "10", costBasis: "10", earned: null }),
    ]);
  });

  it("withholds earned when an exit pays out during the live read", async () => {
    const id = await seedSettledHistory({
      reference: "racing-exit",
      sharesOut: "3",
      deposit: "4",
      walletId: null,
    });
    const exit = await signExit({
      reference: "racing-exit",
      positionId: id,
      shares: "1",
      walletId: null,
    });
    // The balance still holds the exiting share, while the ledger counts its payout.
    settleDuringLiveRead(() => finalize(exit, "1.5"));
    const page = await readPositions("?includeSummary=true");
    expect(page.byId(id)).toMatchObject({ costBasis: "2.5", earned: null });
    expect(page.summary?.totalsByToken).toEqual([
      expect.objectContaining({ costBasis: "2.5", earned: null }),
    ]);
    // The next read is fresh, once the change is older than the window.
    await backdateLedger(id);
    expect((await readPositions("")).byId(id)).toMatchObject({ costBasis: "2.5", earned: "7.5" });
  });

  it("withholds earned on a detail read when a movement settles during its live read", async () => {
    const id = await seedSettledHistory({
      reference: "racing-detail",
      deposit: "4",
      walletId: null,
    });
    const pending = await signDeposit({ reference: "racing-detail", amount: "6", walletId: null });
    settleDuringLiveRead(() => finalize(pending.movementId, undefined));
    const response = await get(`positions/${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { id, tokenValue: "10", costBasis: "10", earned: null },
    });
  });
});
