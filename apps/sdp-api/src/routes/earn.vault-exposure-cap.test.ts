import { KaminoVaultDirectClient } from "@sdp/kamino/client";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { blockhash } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { getDb } from "@/db/client";
import type { EarnStrategyRow, UpsertEarnStrategyInput } from "@/db/repositories/earn.repository";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import * as earnMovements from "@/db/repositories/earn-movements.repository";
import { app } from "@/index";
import * as vaultExecution from "@/services/earn/vault-execution.service";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { testApiKey, testApiKeyHash } from "@/test/helpers/api-keys";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { admitToTestEarnShelf, resetTestEarnShelf } from "@/test/helpers/earn-shelf";
import { env } from "@/test/helpers/env";
import { type SeededApiKey, seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

// Seeded rows stand in for confirmed figures: the metrics refresh coverage
// policy is swapped out so a covered row is not inserted awaiting_metrics.
vi.mock("@/services/earn/strategy-figure-freshness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/earn/strategy-figure-freshness")>()),
  isCoveredByMetricsRefresh: vi.fn(() => false),
}));

const logEvent = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/money-path-events", async (original) => ({
  ...(await original<typeof import("@/runtime/money-path-events")>()),
  logEvent,
}));
vi.mock("@sdp/types/earn-shelf", async (original) => {
  const { withTestEarnShelf } = await import("@/test/helpers/earn-shelf");
  return withTestEarnShelf(await original<typeof import("@sdp/types/earn-shelf")>());
});

const TEST_ORG = { id: "org_earn_cap", name: "Earn Cap Org", slug: "earn-cap" };
const OTHER_ORG = { id: "org_earn_cap_other", name: "Earn Cap Other Org", slug: "earn-cap-other" };
const TEST_PROJECT = { id: "prj_test_earn_cap", slug: "test-earn-cap-project" };
const OTHER_PROJECT = { id: "prj_test_earn_cap_other", slug: "test-earn-cap-other" };
const TEST_USER = { id: "usr_earn_cap", email: "earn-cap@example.com" };
const TEST_API_KEY = testApiKey("key_earn_cap");
const TEST_SEEDED_API_KEY: SeededApiKey = {
  id: TEST_API_KEY.id,
  organizationId: TEST_ORG.id,
  projectId: TEST_PROJECT.id,
  grants: ALL_API_KEY_GRANTS,
  environment: "sandbox",
  allowedIps: null,
  status: "active",
  expiresAt: null,
};

const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const SHARE_MINT = SOL_MINT;
const WALLET_ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const OTHER_OWNER = "4YhMUz8xDgHMPAevvfMpnJX9TJmw9DTNDA1sNWPRZG9q";
const CUSTODY_WALLET_ID = "cwlt_earn_cap";
/** The platform default's absolute ceiling, `DEFAULT_VAULT_EXPOSURE_CAP.maxAbsolute`. */
const DEFAULT_CEILING = "5000000";

let originalCapsEnforced: string | undefined;
let build: MockInstance<KaminoVaultDirectClient["buildVaultDeposit"]>;

