import { runInClusterScope } from "@sdp/rpc/scope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import {
  type CreateSignedVaultDepositIntentInput,
  type CreateSignedWalletDepositIntentInput,
  createPostgresEarnMovementsRepository,
} from "@/db/repositories/earn-movements.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { EARN_VOLUME_CAP_EVALUATED_EVENT } from "@/runtime/money-path-events";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";

// Seeded rows stand in for confirmed figures: the metrics refresh coverage
// policy is swapped out so a covered row is not inserted awaiting_metrics.
vi.mock("@/services/earn/strategy-figure-freshness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/earn/strategy-figure-freshness")>()),
  isCoveredByMetricsRefresh: vi.fn(() => false),
}));

const logEvent = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/money-path-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/money-path-events")>()),
  logEvent,
}));

/**
 * A small absolute cap on the test vault so two deposits that each fit can
 * jointly exceed it. Sandbox rows resolve to the devnet table.
 */
const VAULT = "GateVault11111111111111111111111111111111111";
vi.mock("@/services/earn/vault-exposure-caps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/earn/vault-exposure-caps")>();
  return {
    ...actual,
    VAULT_EXPOSURE_CAPS: {
      devnet: { kamino: { [VAULT]: { maxShareOfTvlBps: 10_000, maxAbsolute: "100" } } },
    },
  };
});

const { assertVaultExposureWithinCap, ledgerVaultExposureGate } = await import("./vault-exposure");

const ORG = "org_earn_gate";
const ORG_OTHER = "org_earn_gate_other";
const USER = "usr_earn_gate";
const PROJECT = "prj_earn_gate";
const PROJECT_OTHER = "prj_earn_gate_other";
const WALLET = "cw_earn_gate";
const WALLET_OTHER = "cw_earn_gate_other";
const TOKEN_MINT = "GateTokenMint111111111111111111111111111111";
const SHARE_MINT = "GateShareMint111111111111111111111111111111";
const WALLET_PUBKEY = "GateDepositor111111111111111111111111111111";
const WALLET_OTHER_PUBKEY = "GateDepositorOther1111111111111111111111111";

/**
 * The write-side half of the vault exposure cap (ADR 0004 layer 1), against a
 * real Postgres: two ledger transactions racing for the same vault, the
 * per-vault advisory lock that serializes them, and the cross-tenant aggregate
 * read from inside a TENANT-stamped transaction.
 */