async function seedAuth(): Promise<void> {
  const keyHash = await testApiKeyHash(env, TEST_API_KEY);
  await seedApiKeyRow(env, TEST_API_KEY, TEST_SEEDED_API_KEY);

  const settings = "{}";
  await getDb(env).batch([
    getDb(env)
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status, settings) VALUES (?, ?, ?, 'enterprise', 'active', ?)"
      )
      .bind(TEST_ORG.id, TEST_ORG.name, TEST_ORG.slug, settings),
    getDb(env)
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status, settings) VALUES (?, ?, ?, 'enterprise', 'active', ?)"
      )
      .bind(OTHER_ORG.id, OTHER_ORG.name, OTHER_ORG.slug, settings),
    getDb(env)
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(TEST_USER.id, TEST_USER.email),
    getDb(env)
      .prepare(
        `INSERT INTO projects (id, organization_id, name, slug, environment, status, created_by)
         VALUES (?, ?, 'Test Project', ?, 'sandbox', 'active', ?)`
      )
      .bind(TEST_PROJECT.id, TEST_ORG.id, TEST_PROJECT.slug, TEST_USER.id),
    getDb(env)
      .prepare(
        `INSERT INTO projects (id, organization_id, name, slug, environment, status, created_by)
         VALUES (?, ?, 'Other Project', ?, 'sandbox', 'active', ?)`
      )
      .bind(OTHER_PROJECT.id, OTHER_ORG.id, OTHER_PROJECT.slug, TEST_USER.id),
    getDb(env)
      .prepare(
        `INSERT INTO api_keys
           (id, organization_id, project_id, created_by, name, key_prefix, public_id, key_hash,
            grants, status)
         VALUES (?, ?, ?, ?, 'Earn Cap Test Key', ?, ?, ?, ?, 'active')`
      )
      .bind(
        TEST_API_KEY.id,
        TEST_ORG.id,
        TEST_PROJECT.id,
        TEST_USER.id,
        TEST_API_KEY.prefix,
        TEST_API_KEY.publicId,
        keyHash,
        ALL_API_KEY_GRANTS
      ),
  ]);
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: TEST_ORG.id,
    projectId: TEST_PROJECT.id,
    provider: "privy",
    id: CUSTODY_WALLET_ID,
    publicKey: WALLET_ADDRESS,
  });
}

async function seedStrategy(
  overrides: Partial<UpsertEarnStrategyInput> = {}
): Promise<EarnStrategyRow> {
  const strategy = await createPostgresEarnRepository(getDb(env)).upsertStrategy({
    observedAt: new Date().toISOString(),
    provider: "kamino",
    providerReference: `vault-${crypto.randomUUID()}`,
    name: "Capped USDC Vault",
    sourceKind: "defi",
    underlyingSource: "kamino",
    depositMints: [USDC_MINT],
    shareMint: SHARE_MINT,
    apyType: "variable",
    currentApy: "0.062",
    liquidityTerm: "instant",
    redemptionDelayDays: null,
    riskMetadata: {},
    status: "active",
    hostCluster: "devnet",
    environment: "sandbox",
    ...overrides,
  });
  if (!strategy) throw new Error("Failed to seed earn strategy");
  admitToTestEarnShelf(strategy);
  return strategy;
}

/**
 * Another organization's wallet deposit into `vault`, still in
 * flight (`submitted`): SDP-wide exposure counts it, and nothing about it is
 * visible to the caller's tenant.
 */
async function recordOtherOrgDeposit(
  vault: string,
  amount: string,
  provider = "kamino"
): Promise<void> {
  const positionId = earnMovements.generateEarnPositionId();
  await getDb(env).batch([
    getDb(env)
      .prepare(
        `INSERT INTO earn_positions (
           id, organization_id, project_id, environment, provider, kind,
           owner_address, vault_address, share_mint, token_mint, label, activated_at
         ) VALUES (?, ?, ?, 'sandbox', ?, 'vault_direct', ?, ?, ?, ?, 'Other Org', sdp_iso_now())`
      )
      .bind(
        positionId,
        OTHER_ORG.id,
        OTHER_PROJECT.id,
        provider,
        OTHER_OWNER,
        vault,
        SHARE_MINT,
        USDC_MINT
      ),
    getDb(env)
      .prepare(
        `INSERT INTO earn_movements (
           id, organization_id, project_id, environment, provider,
           execution_model, direction, position_id, status,
           denomination, amount_requested, owner_address, vault_address,
           source_address, destination_address, signature, signed_transaction,
           last_valid_block_height, request_id, idempotency_fingerprint
         ) VALUES (?, ?, ?, 'sandbox', ?, 'vault_direct', 'deposit', ?, 'submitted',
                   ?, ?, ?, ?, ?, ?, 'sig_other_org_deposit', 'AQ==', '12345', ?, 'fp_other_org')`
      )
      .bind(
        earnMovements.generateEarnMovementId(),
        OTHER_ORG.id,
        OTHER_PROJECT.id,
        provider,
        positionId,
        USDC_MINT,
        amount,
        OTHER_OWNER,
        vault,
        OTHER_OWNER,
        vault,
        crypto.randomUUID()
      ),
  ]);
}

/** Answers every SDP-wide exposure read with `read` instead of the ledger, for the rest of the test. */
function stubExposureRead(read: () => Promise<string>): void {
  const createRepository = earnMovements.createPostgresEarnMovementsRepository;
  vi.spyOn(earnMovements, "createPostgresEarnMovementsRepository").mockImplementation((db) => ({
    ...createRepository(db),
    sumVaultDepositExposure: read,
  }));
}

function post(strategyId: string, external: boolean, key: string = crypto.randomUUID()) {
  return app.request(
    "/v1/earn/deposit",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_API_KEY.raw}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        strategyId,
        source: external ? { ownerAddress: WALLET_ADDRESS } : { walletId: CUSTODY_WALLET_ID },
        amount: { mint: USDC_MINT, value: "10" },
      }),
    },
    env
  );
}

function evaluatedEvents() {
  return logEvent.mock.calls
    .filter(([, payload]) => payload?.event === "sdp_api_earn_volume_cap_evaluated")
    .map(([level, payload]) => ({ level, payload: payload as Record<string, unknown> }));
}

async function expectRedactedCapRefusal(res: Response, vaultAddress: string) {
  expect(res.status, await res.clone().text()).toBe(409);
  const text = await res.text();
  expect(JSON.parse(text)).toMatchObject({
    error: { code: "VAULT_EXPOSURE_CAP", details: { vaultAddress } },
  });
  expect(text).not.toContain(DEFAULT_CEILING);
  expect(text).not.toContain("5000010");
}

beforeEach(async () => {
  resetTestEarnShelf();
  originalCapsEnforced = env.EARN_VOLUME_CAPS_ENFORCED;
  env.EARN_VOLUME_CAPS_ENFORCED = "true";
  await seedTestDatabase(env);
  await clearKVStores(env);
  vi.resetAllMocks();
  vi.spyOn(KaminoVaultDirectClient.prototype, "quoteVaultDeposit").mockResolvedValue({
    sharesOut: "1",
    shareDecimals: 6,
    blockingIssues: [],
  });
  build = vi.spyOn(KaminoVaultDirectClient.prototype, "buildVaultDeposit");
  build.mockImplementation(async (_runtime, input) => ({
    cluster: "devnet",
    instructions: [{ programAddress: MEMO_PROGRAM_ADDRESS, accounts: [], data: "" }],
    lookupTables: [],
    assetIdentity: { depositTokenMint: USDC_MINT, shareMint: SHARE_MINT },
    accepted: { amount: input.amount, minSharesOut: input.minSharesOut },
  }));
  vi.spyOn(vaultExecution, "simulateVaultPlan").mockImplementation(async ({ plan }) => ({
    ok: true,
    prepared: {
      plan,
      lookupTables: {},
      version: 0,
      blockhash: blockhash("11111111111111111111111111111111"),
      lastValidBlockHeight: 100n,
    },
  }));
});
afterEach(() => {
  env.EARN_VOLUME_CAPS_ENFORCED = originalCapsEnforced;
  vi.restoreAllMocks();
});