describe("vault exposure cap: the ledger write gate", () => {
  const ledger = () => createPostgresEarnMovementsRepository(getDb(env));
  let sequence = 0;
  let originalEnforced: string | undefined;

  beforeEach(async () => {
    const db = getDb(env);
    for (const table of ["earn_wallet_transactions", "earn_movements", "earn_positions"]) {
      await db
        .prepare(`DELETE FROM ${table} WHERE organization_id IN (?, ?)`)
        .bind(ORG, ORG_OTHER)
        .run();
    }
    await db.prepare("DELETE FROM earn_strategies WHERE provider_reference = ?").bind(VAULT).run();
    await db
      .prepare("DELETE FROM custody_wallets WHERE id IN (?, ?)")
      .bind(WALLET, WALLET_OTHER)
      .run();
    await db
      .prepare("DELETE FROM projects WHERE organization_id IN (?, ?)")
      .bind(ORG, ORG_OTHER)
      .run();
    await db.prepare("DELETE FROM organizations WHERE id IN (?, ?)").bind(ORG, ORG_OTHER).run();
    await db.prepare("DELETE FROM users WHERE id = ?").bind(USER).run();

    await db
      .prepare(
        `INSERT INTO users (id, email, email_verified, status)
         VALUES (?, 'earn-gate@example.com', 1, 'active')`
      )
      .bind(USER)
      .run();
    await db
      .prepare(
        `INSERT INTO organizations (id, name, slug, tier, status) VALUES
           (?, 'Earn Gate', 'earn-gate', 'individual', 'active'),
           (?, 'Earn Gate Other', 'earn-gate-other', 'individual', 'active')`
      )
      .bind(ORG, ORG_OTHER)
      .run();
    await seedDefaultProjects(db, {
      organizationId: ORG,
      createdBy: USER,
      members: [],
      ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
    });
    await seedDefaultProjects(db, {
      organizationId: ORG_OTHER,
      createdBy: USER,
      members: [],
      ids: { sandbox: PROJECT_OTHER, production: `${PROJECT_OTHER}_production` },
    });
    for (const [org, project, wallet, pubkey] of [
      [ORG, PROJECT, WALLET, WALLET_PUBKEY],
      [ORG_OTHER, PROJECT_OTHER, WALLET_OTHER, WALLET_OTHER_PUBKEY],
    ]) {
      await seedManagedCustodyWallet(db, {
        organizationId: org,
        projectId: project,
        provider: "local",
        id: wallet,
        walletId: `${wallet}-ref`,
        publicKey: pubkey,
        label: "Earn gate wallet",
      });
    }
    await createPostgresEarnRepository(db).upsertStrategy({
      observedAt: new Date().toISOString(),
      provider: "kamino",
      providerReference: VAULT,
      name: "Gate Vault",
      sourceKind: "defi",
      underlyingSource: "kamino",
      depositMints: [TOKEN_MINT],
      shareMint: SHARE_MINT,
      apyType: "variable",
      currentApy: "0.05",
      liquidityTerm: "instant",
      redemptionDelayDays: null,
      riskMetadata: {},
      status: "active",
      hostCluster: "devnet",
      environment: "sandbox",
    });

    logEvent.mockClear();
    sequence = 0;
    originalEnforced = env.EARN_VOLUME_CAPS_ENFORCED;
    env.EARN_VOLUME_CAPS_ENFORCED = "true";
  });

  afterEach(() => {
    env.EARN_VOLUME_CAPS_ENFORCED = originalEnforced;
  });

  function intent(
    amount: string,
    overrides: Partial<CreateSignedVaultDepositIntentInput> = {}
  ): CreateSignedVaultDepositIntentInput {
    sequence += 1;
    return {
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "kamino",
      vaultAddress: VAULT,
      sourceAddress: WALLET_PUBKEY,
      custodyWalletId: WALLET,
      shareMint: SHARE_MINT,
      tokenMint: TOKEN_MINT,
      label: "Gate Vault",
      requestedAmount: amount,
      acceptedMinSharesOut: null,
      signature: `earn-gate-signature-${sequence}`,
      signedTransaction: `earn-gate-transaction-${sequence}`,
      lastValidBlockHeight: "123456",
      requestId: `earn-gate-request-${sequence}`,
      idempotencyFingerprint: `earn-gate-fingerprint-${sequence}`,
      createdBy: USER,
      initiatedByKeyId: null,
      admit: ledgerVaultExposureGate(env, {
        provider: "kamino",
        vaultAddress: VAULT,
        amount,
      }),
      ...overrides,
    };
  }

  function otherTenantIntent(amount: string) {
    return intent(amount, {
      organizationId: ORG_OTHER,
      projectId: PROJECT_OTHER,
      custodyWalletId: WALLET_OTHER,
      sourceAddress: WALLET_OTHER_PUBKEY,
    });
  }

  /**
   * Write as the organization's request would: in its project's sandbox cluster scope, through a
   * tenant-stamped transaction, not the test's system identity.
   */
  function asTenant<T>(
    organizationId: string,
    projectId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    return runInClusterScope({ projectId, environment: "sandbox" }, () =>
      runWithTenantDatabaseIdentity({ organizationId }, fn)
    );
  }

  async function ledgerRows() {
    const result = await getDb(env)
      .prepare(
        "SELECT organization_id, amount_requested FROM earn_movements WHERE vault_address = ?"
      )
      .bind(VAULT)
      .all<{ organization_id: string; amount_requested: string }>();
    return result.results ?? [];
  }

  async function positionCount() {
    const row = await getDb(env)
      .prepare("SELECT count(*)::int AS n FROM earn_positions WHERE vault_address = ?")
      .bind(VAULT)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  function ledgerWriteEvents() {
    return logEvent.mock.calls
      .map(([, payload]) => payload)
      .filter(
        (payload) =>
          payload?.event === EARN_VOLUME_CAP_EVALUATED_EVENT && payload?.stage === "ledger_write"
      );
  }

  /**
   * Holds every arriving caller until `parties` of them have arrived, so both
   * ledger transactions are provably OPEN before either asks for the vault
   * lock. Without it the race is only probable.
   */
  function rendezvous(parties: number) {
    let arrived = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      arrived += 1;
      if (arrived === parties) release();
      return gate;
    };
  }

  /** Open the transaction, wait at the rendezvous, then run the write inside it. */
  function overlappingWrite(meet: () => Promise<void>, input: CreateSignedVaultDepositIntentInput) {
    return getDb(env).transaction(async (transaction) => {
      await meet();
      return createPostgresEarnMovementsRepository(
        asTransactionalClient(transaction)
      ).createSignedVaultDepositIntent(input);
    });
  }

  it("lets exactly one of two overlapping deposits land when together they exceed the cap", async () => {
    const meet = rendezvous(2);
    const outcomes = await asTenant(ORG, PROJECT, () =>
      Promise.allSettled([
        overlappingWrite(meet, intent("60")),
        overlappingWrite(meet, intent("60")),
      ])
    );

    const landed = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const refused = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(landed).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "VAULT_EXPOSURE_CAP",
      statusCode: 409,
      details: { vaultAddress: VAULT },
    });
    // Redacted (SOLA9-9): the refusal names the vault, never the figures.
    expect((refused[0] as PromiseRejectedResult).reason.details).toEqual({ vaultAddress: VAULT });

    // The loser rolled its claim back with its row: one movement, one holding.
    expect(await ledgerRows()).toEqual([{ organization_id: ORG, amount_requested: "60" }]);
    expect(await positionCount()).toBe(1);

    // Both writes were evaluated at the ledger stage; the second saw the first.
    expect(ledgerWriteEvents().map((event) => [event.exposure, event.would_block])).toEqual(
      expect.arrayContaining([
        ["0", false],
        ["60", true],
      ])
    );
  });

  it("releases a payout once across tenants racing for the same capacity", async () => {
    const deposit = await asTenant(ORG, PROJECT, () =>
      ledger().createSignedVaultDepositIntent(intent("100"))
    );
    const settledAt = "2026-09-10T00:00:00.000Z";
    await ledger().advanceVaultMovement({
      organizationId: ORG,
      movementId: deposit.movement.id,
      toStatus: "finalized",
      confirmedAt: settledAt,
      settledAt,
      depositReceipt: { amount: "100", sharesOut: "100" },
    });
    const exit = await ledger().createSignedVaultWithdrawalIntent({
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "kamino",
      positionId: deposit.position.id,
      vaultAddress: VAULT,
      custodyWalletId: WALLET,
      walletAddress: WALLET_PUBKEY,
      shareMint: SHARE_MINT,
      requestedShares: "55",
      signature: "earn-gate-withdrawal",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "123456",
      requestId: "gate-withdraw",
      idempotencyFingerprint: "gate-withdraw",
    });
    const check = () =>
      asTenant(ORG_OTHER, PROJECT_OTHER, () =>
        assertVaultExposureWithinCap(
          env,
          {
            provider: "kamino" as const,
            host_cluster: "devnet" as const,
            environment: "sandbox" as const,
            figures_status: "observed" as const,
            metrics_observed_at: new Date().toISOString(),
            provider_reference: VAULT,
            risk_metadata: {},
          },
          "60"
        )
      );
    await expect(check()).rejects.toMatchObject({ code: "VAULT_EXPOSURE_CAP" });
    await ledger().advanceVaultMovement({
      organizationId: ORG,
      movementId: exit.movement.id,
      toStatus: "finalized",
      confirmedAt: "2026-09-11T00:00:00.000Z",
      settledAt: "2026-09-11T00:00:00.000Z",
      tokenAmountSettled: "60",
    });
    await expect(check()).resolves.toMatchObject({
      evaluation: { exposure: "40", projected: "100" },
    });

    logEvent.mockClear();
    const meet = rendezvous(2);
    const outcomes = await Promise.allSettled([
      asTenant(ORG, PROJECT, () => overlappingWrite(meet, intent("60"))),
      asTenant(ORG_OTHER, PROJECT_OTHER, () => overlappingWrite(meet, otherTenantIntent("60"))),
    ]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "fulfilled" }),
        expect.objectContaining({
          status: "rejected",
          reason: expect.objectContaining({ code: "VAULT_EXPOSURE_CAP" }),
        }),
      ])
    );
    expect(ledgerWriteEvents().map((event) => [event.exposure, event.would_block])).toEqual([
      ["40", false],
      ["100", true],
    ]);
    expect(await ledgerRows()).toHaveLength(3);
  });

  it("answers a same-key twin that raced the write as a replay, never a refusal", async () => {
    // Two requests with the SAME idempotency key and payload, both past the
    // unlocked replay preflight before either has a row. The vault has room
    // for exactly one of them. The one that wins the lock records; the twin
    // must come back as ITS replay, not as a 409 from the cap.
    const meet = rendezvous(2);
    const first = intent("100");
    const twin = {
      ...first,
      signature: "earn-gate-signature-twin",
      signedTransaction: "earn-gate-transaction-twin",
    };

    const results = await asTenant(ORG, PROJECT, () =>
      Promise.all([overlappingWrite(meet, first), overlappingWrite(meet, twin)])
    );

    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(new Set(results.map((result) => result.movement.id)).size).toBe(1);
    expect(await ledgerRows()).toEqual([{ organization_id: ORG, amount_requested: "100" }]);
    // The cap was decided once: the twin never reached the hook.
    expect(ledgerWriteEvents()).toHaveLength(1);
  });

  it("wallet: a same-key request for a DIFFERENT build is the idempotency conflict, not a cap refusal", async () => {
    // Two builds for the same owner and vault, each of which would fill the
    // vault, submitted concurrently under ONE idempotency key. Same-build
    // racers meet at the built-transaction row lock; these hold different
    // rows, so they meet at the vault lock instead. The loser must hear the
    // key conflict the ledger has always answered, never VAULT_EXPOSURE_CAP.
    const OWNER = "GateOwner1111111111111111111111111111111111";
    const builds = createPostgresEarnWalletTransactionsRepository(getDb(env));
    const build = async (id: string) =>
      builds.create({
        id,
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "kamino",
        direction: "deposit",
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        label: "Gate Vault",
        denomination: TOKEN_MINT,
        amountRequested: "100",
        minSharesOut: null,
        createsShareAccount: false,
        unsignedTransaction: `unsigned-${id}`,
        lastValidBlockHeight: "123456",
        createdBy: USER,
        initiatedByKeyId: null,
      });
    const [builtA, builtB] = await Promise.all([build("eewt_gate_a"), build("eewt_gate_b")]);

    const submit = (built: typeof builtA): CreateSignedWalletDepositIntentInput => ({
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "kamino",
      vaultAddress: VAULT,
      ownerAddress: OWNER,
      shareMint: SHARE_MINT,
      tokenMint: TOKEN_MINT,
      label: "Gate Vault",
      requestedAmount: "100",
      acceptedMinSharesOut: null,
      signature: `earn-gate-ext-signature-${built.id}`,
      signedTransaction: `earn-gate-ext-transaction-${built.id}`,
      lastValidBlockHeight: "123456",
      requestId: "earn-gate-ext-shared-key",
      idempotencyFingerprint: `earn-gate-ext-fingerprint-${built.id}`,
      walletTransactionId: built.id,
      createsShareAccount: false,
      shareAtaRentFunder: null,
      createdBy: USER,
      initiatedByKeyId: null,
      admit: ledgerVaultExposureGate(env, {
        provider: "kamino",
        vaultAddress: VAULT,
        amount: "100",
      }),
    });

    const meet = rendezvous(2);
    const overlapping = (input: CreateSignedWalletDepositIntentInput) =>
      getDb(env).transaction(async (transaction) => {
        await meet();
        return createPostgresEarnMovementsRepository(
          asTransactionalClient(transaction)
        ).createSignedWalletDepositIntent(input);
      });
    const outcomes = await asTenant(ORG, PROJECT, () =>
      Promise.allSettled([overlapping(submit(builtA)), overlapping(submit(builtB))])
    );

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === "rejected") as
      | PromiseRejectedResult
      | undefined;
    expect(refused?.reason).toMatchObject({
      code: "CONFLICT",
      message: "Idempotency key already used with different request payload",
    });
    expect(await ledgerRows()).toEqual([{ organization_id: ORG, amount_requested: "100" }]);
    // The cap was decided once: the conflicting twin never reached the hook.
    expect(ledgerWriteEvents()).toHaveLength(1);
  });

  it("counts every organization's deposits from inside a tenant-stamped transaction", async () => {
    // The other organization fills most of the vault. Then ORG writes under
    // ITS tenant identity, which row-level security would ordinarily scope to
    // ORG's own rows: the cap must still see the other organization's 90.
    await asTenant(ORG_OTHER, PROJECT_OTHER, () =>
      ledger().createSignedVaultDepositIntent(otherTenantIntent("90"))
    );

    await expect(
      asTenant(ORG, PROJECT, () => ledger().createSignedVaultDepositIntent(intent("11")))
    ).rejects.toMatchObject({
      code: "VAULT_EXPOSURE_CAP",
      details: { vaultAddress: VAULT },
    });
    // The cross-tenant sum is proven by the event, not by the response body.
    expect(ledgerWriteEvents().at(-1)).toMatchObject({ exposure: "90", projected: "101" });
    // Landing exactly on the ceiling is admitted (strict comparison).
    await asTenant(ORG, PROJECT, () => ledger().createSignedVaultDepositIntent(intent("10")));

    expect((await ledgerRows()).map((row) => row.amount_requested).sort()).toEqual(["10", "90"]);
  });

  it("hands the tenant-stamped transaction back with its identity intact", async () => {
    // The aggregate widens its own read to the system identity with a
    // transaction-local set_config (migration 0101). A leak would let every
    // statement after it in the same ledger transaction read across
    // organizations, so the caller's identity must come back exactly as it
    // went in, and a tenant read right after must still be tenant-scoped.
    await asTenant(ORG_OTHER, PROJECT_OTHER, () =>
      ledger().createSignedVaultDepositIntent(otherTenantIntent("90"))
    );

    const observed = await asTenant(ORG, PROJECT, () =>
      getDb(env).transaction(async (transaction) => {
        const client = asTransactionalClient(transaction);
        const exposure = await createPostgresEarnMovementsRepository(
          client
        ).sumVaultDepositExposure({
          environment: "sandbox",
          provider: "kamino",
          vaultAddress: VAULT,
        });
        const identity = await client
          .prepare(
            `SELECT current_setting('app.tenant_isolation_identity') AS identity,
                    current_setting('app.tenant_isolation_organization_id') AS organization_id,
                    current_setting('app.tenant_isolation_actor') AS actor`
          )
          .first<{ identity: string; organization_id: string; actor: string }>();
        const visible = await client
          .prepare("SELECT count(*)::int AS n FROM earn_movements WHERE vault_address = ?")
          .bind(VAULT)
          .first<{ n: number }>();
        return { exposure, identity, visibleRows: Number(visible?.n ?? 0) };
      })
    );

    expect(observed.exposure).toBe("90");
    expect(observed.identity).toEqual({ identity: "tenant", organization_id: ORG, actor: "" });
    // ORG's own identity is back: the other organization's row is hidden again.
    expect(observed.visibleRows).toBe(0);
  });

  it("answers a replay from its recorded row without re-deciding the cap", async () => {
    const first = intent("100");
    const created = await asTenant(ORG, PROJECT, () =>
      ledger().createSignedVaultDepositIntent(first)
    );
    expect(created.replayed).toBe(false);
    logEvent.mockClear();

    // The vault is now full; a retry of the SAME request is the same deposit,
    // not a new one, and must come back as the replay rather than a 409.
    const replayed = await asTenant(ORG, PROJECT, () =>
      ledger().createSignedVaultDepositIntent({
        ...first,
        signature: "earn-gate-signature-retry",
        signedTransaction: "earn-gate-transaction-retry",
      })
    );
    expect(replayed).toMatchObject({ replayed: true, movement: { id: created.movement.id } });
    expect(ledgerWriteEvents()).toEqual([]);
  });

  it("only observes in shadow mode: both deposits land and the overshoot is on the event", async () => {
    env.EARN_VOLUME_CAPS_ENFORCED = undefined;

    await asTenant(ORG, PROJECT, () => ledger().createSignedVaultDepositIntent(intent("60")));
    await asTenant(ORG, PROJECT, () => ledger().createSignedVaultDepositIntent(intent("60")));

    expect((await ledgerRows()).map((row) => row.amount_requested)).toEqual(["60", "60"]);
    expect(ledgerWriteEvents().at(-1)).toMatchObject({
      would_block: true,
      enforced: false,
      exposure: "60",
      projected: "120",
    });
  });
});