describe("core deposit platform-wide exposure admission", () => {
  it.each([false, true])(
    "refuses a capped strategy before building (external=%s)",
    async (external) => {
      await seedAuth();
      const strategy = await seedStrategy();
      await recordOtherOrgDeposit(strategy.provider_reference, DEFAULT_CEILING);
      await expectRedactedCapRefusal(
        await post(strategy.id, external),
        strategy.provider_reference
      );
      expect(build).not.toHaveBeenCalled();
      expect(evaluatedEvents()).toEqual([
        {
          level: "warn",
          payload: expect.objectContaining({
            stage: "admission",
            environment: "sandbox",
            provider: "kamino",
            vault_address: strategy.provider_reference,
            exposure: DEFAULT_CEILING,
            amount: "10",
            projected: "5000010",
            limit: DEFAULT_CEILING,
            would_block: true,
            enforced: true,
          }),
        },
      ]);
    }
  );

  it.each([false, true])(
    "admits exactly the remaining headroom and returns only prepared terms (external=%s)",
    async (external) => {
      await seedAuth();
      const strategy = await seedStrategy();
      await recordOtherOrgDeposit(strategy.provider_reference, "4999990");
      const res = await post(strategy.id, external);
      expect(res.status, await res.clone().text()).toBe(202);
      expect(await res.json()).toMatchObject({
        data: { operation: { status: "prepared", resourceRef: null, result: null } },
      });
      expect(build).toHaveBeenCalledTimes(1);
      expect(evaluatedEvents()[0]?.payload).toMatchObject({
        exposure: "4999990",
        projected: DEFAULT_CEILING,
        would_block: false,
      });
    }
  );

  it("replays the same prepared operation without re-deciding the cap, and reads the ledger again for a new one", async () => {
    await seedAuth();
    const strategy = await seedStrategy();
    await recordOtherOrgDeposit(strategy.provider_reference, "4999990");
    const prepared = await post(strategy.id, false, "prepared-at-cap");
    expect(prepared.status, await prepared.clone().text()).toBe(202);
    const original = await prepared.json();
    stubExposureRead(() => Promise.reject(new Error("ledger unavailable")));
    const replay = await post(strategy.id, false, "prepared-at-cap");
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({ data: original.data });
    expect(build).toHaveBeenCalledTimes(1);
    expect(evaluatedEvents()).toHaveLength(1);
    // A new preparation for the same vault reads the ledger, never the first figure.
    expect((await post(strategy.id, false, "new-preparation")).status).toBe(503);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "keeps shadow mode observable while preparing the deposit (external=%s)",
    async (external) => {
      env.EARN_VOLUME_CAPS_ENFORCED = undefined;
      await seedAuth();
      const strategy = await seedStrategy();
      await recordOtherOrgDeposit(strategy.provider_reference, DEFAULT_CEILING);
      const res = await post(strategy.id, external);
      expect(res.status, await res.clone().text()).toBe(202);
      expect(build).toHaveBeenCalledTimes(1);
      expect(evaluatedEvents()[0]?.payload).toMatchObject({
        would_block: true,
        enforced: false,
        projected: "5000010",
      });
    }
  );

  it.each(["true", undefined])(
    "fails closed before any source builds when the aggregate is unreadable (enforced=%s)",
    async (enforced) => {
      env.EARN_VOLUME_CAPS_ENFORCED = enforced;
      await seedAuth();
      const strategy = await seedStrategy();
      stubExposureRead(() => Promise.reject(new Error("ledger unavailable")));
      for (const external of [false, true]) {
        const res = await post(strategy.id, external);
        expect(res.status, await res.clone().text()).toBe(503);
        expect(await res.json()).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
      }
      expect(build).not.toHaveBeenCalled();
      expect(evaluatedEvents()).toEqual(
        Array.from({ length: 2 }, () => ({
          level: "error",
          payload: expect.objectContaining({
            stage: "admission",
            error_message: "ledger unavailable",
          }),
        }))
      );
    }
  );

  it("reads a negative ledger sum as zero exposure and logs the drift", async () => {
    await seedAuth();
    const strategy = await seedStrategy();
    stubExposureRead(async () => "-5");
    const res = await post(strategy.id, false);
    expect(res.status, await res.clone().text()).toBe(202);
    expect(logEvent).toHaveBeenCalledWith("warn", {
      event: "sdp_api_earn_vault_exposure_negative",
      environment: "sandbox",
      provider: "kamino",
      vault_address: strategy.provider_reference,
      exposure: "-5",
    });
    expect(evaluatedEvents()).toEqual([
      {
        level: "info",
        payload: expect.objectContaining({ exposure: "0", projected: "10", would_block: false }),
      },
    ]);
  });
});
