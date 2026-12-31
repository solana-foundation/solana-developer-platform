import { readFileSync } from "node:fs";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import {
  createPostgresEarnMovementsRepository,
  queuedFulfillmentMovementId,
} from "@/db/repositories/earn-movements.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import {
  holdQueuedWithdrawalPdaLease,
  reserveAsyncEscrowRecovery,
} from "@/services/earn/async-custody";
import { recordSignedWalletQueuedRequest } from "@/services/earn/vault-queued-withdraw.service";
import { reconcileEarnVaultQueuedWithdrawals } from "@/services/earn/vault-queued-withdrawal-reconciliation.service";
import {
  ENVIRONMENT_CLUSTER_CASES,
  enableCorroboratingTestRpc,
  installClusterRpcResponder,
} from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import { deferred } from "@/test/helpers/deferred";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { readEarnRecoveryHealth } from "./earn-recovery-health.repository";
import {
  type CreateSignedQueuedWithdrawalRequestInput,
  createPostgresEarnVaultWithdrawalRequestsRepository,
  type EarnVaultWithdrawalRequestsRepository,
} from "./earn-vault-withdrawal-requests.repository";

const ORG = "org_queued_withdrawal_repo";
const OTHER_ORG = "org_queued_withdrawal_repo_other";
const USER = "usr_queued_withdrawal_repo";
const PROJECT = "prj_queued_withdrawal_repo";
const OTHER_PROJECT = "prj_queued_withdrawal_repo_other";
const WALLET = "cwlt_queued_withdrawal_repo";
const OWNER = "7YfVedaQueueOwner111111111111111111111111111";
const VAULT = "8VfVedaQueueVault111111111111111111111111111";
const TOKEN_MINT = "9VfVedaQueueToken111111111111111111111111111";
const SHARE_MINT = "AVfVedaQueueShare111111111111111111111111111";
const INTERMEDIATE_MINT = "BVfHastraWylds1111111111111111111111111111";
const POSITION = "earn_position_queued_withdrawal_repo";
const OWNER_POSITION = "earn_position_queued_withdrawal_repo_external";
const OTHER_OWNER_POSITION = "earn_position_queued_withdrawal_repo_other_external";
const OWNER_ADDRESS = "CVfExternalQueueOwner11111111111111111111111";
const EXPOSURE_KEY = { environment: "sandbox", provider: "veda", vaultAddress: VAULT } as const;

describe("Earn queued withdrawal repository", () => {
  let repository: EarnVaultWithdrawalRequestsRepository;
  let sequence = 0;

  describe("canonical wallet build storage", () => {
    async function directBuild() {
      return createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
        id: "earn_wallet_transaction_storage_test",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "veda",
        direction: "deposit",
        ownerAddress: OWNER_ADDRESS,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        label: "Storage test",
        denomination: TOKEN_MINT,
        amountRequested: "1",
        createsShareAccount: false,
        unsignedTransaction: "AQ==",
        lastValidBlockHeight: "20000",
      });
    }

    async function queuedBuild(
      input: { positionId?: string; custodyWalletId?: string; ownerAddress?: string } = {}
    ) {
      return repository.createWalletTransaction({
        id: "earn_wallet_withdrawal_request_transaction_storage_test",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "veda",
        positionId: input.positionId ?? OWNER_POSITION,
        custodyWalletId: input.custodyWalletId,
        action: "request",
        ownerAddress: input.ownerAddress ?? OWNER_ADDRESS,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        requestAddress: "StorageQueueRequestAddress111111111111111111",
        shares: "1",
        quotedAssets: "0.99",
        shareDecimals: 6,
        assetDecimals: 6,
        discountBps: 25,
        maturityTimestamp: "1700000060",
        deadlineTimestamp: "1700000120",
        unsignedTransaction: "AQ==",
        lastValidBlockHeight: "20000",
        currentBlockHeight: "10000",
      });
    }

    it("uses physical tables with forced tenant RLS", async () => {
      const result = await getDb(env).queryMany<{
        relname: string;
        relkind: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relkind, relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE relname IN ('earn_wallet_transactions',
                            'earn_wallet_withdrawal_request_transactions')
            ORDER BY relname`
      );
      expect(result).toHaveLength(2);
      expect(
        result.every((row) => row.relkind === "r" && row.relrowsecurity && row.relforcerowsecurity)
      ).toBe(true);
    });

    it("rejects nonpositive deposits and incomplete consumption claims", async () => {
      const direct = await directBuild();
      const queued = await queuedBuild();
      const db = getDb(env);
      await expect(
        db.execute("UPDATE earn_wallet_transactions SET amount_requested = '0' WHERE id = ?", [
          direct.id,
        ])
      ).rejects.toThrow(/check constraint/i);
      for (const [table, id, consumed] of [
        ["earn_wallet_transactions", direct.id, "movement_id"],
        ["earn_wallet_withdrawal_request_transactions", queued.id, "consumed_action_id"],
      ]) {
        await expect(
          db.execute(`UPDATE ${table} SET ${consumed} = 'missing' WHERE id = ?`, [id])
        ).rejects.toThrow(/check constraint/i);
      }
    });

    it("retains the owner position claim in both directions", async () => {
      const built = await queuedBuild();
      await expect(
        getDb(env).execute(
          "UPDATE earn_wallet_withdrawal_request_transactions SET owner_address = ? WHERE id = ?",
          [OWNER, built.id]
        )
      ).rejects.toThrow(/foreign key/i);
      await expect(
        getDb(env).execute("UPDATE earn_positions SET owner_address = ? WHERE id = ?", [
          OWNER,
          OWNER_POSITION,
        ])
      ).rejects.toThrow(/foreign key/i);
    });

    it("binds custody builds to their exact wallet, position, project and instrument", async () => {
      const built = await queuedBuild({
        positionId: POSITION,
        custodyWalletId: WALLET,
        ownerAddress: OWNER,
      });
      expect(
        await getDb(env).queryOne(
          "SELECT custody_wallet_id, owner_address, position_owner_address FROM earn_wallet_withdrawal_request_transactions WHERE id = ?",
          [built.id]
        )
      ).toEqual({ custody_wallet_id: WALLET, owner_address: OWNER, position_owner_address: null });
      for (const [column, value] of [
        ["position_id", OWNER_POSITION],
        ["project_id", OTHER_PROJECT],
        ["owner_address", OWNER_ADDRESS],
        ["token_mint", SHARE_MINT],
        ["share_mint", TOKEN_MINT],
        ["provider", "hastra"],
        ["environment", "production"],
        ["vault_address", SHARE_MINT],
      ])
        await expect(
          getDb(env).execute(
            `UPDATE earn_wallet_withdrawal_request_transactions SET ${column} = ? WHERE id = ?`,
            [value, built.id]
          )
        ).rejects.toThrow(/custody source|foreign key/i);
      await expect(
        getDb(env).execute("UPDATE earn_positions SET vault_address = ? WHERE id = ?", [
          TOKEN_MINT,
          POSITION,
        ])
      ).rejects.toThrow(/foreign key/i);
    });

    it("scopes discovery builds to the wallet's organization, project and environment even for system writers", async () => {
      const db = getDb(env);
      const strategy = await createPostgresEarnRepository(db).upsertStrategy({
        observedAt: new Date().toISOString(),
        provider: "veda",
        providerReference: VAULT,
        name: "Custody discovery",
        sourceKind: "defi",
        underlyingSource: null,
        depositMints: [TOKEN_MINT],
        shareMint: SHARE_MINT,
        apyType: "variable",
        currentApy: "0.04",
        liquidityTerm: "instant",
        redemptionDelayDays: null,
        riskMetadata: {},
        status: "active",
        hostCluster: "devnet",
        environment: "sandbox",
      });
      if (strategy === null) throw new Error("Missing strategy fixture");
      const built = await queuedBuild({
        positionId: POSITION,
        custodyWalletId: WALLET,
        ownerAddress: OWNER,
      });
      await db.execute(
        "UPDATE earn_wallet_withdrawal_request_transactions SET position_id = NULL, strategy_id = ? WHERE id = ?",
        [strategy.id, built.id]
      );
      await expect(
        runWithSystemDatabaseIdentity("test:queued-source-binding", () =>
          db.execute(
            "UPDATE earn_wallet_withdrawal_request_transactions SET project_id = ? WHERE id = ?",
            [`${PROJECT}_production`, built.id]
          )
        )
      ).rejects.toThrow(/custody source/i);
      for (const [suffix, organizationId, projectId] of [
        ["foreign", OTHER_ORG, OTHER_PROJECT],
        ["other_project", ORG, `${PROJECT}_production`],
      ]) {
        const walletId = `cwlt_discovery_${suffix}`;
        if (suffix === "foreign") {
          await seedManagedCustodyWallet(db, {
            organizationId,
            projectId,
            provider: "local",
            id: walletId,
            publicKey: OWNER,
          });
          await expect(
            runWithSystemDatabaseIdentity("test:queued-source-binding", () =>
              db.execute(
                "UPDATE earn_wallet_withdrawal_request_transactions SET custody_wallet_id = ? WHERE id = ?",
                [walletId, built.id]
              )
            )
          ).rejects.toThrow(/custody source/i);
        }
        await seedUnreadPrivyWallet(db, {
          organizationId,
          projectId,
          createdBy: USER,
          custodyWalletId: `${walletId}_connection`,
          walletId: `${walletId}_connection`,
          publicKey: OWNER,
        });
        await expect(
          runWithSystemDatabaseIdentity("test:queued-source-binding", () =>
            db.execute(
              "UPDATE earn_wallet_withdrawal_request_transactions SET custody_wallet_id = ? WHERE id = ?",
              [`${walletId}_connection`, built.id]
            )
          )
        ).rejects.toThrow(/custody source/i);
      }
      await seedUnreadPrivyWallet(db, {
        organizationId: ORG,
        projectId: PROJECT,
        createdBy: USER,
        custodyWalletId: "cwlt_queue_connection",
        walletId: "queue_connection",
        publicKey: OWNER,
      });
      expect(
        await runWithSystemDatabaseIdentity("test:queued-source-binding", () =>
          db.execute(
            "UPDATE earn_wallet_withdrawal_request_transactions SET custody_wallet_id = 'cwlt_queue_connection' WHERE id = ?",
            [built.id]
          )
        )
      ).toBe(1);
      await expect(
        runWithSystemDatabaseIdentity("test:queued-source-binding", () =>
          db.execute(
            "UPDATE earn_wallet_withdrawal_request_transactions SET environment = 'production' WHERE id = ?",
            [built.id]
          )
        )
      ).rejects.toThrow(/custody source/i);
    });

    it("re-checks a build's custody source only when a column it binds changes", async () => {
      const db = getDb(env);
      const built = await queuedBuild({
        positionId: POSITION,
        custodyWalletId: WALLET,
        ownerAddress: OWNER,
      });
      // The wallet no longer matches the build, so any re-check would refuse it.
      await db.execute("UPDATE custody_wallets SET public_key = ? WHERE id = ?", [
        OWNER_ADDRESS,
        WALLET,
      ]);

      expect(
        await db.execute(
          "UPDATE earn_wallet_withdrawal_request_transactions SET updated_at = sdp_iso_now() WHERE id = ?",
          [built.id]
        )
      ).toBe(1);
      await expect(
        db.execute(
          "UPDATE earn_wallet_withdrawal_request_transactions SET owner_address = owner_address WHERE id = ?",
          [built.id]
        )
      ).rejects.toThrow(/custody source/i);
    });

    it("retains row locks, update counts and irreversible execution guards", async () => {
      const built = await directBuild();
      await getDb(env).transaction(async (tx) => {
        const locked = await tx
          .prepare(
            "SELECT unsigned_transaction FROM earn_wallet_transactions WHERE id = ? FOR UPDATE"
          )
          .bind(built.id)
          .first<{ unsigned_transaction: string }>();
        expect(locked?.unsigned_transaction).toBe("AQ==");
        expect(
          await tx
            .prepare("UPDATE earn_wallet_transactions SET operation_only = TRUE WHERE id = ?")
            .bind(built.id)
            .run()
        ).toBe(1);
        expect(
          await tx
            .prepare("SELECT operation_only FROM earn_wallet_transactions WHERE id = ?")
            .bind(built.id)
            .first<{ operation_only: boolean }>()
        ).toEqual({ operation_only: true });
        expect(
          await tx
            .prepare("UPDATE earn_wallet_transactions SET label = 'Updated' WHERE id = ?")
            .bind(built.id)
            .run()
        ).toBe(1);
      });
      expect(
        (
          await createPostgresEarnWalletTransactionsRepository(getDb(env)).getById({
            organizationId: ORG,
            transactionId: built.id,
          })
        )?.label
      ).toBe("Updated");
      await expect(
        getDb(env)
          .prepare("UPDATE earn_wallet_transactions SET operation_only = FALSE WHERE id = ?")
          .bind(built.id)
          .run()
      ).rejects.toThrow(/irreversible/i);
    });

    it("supports queued ON CONFLICT and projects the same signed consumption", async () => {
      const built = await queuedBuild();
      const insertable = await getDb(env).queryMany<{ name: string }>(
        `SELECT quote_ident(attname) AS name FROM pg_attribute
          WHERE attrelid = 'earn_wallet_withdrawal_request_transactions'::regclass
            AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`
      );
      const columns = insertable.map((column) => column.name).join(", ");
      const duplicate = await getDb(env)
        .prepare(`INSERT INTO earn_wallet_withdrawal_request_transactions (${columns})
          SELECT ${columns} FROM earn_wallet_withdrawal_request_transactions WHERE id = ?
          ON CONFLICT DO NOTHING RETURNING *`)
        .bind(built.id)
        .first();
      expect(duplicate).toBeNull();
      const recorded = await repository.createSignedRequest(
        requestInput({
          requestAddress: built.request_address,
          positionId: OWNER_POSITION,
          custodyWalletId: null,
          ownerAddress: OWNER_ADDRESS,
          pdaLeaseToken: built.id,
          walletTransactionId: built.id,
        })
      );
      const consumed = await getDb(env)
        .prepare(
          "SELECT consumed_action_id FROM earn_wallet_withdrawal_request_transactions WHERE id = ?"
        )
        .bind(built.id)
        .first<{ consumed_action_id: string }>();
      expect(consumed?.consumed_action_id).toBe(recorded.action.id);
      expect(
        (
          await repository.getWalletTransaction({
            organizationId: ORG,
            transactionId: built.id,
          })
        )?.consumed_action_id
      ).toBe(recorded.action.id);
    });

    it("cannot read or update another tenant through either canonical name", async () => {
      const direct = await directBuild();
      const queued = await queuedBuild();
      await runWithTenantDatabaseIdentity({ organizationId: OTHER_ORG }, async () => {
        for (const [table, id] of [
          ["earn_wallet_transactions", direct.id],
          ["earn_wallet_withdrawal_request_transactions", queued.id],
        ]) {
          const db = getDb(env);
          expect(
            await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first()
          ).toBeNull();
          expect(
            await db
              .prepare(`UPDATE ${table} SET operation_only = TRUE WHERE id = ?`)
              .bind(id)
              .run()
          ).toBe(0);
        }
      });
    });
  });

  beforeAll(async () => {
    await seedTestDatabase(env);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  beforeEach(async () => {
    const db = getDb(env);
    // The mixed-version guard intentionally refuses DELETE on an active provider hold.
    await db.execute(
      "TRUNCATE earn_vault_withdrawal_request_reservations, earn_vault_withdrawal_request_pda_leases"
    );
    for (const table of [
      "earn_wallet_withdrawal_request_transactions",
      "operation_attempts",
      "operations",
      "earn_vault_withdrawal_request_actions",
      "earn_movements",
      "earn_vault_withdrawal_requests",
      "earn_positions",
      "custody_async_transactions",
      "custody_wallets",
      "custody_connections",
      "provider_credentials",
      "projects",
      "organizations",
      "users",
    ]) {
      await db.prepare(`DELETE FROM ${table}`).run();
    }
    await db
      .prepare(
        `INSERT INTO users (id, email, email_verified, status)
         VALUES (?, 'queued-withdrawal-repo@example.com', 1, 'active')`
      )
      .bind(USER)
      .run();
    await db
      .prepare(
        `INSERT INTO organizations (id, name, slug, tier, status) VALUES
          (?, 'Queued Withdrawal Repo', 'queued-withdrawal-repo', 'enterprise', 'active'),
          (?, 'Queued Withdrawal Other', 'queued-withdrawal-other', 'enterprise', 'active')`
      )
      .bind(ORG, OTHER_ORG)
      .run();
    await seedDefaultProjects(db, {
      organizationId: ORG,
      createdBy: USER,
      members: [],
      ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
    });
    await seedDefaultProjects(db, {
      organizationId: OTHER_ORG,
      createdBy: USER,
      members: [],
      ids: { sandbox: OTHER_PROJECT, production: `${OTHER_PROJECT}_production` },
    });
    await seedManagedCustodyWallet(db, {
      organizationId: ORG,
      projectId: PROJECT,
      provider: "local",
      id: WALLET,
      publicKey: OWNER,
    });
    await db
      .prepare(
        `INSERT INTO earn_positions (
           id, organization_id, project_id, environment, provider, kind,
           custody_wallet_id, vault_address, share_mint, token_mint, label,
           activated_at
         ) VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, ?, ?,
                   'Veda queued vault', sdp_iso_now())`
      )
      .bind(POSITION, ORG, PROJECT, WALLET, VAULT, SHARE_MINT, TOKEN_MINT)
      .run();
    await db
      .prepare(
        `INSERT INTO earn_positions (
           id, organization_id, project_id, environment, provider, kind,
           owner_address, vault_address, share_mint, token_mint, label,
           activated_at
         ) VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, ?, ?,
                   'External Veda queued vault', sdp_iso_now())`
      )
      .bind(OWNER_POSITION, ORG, PROJECT, OWNER_ADDRESS, VAULT, SHARE_MINT, TOKEN_MINT)
      .run();
    await db
      .prepare(
        `INSERT INTO earn_positions (
           id, organization_id, project_id, environment, provider, kind,
           owner_address, vault_address, share_mint, token_mint, label,
           activated_at
         ) VALUES (?, ?, ?, 'sandbox', 'veda', 'vault_direct', ?, ?, ?, ?,
                   'Other external Veda queued vault', sdp_iso_now())`
      )
      .bind(
        OTHER_OWNER_POSITION,
        OTHER_ORG,
        OTHER_PROJECT,
        OWNER_ADDRESS,
        VAULT,
        SHARE_MINT,
        TOKEN_MINT
      )
      .run();
    repository = createPostgresEarnVaultWithdrawalRequestsRepository(db);
    sequence = 0;
  });

  function requestInput(
    overrides: Partial<CreateSignedQueuedWithdrawalRequestInput> = {}
  ): CreateSignedQueuedWithdrawalRequestInput {
    sequence += 1;
    return {
      requestId: `earn_vault_withdrawal_request_${sequence}`,
      actionId: `earn_vault_withdrawal_action_${sequence}`,
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "veda",
      positionId: POSITION,
      custodyWalletId: WALLET,
      ownerAddress: OWNER,
      vaultAddress: VAULT,
      tokenMint: TOKEN_MINT,
      shareMint: SHARE_MINT,
      requestAddress: `QueueRequestAddress${String(sequence).padStart(20, "1")}`,
      mechanism: "solver_queue",
      shares: "10",
      quotedAssets: "9.9",
      shareDecimals: 6,
      assetDecimals: 6,
      discountBps: 25,
      maturityTimestamp: "1700000060",
      deadlineTimestamp: "1700000120",
      signature: `queued-request-signature-${sequence}`,
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
      clientRequestId: `queued-request-key-${sequence}`,
      idempotencyFingerprint: `queued-request-fingerprint-${sequence}`,
      pdaLeaseToken: `earn_vault_withdrawal_reservation_test_${sequence}`,
      createdBy: USER,
      ...overrides,
    };
  }

  async function reserveInput(
    input: CreateSignedQueuedWithdrawalRequestInput
  ): Promise<CreateSignedQueuedWithdrawalRequestInput> {
    await repository.acquireRequestReservation({
      id: input.pdaLeaseToken,
      organizationId: input.organizationId,
      projectId: input.projectId,
      environment: input.environment,
      provider: input.provider,
      vaultAddress: input.vaultAddress,
      ownerAddress: input.ownerAddress,
      requestAddress: input.requestAddress,
      clientRequestId: input.clientRequestId,
      idempotencyFingerprint: input.idempotencyFingerprint,
      expiresAt: "2099-01-01T00:00:00.000Z",
      mechanism: input.mechanism,
    });
    return input;
  }

  async function createRequest(overrides: Partial<CreateSignedQueuedWithdrawalRequestInput> = {}) {
    const input = await reserveInput(requestInput(overrides));
    return repository.createSignedRequest(input);
  }

  async function endReuseEmbargo(requestAddress: string) {
    await getDb(env)
      .prepare(
        `UPDATE earn_vault_withdrawal_request_pda_leases
            SET expires_at = '2000-01-01T00:00:00.000Z',
                reuse_not_before = '2000-01-01T00:00:00.000Z'
          WHERE environment = 'sandbox' AND request_address = ?`
      )
      .bind(requestAddress)
      .run();
  }

  async function fundCustodyPosition(
    requestedAmount: string,
    settledAt = "2026-08-01T00:00:00.000Z"
  ) {
    const ledger = createPostgresEarnMovementsRepository(getDb(env));
    const { movement } = await ledger.createSignedVaultDepositIntent({
      ...EXPOSURE_KEY,
      organizationId: ORG,
      projectId: PROJECT,
      custodyWalletId: WALLET,
      sourceAddress: OWNER,
      shareMint: SHARE_MINT,
      tokenMint: TOKEN_MINT,
      label: "Veda queued vault",
      requestedAmount,
      signature: `queued-deposit-${settledAt}`,
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
      requestId: `queued-deposit-key-${settledAt}`,
      idempotencyFingerprint: `queued-deposit-fingerprint-${settledAt}`,
    });
    expect(
      await ledger.advanceVaultMovement({
        organizationId: ORG,
        movementId: movement.id,
        toStatus: "finalized",
        confirmedAt: settledAt,
        settledAt,
      })
    ).toMatchObject({ position_id: POSITION, status: "finalized" });
    return ledger;
  }

  it("hands a verified creation directly to payout tracking without a signature lookup", async () => {
    const input = await reserveInput(requestInput({ chainFinalized: true }));
    const { request, action } = await repository.createSignedRequest(input);
    expect(action).toMatchObject({
      status: "finalized",
      confirmed_at: expect.any(String),
      settled_at: expect.any(String),
    });
    expect(request.status).toBe("creating");
    const scope = { environment: "sandbox" as const, limit: 10 };
    expect(await repository.claimUnsettledActions(scope)).toHaveLength(0);
    expect((await repository.claimOpenRequests(scope)).map((row) => row.id)).toContain(request.id);
    expect(await repository.createSignedRequest(input)).toMatchObject({
      replayed: true,
      action: { id: action.id, status: "finalized" },
    });
  });

  /** Ledger totals for the positions, counting changes since `changedSince` (default: any). */
  function positionLedgers(positionIds: string[], changedSince = new Date(0).toISOString()) {
    return createPostgresEarnMovementsRepository(getDb(env)).aggregatePositionLedgers({
      organizationId: ORG,
      environment: "sandbox",
      positionIds,
      changedSince,
    });
  }

  it("health separates scheduled reads from fulfillment deadlines and ignores terminal requests", async () => {
    const nowSeconds = Math.floor(Date.now() / 1_000);
    const created = await createRequest({
      maturityTimestamp: String(nowSeconds + 86_400),
      deadlineTimestamp: String(nowSeconds + 172_800),
    });
    const health = async () =>
      Object.fromEntries(
        (await readEarnRecoveryHealth(getDb(env), "sandbox")).map((row) => [
          row.queue,
          row.overdue_seconds,
        ])
      );
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET next_check_at = ?, status = 'pending' WHERE id = ?",
      [new Date(Date.now() + 900_000).toISOString(), created.request.id]
    );
    expect((await health()).queued_delivery).toBe(0);
    expect((await health()).queued_poll).toBe(0);
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET maturity_timestamp = ?, deadline_timestamp = ? WHERE id = ?",
      [String(nowSeconds - 86_400), String(nowSeconds - 3_600), created.request.id]
    );
    expect((await health()).queued_delivery).toBeGreaterThan(3_590);
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET status = 'failed', failure_reason = 'test terminal' WHERE id = ?",
      [created.request.id]
    );
    expect((await health()).queued_delivery).toBe(0);
  });

  it("keeps a far-future protocol deadline in epoch seconds", async () => {
    await createRequest({ deadlineTimestamp: "18446744073709551615" });

    const rows = await readEarnRecoveryHealth(getDb(env), "sandbox");

    expect(rows.find((row) => row.queue === "queued_delivery")?.overdue_seconds).toBe(0);
  });

  it.each(["NaN", "Infinity"])("reports a non-finite protocol deadline (%s)", async (deadline) => {
    const { request } = await createRequest();
    const db = getDb(env);
    await db.execute(
      "UPDATE earn_vault_withdrawal_requests SET deadline_timestamp = ? WHERE id = ?",
      [deadline, request.id]
    );

    const rows = await readEarnRecoveryHealth(db, "sandbox");

    expect(rows.find((row) => row.queue === "queued_delivery")).toMatchObject({
      overdue_seconds: null,
      unreadable_timestamp_count: 1,
    });
  });

  it("rejects null mechanism-required terms at the database boundary", async () => {
    const db = getDb(env);
    const solverRequest = await createRequest();
    for (const column of ["discount_bps", "maturity_timestamp", "deadline_timestamp"] as const) {
      await expect(
        db
          .prepare(`UPDATE earn_vault_withdrawal_requests SET ${column} = NULL WHERE id = ?`)
          .bind(solverRequest.request.id)
          .run()
      ).rejects.toThrow(/earn_vault_withdrawal_requests_mechanism_terms_check/);
    }

    const operatorRequest = await createRequest({
      mechanism: "operator_redemption",
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "10.25",
      quotedAssets: "10.25",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    });
    for (const column of ["intermediate_mint", "intermediate_amount"] as const) {
      await expect(
        db
          .prepare(`UPDATE earn_vault_withdrawal_requests SET ${column} = NULL WHERE id = ?`)
          .bind(operatorRequest.request.id)
          .run()
      ).rejects.toThrow(/earn_vault_withdrawal_requests_mechanism_terms_check/);
    }
  });

  it("replays an identical create and rejects a divergent use of the same key", async () => {
    const input = await reserveInput(requestInput());
    const first = await repository.createSignedRequest(input);
    const replay = await repository.createSignedRequest({
      ...input,
      requestId: "earn_vault_withdrawal_request_loser",
      actionId: "earn_vault_withdrawal_action_loser",
    });
    expect(first.replayed).toBe(false);
    expect(replay).toMatchObject({
      replayed: true,
      request: { id: first.request.id },
      action: { id: first.action.id },
    });
    await expect(
      repository.createSignedRequest({ ...input, idempotencyFingerprint: "different" })
    ).rejects.toThrow(/different request payload/i);
    await expect(
      repository.createSignedRequest({
        ...input,
        projectId: `${PROJECT}_production`,
      })
    ).rejects.toThrow(/different request payload/i);
  });

  it("returns the winner to concurrent identical request submissions", async () => {
    const winnerInput = requestInput();
    const loserInput = {
      ...winnerInput,
      requestId: "earn_vault_withdrawal_request_concurrent_loser",
      actionId: "earn_vault_withdrawal_action_concurrent_loser",
      signature: "queued-request-signature-concurrent-loser",
    };
    await reserveInput(winnerInput);
    const results = await Promise.all([
      repository.createSignedRequest(winnerInput),
      repository.createSignedRequest(loserInput),
    ]);
    expect(results.filter(({ replayed }) => replayed)).toHaveLength(1);
    expect(new Set(results.map(({ request }) => request.id))).toEqual(
      new Set([results[0]?.request.id])
    );
    expect(new Set(results.map(({ action }) => action.id))).toEqual(
      new Set([results[0]?.action.id])
    );
  });

  it("lets a definitively failed create reuse its provider PDA", async () => {
    const first = await createRequest();
    const failed = await repository.failActionAndRecoverRequest({
      actionId: first.action.id,
      organizationId: ORG,
      failureCode: "TRANSACTION_FAILED",
      failureReason: "simulation rejected",
    });
    expect(failed).toMatchObject({
      action: { status: "failed", failure_reason: "simulation rejected" },
      request: { status: "failed", failure_reason: "simulation rejected" },
    });

    const retryInput = requestInput({ requestAddress: first.request.request_address });
    await reserveInput(retryInput);
    const retry = await repository.createSignedRequest(retryInput);
    expect(retry.request.id).not.toBe(first.request.id);
    await expect(
      repository.getByAddress({
        environment: "sandbox",
        provider: "veda",
        requestAddress: first.request.request_address,
      })
    ).resolves.toMatchObject({ id: retry.request.id });
  });

  it("retains proof of an open par request after its PDA and history disappear", async () => {
    const created = await createRequest({
      mechanism: "operator_redemption",
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "10.25",
      quotedAssets: "10.25",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    });
    // The previous image does not know the new column. Its status write alone
    // must retain the same proof during a rolling deployment.
    const pending = await getDb(env)
      .prepare(
        "UPDATE earn_vault_withdrawal_requests SET status = 'pending' WHERE id = ? RETURNING *"
      )
      .bind(created.request.id)
      .first();
    expect(pending).toMatchObject({
      provider_state_observed: true,
      nonce: null,
      creation_timestamp: null,
    });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "closed_or_unknown",
    });
    await expect(
      repository.failActionAndRecoverRequest({
        actionId: created.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_FAILED",
        failureReason: "missing history",
      })
    ).rejects.toThrow(/changed before action failure recovery/);
    await expect(
      repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "failed",
        failureReason: "missing history",
      })
    ).resolves.toBeNull();
    expect(
      await getDb(env)
        .prepare(
          "SELECT occupied FROM earn_vault_withdrawal_request_pda_leases WHERE lease_token = ?"
        )
        .bind(created.request.id)
        .first()
    ).toEqual({ occupied: true });
    await expect(
      repository.getActionByClientRequestId({
        organizationId: ORG,
        clientRequestId: created.action.client_request_id,
      })
    ).resolves.toMatchObject({ status: "requested" });
  });

  it("preserves ambiguous legacy par history without manufacturing provider proof", async () => {
    const created = await createRequest({
      mechanism: "operator_redemption",
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "10.25",
      quotedAssets: "10.25",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    });
    await getDb(env)
      .prepare(
        "UPDATE earn_vault_withdrawal_requests SET status = 'closed_or_unknown', provider_state_observed = NULL WHERE id = ?"
      )
      .bind(created.request.id)
      .run();
    await expect(
      repository.failActionAndRecoverRequest({
        actionId: created.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_FAILED",
        failureReason: "missing history",
      })
    ).rejects.toThrow(/changed before action failure recovery/);
    await expect(
      repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
      })
    ).resolves.toMatchObject({ status: "closed_or_unknown", provider_state_observed: null });
  });

  it("can recover a legacy creating intent whose provider was never observed", async () => {
    const created = await createRequest();
    await getDb(env)
      .prepare(
        "UPDATE earn_vault_withdrawal_requests SET provider_state_observed = NULL WHERE id = ?"
      )
      .bind(created.request.id)
      .run();
    await expect(
      repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "closed_or_unknown",
      })
    ).resolves.toMatchObject({ provider_state_observed: false });
    await expect(
      repository.failActionAndRecoverRequest({
        actionId: created.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_EXPIRED",
        failureReason: "corroborated absence",
      })
    ).resolves.toMatchObject({ request: { status: "failed" } });
  });

  it.each(["requested", "submitted"] as const)(
    "requires new, spaced absence evidence for an upgraded %s create",
    async (status) => {
      const created = await createRequest();
      if (status === "submitted") {
        await repository.advanceAction({
          actionId: created.action.id,
          organizationId: ORG,
          toStatus: status,
        });
      }
      const db = getDb(env);
      await db
        .prepare(
          "UPDATE earn_vault_withdrawal_request_actions SET unknown_signature_observed_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
        )
        .bind(created.action.id)
        .run();
      const evidence = {
        actionId: created.action.id,
        organizationId: ORG,
        evidence: "absent_creation",
      } as const;
      await expect(repository.observeExpiredUnknownSignature(evidence)).resolves.toBe("first");
      await expect(repository.observeExpiredUnknownSignature(evidence)).resolves.toBe("first");
      await db
        .prepare(
          "UPDATE earn_vault_withdrawal_request_actions SET absent_creation_observed_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
        )
        .bind(created.action.id)
        .run();
      await expect(repository.observeExpiredUnknownSignature(evidence)).resolves.toBe("repeat");
      const failed = await repository.failActionAndRecoverRequest({
        actionId: created.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_EXPIRED",
        failureReason: "corroborated expiry",
      });
      expect(failed).toMatchObject({
        action: { status: "failed", failure_code: "TRANSACTION_EXPIRED" },
        request: { status: "failed", failure_code: "TRANSACTION_EXPIRED" },
      });
      await expect(repository.observeExpiredUnknownSignature(evidence)).resolves.toBe("gone");
      const retry = requestInput({ requestAddress: created.request.request_address });
      await reserveInput(retry);
      await expect(repository.createSignedRequest(retry)).resolves.toMatchObject({
        replayed: false,
      });
    }
  );

  it("replays the observation-column expansion without changing existing intents", async () => {
    const created = await createRequest();
    const migration = readFileSync(
      new URL(
        "../migrations/postgres/0212_earn_queue_absent_creation_observation.sql",
        import.meta.url
      ),
      "utf8"
    );
    const rollback = new Error("rollback migration fixture");
    await expect(
      getDb(env).transaction(async (tx) => {
        await tx.execute(
          "ALTER TABLE earn_vault_withdrawal_request_actions DROP COLUMN absent_creation_observed_at"
        );
        await tx.execute(migration);
        await tx.execute(migration);
        expect(
          await tx.queryOne(
            "SELECT status, signature, signed_transaction, absent_creation_observed_at FROM earn_vault_withdrawal_request_actions WHERE id = ?",
            [created.action.id]
          )
        ).toMatchObject({
          status: "requested",
          signature: created.action.signature,
          signed_transaction: created.action.signed_transaction,
          absent_creation_observed_at: null,
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it("rolls back the action when failed-create request recovery cannot commit", async () => {
    const created = await createRequest();
    const db = getDb(env);
    await db
      .prepare(
        `ALTER TABLE earn_vault_withdrawal_requests
           DROP CONSTRAINT IF EXISTS test_queued_atomic_create_failure`
      )
      .run();
    await db
      .prepare(
        `ALTER TABLE earn_vault_withdrawal_requests
           ADD CONSTRAINT test_queued_atomic_create_failure
           CHECK (status <> 'failed') NOT VALID`
      )
      .run();
    try {
      await expect(
        repository.failActionAndRecoverRequest({
          actionId: created.action.id,
          organizationId: ORG,
          failureCode: "TRANSACTION_FAILED",
          failureReason: "injected request update failure",
        })
      ).rejects.toThrow(/test_queued_atomic_create_failure/i);
    } finally {
      await db
        .prepare(
          `ALTER TABLE earn_vault_withdrawal_requests
             DROP CONSTRAINT IF EXISTS test_queued_atomic_create_failure`
        )
        .run();
    }
    const state = await db
      .prepare(
        `SELECT action.status AS action_status, request.status AS request_status
           FROM earn_vault_withdrawal_request_actions action
           JOIN earn_vault_withdrawal_requests request
             ON request.id = action.withdrawal_request_id
          WHERE action.id = ?`
      )
      .bind(created.action.id)
      .first<{ action_status: string; request_status: string }>();
    expect(state).toEqual({ action_status: "requested", request_status: "creating" });
    const lease = await db
      .prepare(
        `SELECT occupied FROM earn_vault_withdrawal_request_pda_leases
          WHERE environment = 'sandbox' AND request_address = ?`
      )
      .bind(created.request.request_address)
      .first<{ occupied: boolean }>();
    expect(lease?.occupied).toBe(true);
  });

  it("retains a cross-tenant PDA occupancy claim after the request is recorded", async () => {
    const requestAddress = "SharedQueueRequestAddress111111111111111";
    await repository.acquireRequestReservation({
      id: "earn_vault_withdrawal_reservation_custody",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "veda",
      vaultAddress: VAULT,
      ownerAddress: OWNER,
      requestAddress,
      clientRequestId: "custody-reservation-key",
      idempotencyFingerprint: "custody-reservation-fingerprint",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const recorded = await repository.createSignedRequest(
      requestInput({
        requestAddress,
        pdaLeaseToken: "earn_vault_withdrawal_reservation_custody",
      })
    );
    await repository.releaseRequestReservation({
      id: "earn_vault_withdrawal_reservation_custody",
      organizationId: ORG,
    });
    const occupancy = await getDb(env)
      .prepare(
        `SELECT lease_token, occupied
           FROM earn_vault_withdrawal_request_pda_leases
          WHERE environment = 'sandbox' AND request_address = ?`
      )
      .bind(requestAddress)
      .first<{ lease_token: string; occupied: boolean }>();
    expect(occupancy).toEqual({ lease_token: recorded.request.id, occupied: true });

    await expect(
      runWithTenantDatabaseIdentity({ organizationId: OTHER_ORG }, () =>
        repository.createWalletTransaction({
          id: "earn_wallet_withdrawal_request_transaction_collision",
          organizationId: OTHER_ORG,
          projectId: OTHER_PROJECT,
          environment: "sandbox",
          provider: "veda",
          positionId: "unused-before-lease-conflict",
          action: "request",
          ownerAddress: "BVfOtherQueueOwner11111111111111111111111111",
          vaultAddress: VAULT,
          tokenMint: TOKEN_MINT,
          shareMint: SHARE_MINT,
          requestAddress,
          shares: "1",
          quotedAssets: "0.99",
          shareDecimals: 6,
          assetDecimals: 6,
          discountBps: 25,
          maturityTimestamp: "1700000060",
          deadlineTimestamp: "1700000120",
          unsignedTransaction: "AQ==",
          lastValidBlockHeight: "20000",
          currentBlockHeight: "10000",
        })
      )
    ).rejects.toThrow(/reserves this provider nonce/i);
  });

  it("closes the consume-versus-build race by atomically promoting the shared lease", async () => {
    const requestAddress = "ConcurrentQueueRequestAddress111111111111";
    const build = await repository.createWalletTransaction({
      id: "earn_wallet_withdrawal_request_transaction_winner",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "veda",
      positionId: OWNER_POSITION,
      action: "request",
      ownerAddress: OWNER_ADDRESS,
      vaultAddress: VAULT,
      tokenMint: TOKEN_MINT,
      shareMint: SHARE_MINT,
      requestAddress,
      shares: "1",
      quotedAssets: "0.99",
      shareDecimals: 6,
      assetDecimals: 6,
      discountBps: 25,
      maturityTimestamp: "1700000060",
      deadlineTimestamp: "1700000120",
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "20000",
      currentBlockHeight: "10000",
    });
    const signed = requestInput({
      requestAddress,
      positionId: OWNER_POSITION,
      custodyWalletId: null,
      ownerAddress: OWNER_ADDRESS,
      pdaLeaseToken: build.id,
      walletTransactionId: build.id,
    });
    const [winner, contender] = await Promise.allSettled([
      repository.createSignedRequest(signed),
      repository.acquireRequestReservation({
        id: "earn_vault_withdrawal_reservation_contender",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "veda",
        vaultAddress: VAULT,
        ownerAddress: OWNER_ADDRESS,
        requestAddress,
        clientRequestId: "contender-key",
        idempotencyFingerprint: "contender-fingerprint",
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
    ]);
    expect(winner.status).toBe("fulfilled");
    expect(contender.status).toBe("rejected");
    if (contender.status === "rejected") {
      // Which duplicate guard rejects first depends on statement interleaving:
      // the provider-nonce check or the request-address uniqueness check. Both
      // mean the contender lost the race to the promoted lease.
      expect(String(contender.reason)).toMatch(/provider nonce|provider request address/i);
    }
    const occupancy = await getDb(env)
      .prepare(
        `SELECT lease_token, occupied
           FROM earn_vault_withdrawal_request_pda_leases
          WHERE environment = 'sandbox' AND request_address = ?`
      )
      .bind(requestAddress)
      .first<{ lease_token: string; occupied: boolean }>();
    expect(occupancy).toEqual({ lease_token: signed.requestId, occupied: true });
  });

  it("reports unconsumed builds per environment until the cleanup expires them", async () => {
    await expect(repository.hasUnconsumedWalletBuilds({ environment: "sandbox" })).resolves.toBe(
      false
    );
    await repository.createWalletTransaction({
      id: "earn_wallet_withdrawal_request_transaction_cleanup_gate",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "veda",
      positionId: OWNER_POSITION,
      action: "request",
      ownerAddress: OWNER_ADDRESS,
      vaultAddress: VAULT,
      tokenMint: TOKEN_MINT,
      shareMint: SHARE_MINT,
      requestAddress: "CleanupGateQueueRequest11111111111111111",
      shares: "1",
      quotedAssets: "0.99",
      shareDecimals: 6,
      assetDecimals: 6,
      discountBps: 25,
      maturityTimestamp: "1700000060",
      deadlineTimestamp: "1700000120",
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "100",
      currentBlockHeight: "50",
    });

    // Only outstanding reservations need cleanup; the build remains recoverable.
    await expect(repository.hasUnconsumedWalletBuilds({ environment: "sandbox" })).resolves.toBe(
      true
    );
    await expect(repository.hasUnconsumedWalletBuilds({ environment: "production" })).resolves.toBe(
      false
    );
    await expect(
      repository.cleanupExpiredWalletBuilds({ environment: "sandbox", currentBlockHeight: "101" })
    ).resolves.toBe(1);
    await expect(repository.hasUnconsumedWalletBuilds({ environment: "sandbox" })).resolves.toBe(
      false
    );
    await expect(
      repository.getWalletTransaction({
        organizationId: ORG,
        transactionId: "earn_wallet_withdrawal_request_transaction_cleanup_gate",
      })
    ).resolves.toMatchObject({ unsigned_transaction: "AQ==", consumed_action_id: null });
    await expect(
      repository.cleanupExpiredWalletBuilds({
        environment: "sandbox",
        currentBlockHeight: "102",
      })
    ).resolves.toBe(0);
  });

  describe("late wallet submission", () => {
    const clusterRpc = installClusterRpcResponder();
    beforeEach(enableCorroboratingTestRpc);

    async function expiredBuild() {
      return repository.createWalletTransaction({
        id: "earn_wallet_withdrawal_request_transaction_late",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "veda",
        positionId: OWNER_POSITION,
        action: "request",
        ownerAddress: OWNER_ADDRESS,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        requestAddress: "LateQueueRequestAddress1111111111111111",
        shares: "1",
        quotedAssets: "0.99",
        shareDecimals: 6,
        assetDecimals: 6,
        discountBps: 25,
        maturityTimestamp: "1700000060",
        deadlineTimestamp: "1700000120",
        unsignedTransaction: "AQ==",
        lastValidBlockHeight: "100",
        currentBlockHeight: "50",
      });
    }

    function historicalTransaction(signature: string, err: string | null = null) {
      return {
        slot: 123,
        blockTime: 1_700_000_000,
        transaction: {
          message: { accountKeys: [], instructions: [], recentBlockhash: syntheticAddress(0) },
          signatures: [signature],
        },
        meta: {
          err,
          fee: 5_000,
          preBalances: [],
          postBalances: [],
          preTokenBalances: [],
          postTokenBalances: [],
        },
      };
    }

    it("recovers a finalized signed build after cleanup and replays it without RPC", async () => {
      const build = await expiredBuild();
      await repository.cleanupExpiredWalletBuilds({
        environment: "sandbox",
        currentBlockHeight: "101",
      });
      const input = requestInput({
        positionId: OWNER_POSITION,
        custodyWalletId: null,
        ownerAddress: OWNER_ADDRESS,
        requestAddress: build.request_address,
        pdaLeaseToken: build.id,
        walletTransactionId: build.id,
      });
      clusterRpc.answer("getTransaction", historicalTransaction(input.signature));
      const recovered = await runInEnvironmentClusterScope("sandbox", () =>
        recordSignedWalletQueuedRequest(env, repository, input)
      );
      expect(recovered).toMatchObject({
        alreadyFinalized: true,
        replayed: false,
        request: { status: "creating" },
      });
      expect(clusterRpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(2);
      await expect(
        repository.getWalletTransaction({ organizationId: ORG, transactionId: build.id })
      ).resolves.toMatchObject({
        consumed_action_id: recovered.action.id,
      });
      const before = clusterRpc.calls.length;
      const replay = await runInEnvironmentClusterScope("sandbox", () =>
        recordSignedWalletQueuedRequest(env, repository, input)
      );
      expect(replay.replayed).toBe(true);
      expect(replay.request.id).toBe(recovered.request.id);
      expect(clusterRpc.calls).toHaveLength(before);
    });

    it("cannot replace another durable occupancy even with finalized execution", async () => {
      const build = await expiredBuild();
      await repository.cleanupExpiredWalletBuilds({
        environment: "sandbox",
        currentBlockHeight: "101",
      });
      await getDb(env)
        .prepare(
          "INSERT INTO earn_vault_withdrawal_request_pda_leases (environment, request_address, lease_token, expires_at, occupied) VALUES ('sandbox', ?, 'other-durable-request', '9999-12-31T23:59:59.999Z', TRUE)"
        )
        .bind(build.request_address)
        .run();
      const input = requestInput({
        positionId: OWNER_POSITION,
        custodyWalletId: null,
        ownerAddress: OWNER_ADDRESS,
        requestAddress: build.request_address,
        pdaLeaseToken: build.id,
        walletTransactionId: build.id,
      });
      clusterRpc.answer("getTransaction", historicalTransaction(input.signature));
      await expect(
        runInEnvironmentClusterScope("sandbox", () =>
          recordSignedWalletQueuedRequest(env, repository, input)
        )
      ).rejects.toThrow(/no longer owns/);
      expect(
        await getDb(env)
          .prepare(
            "SELECT lease_token, occupied FROM earn_vault_withdrawal_request_pda_leases WHERE environment = 'sandbox' AND request_address = ?"
          )
          .bind(build.request_address)
          .first()
      ).toEqual({ lease_token: "other-durable-request", occupied: true });
      await expect(
        repository.getWalletTransaction({ organizationId: ORG, transactionId: build.id })
      ).resolves.toMatchObject({ consumed_action_id: null });
      await expect(
        repository.getById({
          organizationId: ORG,
          environment: "sandbox",
          withdrawalRequestId: input.requestId,
        })
      ).resolves.toBeNull();
    });

    it.each([
      {
        name: "the transaction is missing",
        transaction: null,
        expectedError: { code: "CONFLICT", statusCode: 409 },
      },
      {
        name: "finalized execution failed",
        transaction: historicalTransaction("request-signature", "AccountNotFound"),
        expectedError: { code: "TRANSACTION_FAILED", statusCode: 400 },
      },
      {
        name: "execution metadata is missing",
        transaction: { ...historicalTransaction("request-signature"), meta: null },
        expectedError: { code: "CONFLICT", statusCode: 409 },
      },
    ])("preserves an expired build when $name", async ({ transaction, expectedError }) => {
      const build = await expiredBuild();
      await repository.cleanupExpiredWalletBuilds({
        environment: "sandbox",
        currentBlockHeight: "101",
      });
      clusterRpc.respond("getTransaction", () => ({ result: transaction }));
      const input = requestInput({
        signature: "request-signature",
        positionId: OWNER_POSITION,
        custodyWalletId: null,
        ownerAddress: OWNER_ADDRESS,
        requestAddress: build.request_address,
        pdaLeaseToken: build.id,
        walletTransactionId: build.id,
      });
      await expect(
        runInEnvironmentClusterScope("sandbox", () =>
          recordSignedWalletQueuedRequest(env, repository, input)
        )
      ).rejects.toMatchObject(expectedError);
      await expect(
        repository.getWalletTransaction({ organizationId: ORG, transactionId: build.id })
      ).resolves.toMatchObject({ consumed_action_id: null });
      await expect(
        repository.getById({
          organizationId: ORG,
          environment: "sandbox",
          withdrawalRequestId: input.requestId,
        })
      ).resolves.toBeNull();
    });
  });

  it("lets another tenant take over an expired build through the shared PDA lease", async () => {
    const requestAddress = "ExpiredCrossTenantQueueRequest111111111111";
    await repository.createWalletTransaction({
      id: "earn_wallet_withdrawal_request_transaction_expired",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "veda",
      positionId: OWNER_POSITION,
      action: "request",
      ownerAddress: OWNER_ADDRESS,
      vaultAddress: VAULT,
      tokenMint: TOKEN_MINT,
      shareMint: SHARE_MINT,
      requestAddress,
      shares: "1",
      quotedAssets: "0.99",
      shareDecimals: 6,
      assetDecimals: 6,
      discountBps: 25,
      maturityTimestamp: "1700000060",
      deadlineTimestamp: "1700000120",
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "100",
      currentBlockHeight: "50",
    });

    const successor = await runWithTenantDatabaseIdentity({ organizationId: OTHER_ORG }, () =>
      repository.createWalletTransaction({
        id: "earn_wallet_withdrawal_request_transaction_successor",
        organizationId: OTHER_ORG,
        projectId: OTHER_PROJECT,
        environment: "sandbox",
        provider: "veda",
        positionId: OTHER_OWNER_POSITION,
        action: "request",
        ownerAddress: OWNER_ADDRESS,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        requestAddress,
        shares: "1",
        quotedAssets: "0.99",
        shareDecimals: 6,
        assetDecimals: 6,
        discountBps: 25,
        maturityTimestamp: "1700000060",
        deadlineTimestamp: "1700000120",
        unsignedTransaction: "Ag==",
        lastValidBlockHeight: "200",
        currentBlockHeight: "101",
      })
    );

    expect(successor).toMatchObject({
      id: "earn_wallet_withdrawal_request_transaction_successor",
      organization_id: OTHER_ORG,
    });
    const rows = await getDb(env)
      .prepare(
        `SELECT organization_id
           FROM earn_wallet_withdrawal_request_transactions
          WHERE environment = 'sandbox' AND request_address = ?
          ORDER BY organization_id`
      )
      .bind(requestAddress)
      .all<{ organization_id: string }>();
    expect(rows.results.map((row) => row.organization_id)).toEqual([ORG, OTHER_ORG].sort());
    const lease = await getDb(env)
      .prepare(
        `SELECT lease_token, occupied
           FROM earn_vault_withdrawal_request_pda_leases
          WHERE environment = 'sandbox' AND request_address = ?`
      )
      .bind(requestAddress)
      .first<{ lease_token: string; occupied: boolean }>();
    expect(lease).toEqual({
      lease_token: "earn_wallet_withdrawal_request_transaction_successor",
      occupied: false,
    });

    const stale = requestInput({
      requestAddress,
      positionId: OWNER_POSITION,
      custodyWalletId: null,
      ownerAddress: OWNER_ADDRESS,
      pdaLeaseToken: "earn_wallet_withdrawal_request_transaction_expired",
      walletTransactionId: "earn_wallet_withdrawal_request_transaction_expired",
    });
    await expect(
      runWithTenantDatabaseIdentity({ organizationId: ORG }, () =>
        repository.createSignedRequest(stale)
      )
    ).rejects.toThrow(/no longer owns its provider nonce/i);
    const staleState = await getDb(env)
      .prepare(
        `SELECT consumed_action_id
           FROM earn_wallet_withdrawal_request_transactions
          WHERE id = 'earn_wallet_withdrawal_request_transaction_expired'`
      )
      .first<{ consumed_action_id: string | null }>();
    expect(staleState?.consumed_action_id).toBeNull();
    await expect(
      repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: stale.requestId,
      })
    ).resolves.toBeNull();

    // Finalized execution may reclaim a transient successor, including one
    // hidden by RLS, but not a durable occupied request.
    const recovered = await runWithTenantDatabaseIdentity({ organizationId: ORG }, () =>
      repository.createSignedRequest({ ...stale, recoverFinalizedWalletBuild: true })
    );
    expect(recovered.request.id).toBe(stale.requestId);
    const occupied = await getDb(env)
      .prepare(
        "SELECT lease_token, occupied FROM earn_vault_withdrawal_request_pda_leases WHERE environment = 'sandbox' AND request_address = ?"
      )
      .bind(requestAddress)
      .first<{ lease_token: string; occupied: boolean }>();
    expect(occupied).toEqual({ lease_token: stale.requestId, occupied: true });
  });

  it("rejects custody signing after its expired lease was replaced", async () => {
    const stale = await reserveInput(requestInput());
    await getDb(env)
      .prepare(
        `UPDATE earn_vault_withdrawal_request_pda_leases
            SET expires_at = '2000-01-01T00:00:00.000Z'
          WHERE environment = ? AND request_address = ?`
      )
      .bind(stale.environment, stale.requestAddress)
      .run();
    await repository.acquireRequestReservation({
      id: "earn_vault_withdrawal_reservation_replacement",
      organizationId: ORG,
      projectId: PROJECT,
      environment: stale.environment,
      provider: stale.provider,
      vaultAddress: stale.vaultAddress,
      ownerAddress: stale.ownerAddress,
      requestAddress: stale.requestAddress,
      clientRequestId: "custody-replacement-key",
      idempotencyFingerprint: "custody-replacement-fingerprint",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

    await expect(repository.createSignedRequest(stale)).rejects.toThrow(
      /no longer owns its provider nonce/i
    );
    const lease = await getDb(env)
      .prepare(
        `SELECT lease_token, occupied
           FROM earn_vault_withdrawal_request_pda_leases
          WHERE environment = ? AND request_address = ?`
      )
      .bind(stale.environment, stale.requestAddress)
      .first<{ lease_token: string; occupied: boolean }>();
    expect(lease).toEqual({
      lease_token: "earn_vault_withdrawal_reservation_replacement",
      occupied: false,
    });
  });

  it("keeps a legacy offset lease active until its actual expiry", async () => {
    const held = await reserveInput(requestInput());

    // The local clock part is an hour behind UTC, but the instant remains an hour ahead.
    const expiry = "replace(sdp_format_timestamp(now() - interval '1 hour'), 'Z', '-02:00')";
    await getDb(env).execute(
      `UPDATE earn_vault_withdrawal_request_pda_leases
          SET expires_at = ${expiry}
        WHERE environment = ? AND request_address = ?`,
      [held.environment, held.requestAddress]
    );
    await getDb(env).execute(
      `UPDATE earn_vault_withdrawal_request_reservations SET expires_at = ${expiry} WHERE id = ?`,
      [held.pdaLeaseToken]
    );

    await repository.cleanupExpiredReservations({ environment: held.environment });
    const retry = requestInput({ requestAddress: held.requestAddress });
    await expect(reserveInput(retry)).rejects.toThrow(/already reserving this provider nonce/i);
    await expect(repository.createSignedRequest(held)).resolves.toMatchObject({
      request: { id: held.requestId },
    });
  });

  it("keeps open obligations ahead of terminal history with settled=false", async () => {
    const terminal = await createRequest();
    await repository.advanceAction({
      actionId: terminal.action.id,
      organizationId: ORG,
      toStatus: "failed",
      failureReason: "never landed",
    });
    await repository.advanceRequest({
      withdrawalRequestId: terminal.request.id,
      organizationId: ORG,
      toStatus: "failed",
      failureReason: "never landed",
    });
    const open = await createRequest();
    await repository.advanceAction({
      actionId: open.action.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    await repository.advanceRequest({
      withdrawalRequestId: open.request.id,
      organizationId: ORG,
      toStatus: "pending",
      nonce: "7",
      creationTimestamp: "1700000000",
    });

    const page = await repository.list({
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      custodyWalletIds: [WALLET],
      settled: false,
      limit: 1,
    });
    expect(page.rows.map(({ id }) => id)).toEqual([open.request.id]);
    expect(page.hasMore).toBe(false);
  });

  it("makes failed cancellation retryable and cancellation reopens the holding", async () => {
    const created = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "expired_cancelable",
      nonce: "8",
      creationTimestamp: "1700000000",
    });
    const cancelInput = {
      actionId: "earn_vault_withdrawal_action_cancel",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox" as const,
      withdrawalRequestId: created.request.id,
      signature: "queued-cancel-signature",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12346",
      clientRequestId: "queued-cancel-key",
      idempotencyFingerprint: "queued-cancel-fingerprint",
      createdBy: USER,
    };
    const cancelling = await repository.createSignedCancel(cancelInput);
    expect((await repository.createSignedCancel(cancelInput)).replayed).toBe(true);
    const retryable = await repository.failActionAndRecoverRequest({
      actionId: cancelling.action.id,
      organizationId: ORG,
      failureCode: "TRANSACTION_EXPIRED",
      failureReason: "blockhash expired",
      nonce: "8",
      creationTimestamp: "1700000000",
      quotedAssets: "9.8",
      maturityTimestamp: "1700000061",
      deadlineTimestamp: "1700000121",
    });
    expect(retryable).toMatchObject({
      action: {
        status: "failed",
        failure_code: "TRANSACTION_EXPIRED",
        failure_reason: "blockhash expired",
      },
      request: {
        status: "expired_cancelable",
        failure_code: null,
        nonce: "8",
        quoted_assets: "9.8",
        maturity_timestamp: "1700000061",
        deadline_timestamp: "1700000121",
      },
    });

    await getDb(env)
      .prepare(
        `UPDATE earn_positions
            SET closed_at = '2026-09-18T00:00:00.000Z',
                updated_at = '2026-09-18T00:00:00.000Z'
          WHERE id = ?`
      )
      .bind(POSITION)
      .run();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "cancelled",
      closingSignature: "queued-cancel-signature",
      nonce: "8",
      cancelledAt: "2026-09-18T01:00:00.000Z",
    });
    const position = await getDb(env)
      .prepare("SELECT closed_at, updated_at FROM earn_positions WHERE id = ?")
      .bind(POSITION)
      .first<{ closed_at: string | null; updated_at: string }>();
    expect(position?.closed_at).toBeNull();
    expect(position?.updated_at).not.toBe("2026-09-18T00:00:00.000Z");
  });

  describe("exact finalized escrow recovery", () => {
    async function recoveryBuild() {
      const created = await createRequest();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: created.request.id,
        toStatus: "expired_cancelable",
        nonce: "7",
        creationTimestamp: "1700000000",
      });
      const build = await repository.createWalletTransaction({
        id: "wallet_exact_escrow_recovery",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "veda",
        custodyWalletId: WALLET,
        positionId: POSITION,
        withdrawalRequestId: created.request.id,
        action: "cancel",
        mechanism: "solver_queue",
        operationOnly: true,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        requestAddress: created.request.request_address,
        unsignedTransaction: "AQ==",
        lastValidBlockHeight: "20000",
      });
      return {
        request: created.request,
        input: {
          actionId: "action_exact_escrow_recovery",
          organizationId: ORG,
          projectId: PROJECT,
          environment: "sandbox" as const,
          withdrawalRequestId: created.request.id,
          signature: "signature_exact_escrow_recovery",
          signedTransaction: "AQ==",
          lastValidBlockHeight: "20000",
          clientRequestId: "attempt_exact_escrow_recovery",
          idempotencyFingerprint: "fingerprint_exact_escrow_recovery",
          walletTransactionId: build.id,
          recoverFinalizedWalletBuild: true,
        },
      };
    }

    it("reserves one escrow for only one provider request before approval", async () => {
      const { request, input } = await recoveryBuild();
      const db = getDb(env);
      const second = await repository.createWalletTransaction({
        id: "competing_recovery",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        provider: "veda",
        custodyWalletId: WALLET,
        positionId: POSITION,
        withdrawalRequestId: request.id,
        action: "cancel",
        mechanism: "solver_queue",
        operationOnly: true,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        requestAddress: request.request_address,
        unsignedTransaction: "Ag==",
        lastValidBlockHeight: "20001",
      });
      const outcomes = await Promise.allSettled(
        [input.walletTransactionId, second.id].map((buildId) =>
          db.transaction((tx) => reserveAsyncEscrowRecovery(tx, input, buildId))
        )
      );
      expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.find((result) => result.status === "rejected")).toMatchObject({
        reason: { details: { reason: "queued_withdrawal_lease_unavailable" } },
      });
    });

    it("reads back when a cancellation in force was accepted, and forgets a failed one", async () => {
      const { request, input } = await recoveryBuild();
      const scope = { organizationId: ORG, environment: "sandbox" as const };
      const requestedAt = async () => {
        const one = await repository.getById({ ...scope, withdrawalRequestId: request.id });
        const [listed] = await repository.getByIds({
          ...scope,
          projectId: PROJECT,
          withdrawalRequestIds: [request.id],
        });
        expect(listed?.cancel_requested_at).toBe(one?.cancel_requested_at);
        return one?.cancel_requested_at;
      };
      // A preparation nobody submitted requests nothing.
      await expect(requestedAt()).resolves.toBeNull();

      const db = getDb(env);
      await db.transaction((tx) =>
        reserveAsyncEscrowRecovery(tx, input, input.walletTransactionId)
      );
      await expect(requestedAt()).resolves.toEqual(expect.any(String));

      const { action } = await repository.createSignedCancel({
        ...input,
        recoverFinalizedWalletBuild: false,
      });
      await expect(requestedAt()).resolves.toBe(action.created_at);

      await repository.failActionAndRecoverRequest({
        actionId: action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_EXPIRED",
        failureReason: "blockhash expired",
      });
      await expect(requestedAt()).resolves.toBeNull();
    });

    it("counts a cancellation from its submission until its operation ends", async () => {
      const { request, input } = await recoveryBuild();
      const db = getDb(env);
      const requestedAt = async () =>
        (
          await repository.getById({
            organizationId: ORG,
            environment: "sandbox",
            withdrawalRequestId: request.id,
          })
        )?.cancel_requested_at;
      const scope = [ORG, PROJECT];
      const buildRef = JSON.stringify({
        kind: "earn.queued_transaction",
        id: input.walletTransactionId,
      });
      const prepare = (id: string) =>
        db.execute(
          `INSERT INTO operations (id, organization_id, project_id, environment, kind, status, intent,
             source, principal, action_principal, request_key, fingerprint, action_id, terms, build_ref)
           VALUES (?, ?, ?, 'sandbox', 'earn.withdraw', 'prepared',
             '{"kind":"earn.withdraw"}', '{}', '{}', '{}', ?, 'fingerprint', 'action', '{}',
             ?::jsonb)`,
          [id, ...scope, `key_${id}`, buildRef]
        );
      const submit = async (id: string, at: string) => {
        await db.execute(
          `INSERT INTO operation_attempts (id, operation_id, organization_id, project_id, environment,
             action_id, action_version, principal, build_ref, execution_requested_at)
           VALUES (?, ?, ?, ?, 'sandbox', 'action', 1, '{}', ?::jsonb, ?)`,
          [`attempt_${id}`, id, ...scope, buildRef, at]
        );
        await db.execute(
          "UPDATE operations SET status = 'queued', next_check_at = now() WHERE id = ?",
          [id]
        );
      };
      await prepare("cancel_first");
      await expect(requestedAt()).resolves.toBeNull();

      const submittedAt = "2026-12-22T12:00:00.000Z";
      await submit("cancel_first", "2026-12-22T12:00:00Z");
      await expect(requestedAt()).resolves.toBe(submittedAt);

      // The first one submitted is under way, by instant: as text, ".500Z" sorts before "Z".
      await prepare("cancel_second");
      await submit("cancel_second", "2026-12-22T12:00:00.500Z");
      await expect(requestedAt()).resolves.toBe(submittedAt);

      // Their signer refused both, so the withdrawal can be cancelled again.
      await db.execute("UPDATE operations SET status = 'failed' WHERE project_id = ?", [PROJECT]);
      await expect(requestedAt()).resolves.toBeNull();

      // An async approval holds the build even between scheduled checks.
      await prepare("exact_escrow_recovery");
      await submit("exact_escrow_recovery", submittedAt);
      await db.transaction((tx) =>
        reserveAsyncEscrowRecovery(tx, input, input.walletTransactionId)
      );
      await db.execute(
        "UPDATE operations SET status = 'awaiting_signature', next_check_at = NULL WHERE id = ?",
        ["exact_escrow_recovery"]
      );
      await expect(requestedAt()).resolves.toBe(submittedAt);
      await repository.createSignedCancel({ ...input, recoverFinalizedWalletBuild: false });
      await expect(requestedAt()).resolves.toBe(submittedAt);
    });

    it("finalizes a verified cancel action while waiting for escrow closure evidence", async () => {
      const { input } = await recoveryBuild();
      const verified = { ...input, recoverFinalizedWalletBuild: false, chainFinalized: true };
      const recorded = await repository.createSignedCancel(verified);
      expect(recorded.action).toMatchObject({
        status: "finalized",
        confirmed_at: expect.any(String),
        settled_at: expect.any(String),
        signature: input.signature,
      });
      expect(recorded.request).toMatchObject({
        status: "cancelling",
        closing_signature: null,
        cancel_signature: input.signature,
      });
      const unsettled = await repository.claimUnsettledActions({
        environment: "sandbox",
        limit: 10,
      });
      expect(unsettled.map((action) => action.id)).not.toContain(input.actionId);
      await expect(repository.createSignedCancel(verified)).resolves.toMatchObject({
        replayed: true,
        action: { id: input.actionId, status: "finalized" },
      });
    });

    it("records the exact already-finalized body without reopening the request", async () => {
      const ledger = await fundCustodyPosition("100");
      const { request, input } = await recoveryBuild();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: request.id,
        toStatus: "cancelled",
        nonce: "7",
        closingSignature: input.signature,
      });
      const recovered = await repository.createSignedCancel(input);
      expect(recovered.action).toMatchObject({
        id: input.actionId,
        action: "cancel",
        status: "finalized",
        signature: input.signature,
      });
      expect(recovered.request).toMatchObject({
        status: "cancelled",
        closing_signature: input.signature,
        cancel_signature: input.signature,
        assets_paid: null,
      });
      expect(recovered.action.settled_at).not.toBeNull();
      expect(
        await repository.getWalletTransaction({
          organizationId: ORG,
          transactionId: input.walletTransactionId,
        })
      ).toMatchObject({ consumed_action_id: input.actionId });
      expect((await repository.createSignedCancel(input)).replayed).toBe(true);
      // Escrow recovery returns shares. It releases no deposit capacity.
      expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("100");
    });

    it.each([
      { projectId: OTHER_PROJECT },
      { lastValidBlockHeight: "20001" },
      { walletTransactionId: undefined },
    ])("refuses finalized recovery without its exact canonical source: %j", async (changed) => {
      const { request, input } = await recoveryBuild();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: request.id,
        toStatus: "cancelled",
        nonce: "7",
        closingSignature: input.signature,
      });
      await expect(repository.createSignedCancel({ ...input, ...changed })).rejects.toThrow(
        "canonical build"
      );
      expect(
        await repository.getActionByClientRequestId({
          organizationId: ORG,
          clientRequestId: input.clientRequestId,
        })
      ).toBeNull();
    });

    it("marks a different verified closing transaction unavailable", async () => {
      const { request, input } = await recoveryBuild();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: request.id,
        toStatus: "cancelled",
        nonce: "7",
        closingSignature: "another_finalized_cancellation",
      });
      await expect(repository.createSignedCancel(input)).rejects.toMatchObject({
        details: { reason: "withdrawal_recovery_unavailable" },
      });
    });

    it("does not treat unknown closure as definitive nonexecution", async () => {
      const { request, input } = await recoveryBuild();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: request.id,
        toStatus: "closed_or_unknown",
      });
      await expect(repository.createSignedCancel(input)).rejects.toMatchObject({
        details: undefined,
      });
      expect(
        await repository.getActionByClientRequestId({
          organizationId: ORG,
          clientRequestId: input.clientRequestId,
        })
      ).toBeNull();
    });

    it("refuses a second action if the build was already consumed", async () => {
      const { request, input } = await recoveryBuild();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: request.id,
        toStatus: "cancelled",
        nonce: "7",
        closingSignature: input.signature,
      });
      await repository.createSignedCancel(input);
      await expect(
        repository.createSignedCancel({
          ...input,
          actionId: "second_recovery_action",
          clientRequestId: "second_recovery_attempt",
        })
      ).rejects.toThrow("different idempotency key");
      expect(
        await repository.getActionByClientRequestId({
          organizationId: ORG,
          clientRequestId: "second_recovery_attempt",
        })
      ).toBeNull();
      expect(
        await repository.getById({
          organizationId: ORG,
          environment: "sandbox",
          withdrawalRequestId: request.id,
        })
      ).toMatchObject({ status: "cancelled", assets_paid: null });
    });

    it("rolls back finalized action metadata if canonical build consumption fails", async () => {
      const { request, input } = await recoveryBuild();
      await repository.advanceRequest({
        organizationId: ORG,
        withdrawalRequestId: request.id,
        toStatus: "cancelled",
        nonce: "7",
        closingSignature: input.signature,
      });
      const db = getDb(env);
      await db
        .prepare(`ALTER TABLE earn_wallet_withdrawal_request_transactions
        ADD CONSTRAINT test_exact_recovery_consumption CHECK (consumed_action_id IS NULL) NOT VALID`)
        .run();
      try {
        await expect(repository.createSignedCancel(input)).rejects.toThrow(
          "test_exact_recovery_consumption"
        );
      } finally {
        await db
          .prepare(`ALTER TABLE earn_wallet_withdrawal_request_transactions
          DROP CONSTRAINT test_exact_recovery_consumption`)
          .run();
      }
      expect(
        await repository.getActionByClientRequestId({
          organizationId: ORG,
          clientRequestId: input.clientRequestId,
        })
      ).toBeNull();
      expect(
        await repository.getById({
          organizationId: ORG,
          environment: "sandbox",
          withdrawalRequestId: request.id,
        })
      ).toMatchObject({ status: "cancelled", cancel_signature: null, assets_paid: null });
      expect(
        await repository.getWalletTransaction({
          organizationId: ORG,
          transactionId: input.walletTransactionId,
        })
      ).toMatchObject({ consumed_action_id: null });
    });
  });

  it("retries operator cancellation, reopens the holding, and embargoes terminal PDA reuse", async () => {
    const requestAddress = "ParRequestAddress11111111111111111111111";
    const created = await createRequest({
      mechanism: "operator_redemption",
      requestAddress,
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "10.25",
      quotedAssets: "10.25",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      creationTimestamp: "1800000000",
    });

    const firstCancel = await repository.createSignedCancel({
      actionId: "earn_vault_withdrawal_action_par_cancel_failed",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      withdrawalRequestId: created.request.id,
      signature: "par-cancel-signature-failed",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12346",
      clientRequestId: "par-cancel-key-failed",
      idempotencyFingerprint: "par-cancel-fingerprint-failed",
      createdBy: USER,
    });
    const recovered = await repository.failActionAndRecoverRequest({
      actionId: firstCancel.action.id,
      organizationId: ORG,
      failureCode: "TRANSACTION_EXPIRED",
      failureReason: "blockhash expired",
    });
    expect(recovered).toMatchObject({
      action: { status: "failed", failure_code: "TRANSACTION_EXPIRED" },
      request: { status: "pending", mechanism: "operator_redemption", failure_code: null },
    });

    const secondCancel = await repository.createSignedCancel({
      actionId: "earn_vault_withdrawal_action_par_cancel_final",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      withdrawalRequestId: created.request.id,
      signature: "par-cancel-signature-final",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12347",
      clientRequestId: "par-cancel-key-final",
      idempotencyFingerprint: "par-cancel-fingerprint-final",
      createdBy: USER,
    });
    expect(secondCancel.request.status).toBe("cancelling");

    await getDb(env)
      .prepare(
        `UPDATE earn_positions
            SET closed_at = '2026-09-18T00:00:00.000Z',
                updated_at = '2026-09-18T00:00:00.000Z'
          WHERE id = ?`
      )
      .bind(POSITION)
      .run();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "cancelled",
      closingSignature: "par-cancel-signature-final",
      cancelledAt: "2026-09-18T01:00:00.000Z",
    });
    // The cancelled request's intermediate stays in the wallet and is still
    // this holding, so a stale zero-share close must not retire it.
    const position = await getDb(env)
      .prepare("SELECT closed_at, updated_at FROM earn_positions WHERE id = ?")
      .bind(POSITION)
      .first<{ closed_at: string | null; updated_at: string }>();
    expect(position?.closed_at).toBeNull();
    expect(position?.updated_at).not.toBe("2026-09-18T00:00:00.000Z");

    const reuseTerms = {
      mechanism: "operator_redemption" as const,
      requestAddress,
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "5.1",
      quotedAssets: "5.1",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    };
    // The owner is told to wait out the reuse embargo, not about a nonce lease.
    await expect(createRequest(reuseTerms)).rejects.toThrow(
      "Another redemption request from this wallet was just prepared or closed. Try again in a few minutes."
    );
    await endReuseEmbargo(requestAddress);

    const reused = await createRequest(reuseTerms);
    expect(reused.request.id).not.toBe(created.request.id);
    await expect(
      repository.getByAddress({
        environment: "sandbox",
        provider: "veda",
        requestAddress,
      })
    ).resolves.toMatchObject({ id: reused.request.id, status: "creating" });
  });

  it("rolls back the action when failed-cancel request recovery cannot commit", async () => {
    const created = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "expired_cancelable",
      nonce: "8",
      creationTimestamp: "1700000000",
    });
    const cancelling = await repository.createSignedCancel({
      actionId: "earn_vault_withdrawal_action_cancel_rollback",
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      withdrawalRequestId: created.request.id,
      signature: "queued-cancel-signature-rollback",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12346",
      clientRequestId: "queued-cancel-key-rollback",
      idempotencyFingerprint: "queued-cancel-fingerprint-rollback",
      createdBy: USER,
    });
    const db = getDb(env);
    await db
      .prepare(
        `ALTER TABLE earn_vault_withdrawal_requests
           DROP CONSTRAINT IF EXISTS test_queued_atomic_cancel_failure`
      )
      .run();
    await db
      .prepare(
        `ALTER TABLE earn_vault_withdrawal_requests
           ADD CONSTRAINT test_queued_atomic_cancel_failure
           CHECK (status <> 'expired_cancelable') NOT VALID`
      )
      .run();
    try {
      await expect(
        repository.failActionAndRecoverRequest({
          actionId: cancelling.action.id,
          organizationId: ORG,
          failureCode: "TRANSACTION_FAILED",
          failureReason: "injected request update failure",
          nonce: "8",
        })
      ).rejects.toThrow(/test_queued_atomic_cancel_failure/i);
    } finally {
      await db
        .prepare(
          `ALTER TABLE earn_vault_withdrawal_requests
             DROP CONSTRAINT IF EXISTS test_queued_atomic_cancel_failure`
        )
        .run();
    }
    const state = await db
      .prepare(
        `SELECT action.status AS action_status, request.status AS request_status
           FROM earn_vault_withdrawal_request_actions action
           JOIN earn_vault_withdrawal_requests request
             ON request.id = action.withdrawal_request_id
          WHERE action.id = ?`
      )
      .bind(cancelling.action.id)
      .first<{ action_status: string; request_status: string }>();
    expect(state).toEqual({ action_status: "requested", request_status: "cancelling" });
  });

  it.each(["fulfilled", "cancelled"] as const)(
    "fails a stale cancel action without regressing an already %s request",
    async (terminalStatus) => {
      const created = await createRequest();
      await repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "expired_cancelable",
        nonce: "8",
        creationTimestamp: "1700000000",
      });
      const cancelling = await repository.createSignedCancel({
        actionId: "earn_vault_withdrawal_action_cancel_terminal_race",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
        signature: "queued-cancel-signature-terminal-race",
        signedTransaction: "AQ==",
        lastValidBlockHeight: "12346",
        clientRequestId: "queued-cancel-key-terminal-race",
        idempotencyFingerprint: "queued-cancel-fingerprint-terminal-race",
        createdBy: USER,
      });
      await repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: terminalStatus,
        nonce: "8",
        closingSignature: `queued-${terminalStatus}-signature`,
        ...(terminalStatus === "fulfilled"
          ? { assetsPaid: "9.9", fulfilledAt: "2026-09-18T01:00:00.000Z" }
          : { cancelledAt: "2026-09-18T01:00:00.000Z" }),
      });

      const result = await repository.failActionAndRecoverRequest({
        actionId: cancelling.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_FAILED",
        failureReason: "cancel signature lost a terminal race",
      });
      expect(result).toMatchObject({
        action: { status: "failed" },
        request: { status: terminalStatus },
      });
    }
  );

  it("persists the fulfilled payout movement for custody and wallets", async () => {
    const custody = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: custody.request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      nonce: "8",
      closingSignature: "queued-fulfilled-custody-signature",
      assetsPaid: "9.9",
      fulfilledAt: "2026-09-18T01:00:00.000Z",
    });

    const external = await createRequest({
      positionId: OWNER_POSITION,
      custodyWalletId: null,
      ownerAddress: OWNER_ADDRESS,
    });
    await repository.advanceRequest({
      withdrawalRequestId: external.request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      nonce: "9",
      closingSignature: "queued-fulfilled-external-signature",
      assetsPaid: "9.8",
      fulfilledAt: "2026-09-18T01:00:00.000Z",
    });

    // A custody fulfillment claims the custody wallet and keeps owner_address
    // NULL: binding both would activate the wallet claim foreign key
    // against a custody position that has no owner address.
    const custodyMovement = await getDb(env)
      .prepare(
        `SELECT custody_wallet_id, owner_address, vault_address, destination_address,
                signature, status
           FROM earn_movements WHERE id = ?`
      )
      .bind(`earn_queue_fulfillment_${custody.request.id}`)
      .first<Record<string, unknown>>();
    expect(custodyMovement).toMatchObject({
      custody_wallet_id: WALLET,
      owner_address: null,
      vault_address: VAULT,
      destination_address: OWNER,
      signature: "queued-fulfilled-custody-signature",
      status: "finalized",
    });

    const walletMovement = await getDb(env)
      .prepare(
        `SELECT custody_wallet_id, owner_address, vault_address, destination_address,
                signature, status
           FROM earn_movements WHERE id = ?`
      )
      .bind(`earn_queue_fulfillment_${external.request.id}`)
      .first<Record<string, unknown>>();
    expect(walletMovement).toMatchObject({
      custody_wallet_id: null,
      owner_address: OWNER_ADDRESS,
      vault_address: VAULT,
      destination_address: OWNER_ADDRESS,
      signature: "queued-fulfilled-external-signature",
      status: "finalized",
    });

    // The fulfilled request now exists BOTH as a persisted movement and as a
    // queue row; each position's earned totals must count its payout once,
    // custody and owner-address alike.
    const totals = await positionLedgers([OWNER_POSITION, POSITION]);
    expect(totals.get(OWNER_POSITION)).toMatchObject({
      finalizedDeposits: "0",
      finalizedWithdrawals: "9.8",
      finalizedWithdrawalCount: 1,
      unvaluedWithdrawalCount: 0,
      openWithdrawalRequestCount: 0,
    });
    expect(totals.get(POSITION)).toMatchObject({
      finalizedWithdrawals: "9.9",
      finalizedWithdrawalCount: 1,
      unvaluedWithdrawalCount: 0,
      openWithdrawalRequestCount: 0,
    });
  });

  it("counts an open custody request against its position's earnings", async () => {
    await createRequest();
    const totals = await positionLedgers([POSITION]);
    expect(totals.get(POSITION)).toMatchObject({
      finalizedWithdrawals: "0",
      openWithdrawalRequestCount: 1,
    });
  });

  it("counts ledger changes since a cutoff, a persisted payout included", async () => {
    await createRequest();
    const external = await createRequest({
      positionId: OWNER_POSITION,
      custodyWalletId: null,
      ownerAddress: OWNER_ADDRESS,
    });
    // An old fulfilment time: only the update time marks the payout as recent.
    await repository.advanceRequest({
      withdrawalRequestId: external.request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      nonce: "9",
      closingSignature: "recent-fulfilled-signature",
      assetsPaid: "9.8",
      fulfilledAt: "2026-09-18T01:00:00.000Z",
    });
    const aggregate = (offsetMs: number) =>
      positionLedgers([POSITION, OWNER_POSITION], new Date(Date.now() + offsetMs).toISOString());
    const recent = await aggregate(-60_000);
    expect(recent.get(POSITION)?.recentChangeCount).toBe(1);
    expect(recent.get(OWNER_POSITION)).toMatchObject({
      finalizedWithdrawals: "9.8",
      recentChangeCount: 1,
    });
    const later = await aggregate(60_000);
    expect(later.get(POSITION)?.recentChangeCount).toBe(0);
    expect(later.get(OWNER_POSITION)?.recentChangeCount).toBe(0);
  });

  it("credits only the observed payout for each request in a solver batch", async () => {
    const ledger = await fundCustodyPosition("100");
    const first = await createRequest();
    const second = await createRequest();
    const unpaid = await createRequest();
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("100");
    const fulfill = (withdrawalRequestId: string, assetsPaid: string) =>
      repository.advanceRequest({
        withdrawalRequestId,
        organizationId: ORG,
        toStatus: "fulfilled",
        closingSignature: "shared-solver-signature",
        assetsPaid,
      });
    await fulfill(first.request.id, "9.875");
    await fulfill(second.request.id, "9.75");
    await fulfill(unpaid.request.id, "0");
    expect(await fulfill(first.request.id, "9.875")).toBeNull();
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("80.375");

    // A repair can see both payments in the wallet's transaction delta.
    // That delta cannot establish a third payment.
    expect(
      await ledger.recordWithdrawalPayout({
        organizationId: ORG,
        movementId: queuedFulfillmentMovementId(unpaid.request.id),
        tokenAmountSettled: "19.625",
      })
    ).toBe(true);
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("80.375");
  });

  it("protects a new deposit while an older withdrawal waits in the queue", async () => {
    const ledger = await fundCustodyPosition("10");
    const { request } = await createRequest();
    const requestedAt = parseStoredTimestamp(request.created_at);
    await fundCustodyPosition("50", new Date(requestedAt + 1_000).toISOString());
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("60");
    await repository.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      closingSignature: "late-fulfillment",
      assetsPaid: "11",
      fulfilledAt: new Date(requestedAt + 2_000).toISOString(),
    });
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("50");
  });

  it("protects deposits settled while a custodian was approving a queued exit", async () => {
    const ledger = await fundCustodyPosition("10");
    const input = requestInput({ chainFinalized: true });
    await getDb(env).execute(
      `INSERT INTO custody_async_transactions
       (id, organization_id, project_id, environment, custody_wallet_id, external_id, movement,
        binding, approval_deadline, unsigned_transaction, fingerprint, principal, status,
        provider_transaction_id, signature, verification_status, verified_transaction,
        executed_block_height, created_at)
       VALUES ('async_exit', ?, ?, 'sandbox', ?, 'attempt', 'earn.queued_withdraw_request',
        '{}', now(), 'AQ==', 'exit', 'null', 'completed', 'provider-exit', ?, 'verified',
        ?, 1000, '2026-08-02T00:00:00Z')`,
      [ORG, PROJECT, WALLET, input.signature, input.signedTransaction]
    );
    await fundCustodyPosition("50", "2026-08-03T00:00:00.000Z");
    const { request } = await createRequest(input);
    await repository.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      closingSignature: "async-solver-signature",
      assetsPaid: "11",
    });
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("50");
  });

  it("keeps exposure when the fulfilled request pays a different mint", async () => {
    const ledger = await fundCustodyPosition("100");
    const { request } = await createRequest({ tokenMint: INTERMEDIATE_MINT });
    expect(
      await repository.advanceRequest({
        withdrawalRequestId: request.id,
        organizationId: ORG,
        toStatus: "fulfilled",
        closingSignature: "other-mint-signature",
        assetsPaid: "9.875",
      })
    ).toMatchObject({ status: "fulfilled", token_mint: INTERMEDIATE_MINT });
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("100");
  });

  it("records every payout in a batched solver transaction exactly once", async () => {
    const first = await createRequest({
      positionId: OWNER_POSITION,
      custodyWalletId: null,
      ownerAddress: OWNER_ADDRESS,
    });
    const second = await createRequest({
      positionId: OWNER_POSITION,
      custodyWalletId: null,
      ownerAddress: OWNER_ADDRESS,
    });
    const fulfill = (withdrawalRequestId: string, assetsPaid: string) =>
      repository.advanceRequest({
        withdrawalRequestId,
        organizationId: ORG,
        toStatus: "fulfilled",
        closingSignature: "batched-solver-signature",
        assetsPaid,
        fulfilledAt: "2026-09-29T01:00:00.000Z",
      });
    await fulfill(first.request.id, "9.9");
    await fulfill(second.request.id, "9.8");
    expect(await fulfill(first.request.id, "9.9")).toBeNull();
    expect(await fulfill(second.request.id, "9.8")).toBeNull();
    const totals = await positionLedgers([OWNER_POSITION]);
    expect(totals.get(OWNER_POSITION)).toMatchObject({
      finalizedWithdrawals: "19.7",
      finalizedWithdrawalCount: 2,
    });
  });

  it("retains signature uniqueness for transactions initiated by SDP", async () => {
    const movements = createPostgresEarnMovementsRepository(getDb(env));
    const input = {
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox" as const,
      provider: "veda",
      positionId: POSITION,
      vaultAddress: VAULT,
      custodyWalletId: WALLET,
      shareMint: SHARE_MINT,
      requestedShares: "1",
      walletAddress: OWNER,
      signature: "unique-initiated-signature",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
      requestId: "first-initiated-key",
      idempotencyFingerprint: "initiated-fingerprint",
    };
    await movements.createSignedVaultWithdrawalIntent(input);
    expect((await movements.createSignedVaultWithdrawalIntent(input)).replayed).toBe(true);
    await expect(
      movements.createSignedVaultWithdrawalIntent({
        ...input,
        requestId: "second-initiated-key",
      })
    ).rejects.toThrow(/idx_earn_movements_signature/);
  });

  it("backfills existing payouts and permits the previous writer during rollout", async () => {
    const created = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      closingSignature: "pre-migration-solver-signature",
      assetsPaid: "9.9",
    });
    const migration = readFileSync(
      new URL("../migrations/postgres/0119_earn_queue_payout_identity.sql", import.meta.url),
      "utf8"
    );
    const rollback = new Error("rollback migration fixture");
    await expect(
      getDb(env).transaction(async (tx) => {
        await tx.execute("ALTER TABLE earn_movements DROP COLUMN withdrawal_request_id CASCADE");
        await tx.execute(
          "CREATE UNIQUE INDEX idx_earn_movements_signature ON earn_movements(signature) WHERE signature IS NOT NULL"
        );
        await tx.execute(migration);
        expect(
          await tx.queryOne(
            "SELECT withdrawal_request_id, token_amount_settled FROM earn_movements WHERE id = ?",
            [`earn_queue_fulfillment_${created.request.id}`]
          )
        ).toEqual({ withdrawal_request_id: created.request.id, token_amount_settled: "9.9" });
        await tx.execute(
          `INSERT INTO earn_movements
           SELECT (jsonb_populate_record(NULL::earn_movements, to_jsonb(movement) ||
             jsonb_build_object(
               'id', 'legacy-payout', 'withdrawal_request_id', NULL,
               'signature', 'legacy-solver-signature', 'request_id', 'legacy-request-key',
               'provider_reference', 'legacy-provider-request'
             ))).*
             FROM earn_movements movement WHERE id = ?`,
          [`earn_queue_fulfillment_${created.request.id}`]
        );
        expect(
          await tx.queryOne(
            "SELECT withdrawal_request_id FROM earn_movements WHERE id = 'legacy-payout'"
          )
        ).toEqual({ withdrawal_request_id: null });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it("records a paid request even if another movement already used its caller key", async () => {
    const created = await createRequest();
    await createPostgresEarnMovementsRepository(getDb(env)).createSignedVaultWithdrawalIntent({
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox",
      provider: "veda",
      positionId: POSITION,
      vaultAddress: VAULT,
      custodyWalletId: WALLET,
      shareMint: SHARE_MINT,
      requestedShares: "1",
      walletAddress: OWNER,
      signature: "direct-withdrawal-key-collision",
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12345",
      requestId: created.request.client_request_id,
      idempotencyFingerprint: "direct-withdrawal-fingerprint",
    });
    await expect(
      repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "fulfilled",
        closingSignature: "solver-key-collision",
        assetsPaid: "9.9",
      })
    ).resolves.toBeDefined();
    expect(
      await repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
      })
    ).toMatchObject({ status: "fulfilled", assets_paid: "9.9" });
    const payout = await getDb(env)
      .prepare(
        "SELECT request_id, withdrawal_request_id, token_amount_settled FROM earn_movements WHERE id = ?"
      )
      .bind(`earn_queue_fulfillment_${created.request.id}`)
      .first();
    expect(payout).toEqual({
      request_id: null,
      withdrawal_request_id: created.request.id,
      token_amount_settled: "9.9",
    });
    // The previous API revision still writes a client key. The migration's
    // trigger makes that old writer safe too, including after rollback.
    await getDb(env)
      .prepare("UPDATE earn_movements SET request_id = ? WHERE id = ?")
      .bind(created.request.client_request_id, `earn_queue_fulfillment_${created.request.id}`)
      .run();
    expect(
      await getDb(env)
        .prepare("SELECT request_id FROM earn_movements WHERE id = ?")
        .bind(`earn_queue_fulfillment_${created.request.id}`)
        .first()
    ).toEqual({ request_id: null });
  });

  it("does not fail or release a provider-proven request when its PDA later disappears", async () => {
    const created = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      nonce: "8",
      creationTimestamp: "1700000000",
    });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "closed_or_unknown",
    });
    await expect(
      repository.failActionAndRecoverRequest({
        actionId: created.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_FAILED",
        failureReason: "conflicting observation",
      })
    ).rejects.toThrow(/changed before action failure recovery/);
    expect(
      await repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "failed",
        failureReason: "conflicting observation",
      })
    ).toBeNull();
    expect(
      await repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
      })
    ).toMatchObject({ status: "closed_or_unknown", nonce: "8" });
  });

  it("can fail a finalized rejected create after an absent-PDA observation", async () => {
    const created = await createRequest();
    await repository.advanceAction({
      actionId: created.action.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "closed_or_unknown",
    });
    await expect(
      repository.failActionAndRecoverRequest({
        actionId: created.action.id,
        organizationId: ORG,
        failureCode: "TRANSACTION_FAILED",
        failureReason: "finalized program rejection",
      })
    ).resolves.toMatchObject({
      action: { status: "failed", failure_code: "TRANSACTION_FAILED" },
      request: { status: "failed", failure_code: "TRANSACTION_FAILED" },
    });
  });

  it.each(["solver_queue", "operator_redemption"] as const)(
    "does not let a stale %s provider read reopen an in-flight cancellation",
    async (mechanism) => {
      const created = await createRequest(
        mechanism === "solver_queue"
          ? {}
          : {
              mechanism,
              intermediateMint: INTERMEDIATE_MINT,
              intermediateAmount: "10",
              discountBps: null,
              maturityTimestamp: null,
              deadlineTimestamp: null,
            }
      );
      const toStatus = mechanism === "solver_queue" ? "expired_cancelable" : "pending";
      await repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus,
      });
      const cancel = {
        actionId: "cancel-race",
        organizationId: ORG,
        projectId: PROJECT,
        environment: "sandbox" as const,
        withdrawalRequestId: created.request.id,
        signature: "cancel-race-signature",
        signedTransaction: "AQ==",
        lastValidBlockHeight: "12345",
        clientRequestId: "cancel-race-key",
        idempotencyFingerprint: "cancel-race-fingerprint",
      };
      await repository.createSignedCancel(cancel);
      expect(
        await repository.advanceRequest({
          withdrawalRequestId: created.request.id,
          organizationId: ORG,
          toStatus,
        })
      ).toBeNull();
      await expect(
        repository.createSignedCancel({
          ...cancel,
          actionId: "second-cancel-race",
          signature: "second-cancel-race-signature",
          clientRequestId: "second-cancel-race-key",
        })
      ).rejects.toThrow(/cancelling/);
      await repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "closed_or_unknown",
      });
      expect(
        await repository.advanceRequest({
          withdrawalRequestId: created.request.id,
          organizationId: ORG,
          toStatus,
        })
      ).toBeNull();
      expect(
        await repository.getById({
          organizationId: ORG,
          environment: "sandbox",
          withdrawalRequestId: created.request.id,
        })
      ).toMatchObject({ status: "closed_or_unknown" });
    }
  );

  it("ledgers a par request over held intermediate in the intermediate it burned", async () => {
    const ledger = await fundCustodyPosition("2500");
    // A solver queue still has to escrow shares.
    await expect(createRequest({ shares: "0" })).rejects.toThrow();

    const created = await createRequest({
      mechanism: "operator_redemption",
      requestAddress: "ParHeldIntermediateAddress11111111111111",
      shares: "0",
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "2000",
      quotedAssets: "2000",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    });
    expect(created.request).toMatchObject({ shares: "0", intermediate_amount: "2000" });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      creationTimestamp: "1800000000",
    });
    // 0062 refuses a zero movement amount inside this same transaction, so
    // the request reaching `fulfilled` is itself the proof it ledgered.
    const fulfilled = await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      closingSignature: "par-held-fulfilled-signature",
      assetsPaid: "2000",
      fulfilledAt: "2026-09-29T01:00:00.000Z",
    });
    expect(fulfilled?.status).toBe("fulfilled");
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("500");

    const movementId = `earn_queue_fulfillment_${created.request.id}`;
    const persisted = await getDb(env)
      .prepare(
        `SELECT withdrawal_request_id, denomination, amount_requested, amount_settled, token_amount_settled, status
           FROM earn_movements WHERE id = ?`
      )
      .bind(movementId)
      .first<Record<string, unknown>>();
    expect(persisted).toMatchObject({
      withdrawal_request_id: created.request.id,
      denomination: INTERMEDIATE_MINT,
      amount_requested: "2000",
      amount_settled: "2000",
      token_amount_settled: "2000",
      status: "finalized",
    });

    // The operation names the stored payout, and only a stored one.
    const payoutMovementId = async () =>
      (
        await repository.getById({
          organizationId: ORG,
          environment: created.request.environment,
          withdrawalRequestId: created.request.id,
        })
      )?.payout_movement_id;
    expect(await payoutMovementId()).toBe(movementId);

    // The read-side projection, the fallback for an unpersisted payout,
    // denominates it the same way.
    await getDb(env).prepare("DELETE FROM earn_movements WHERE id = ?").bind(movementId).run();
    expect(await payoutMovementId()).toBeNull();
    expect(await ledger.sumVaultDepositExposure(EXPOSURE_KEY)).toBe("2500");
    await expect(
      createPostgresEarnMovementsRepository(getDb(env)).getMovementById({
        organizationId: ORG,
        movementId,
      })
    ).resolves.toMatchObject({
      denomination: INTERMEDIATE_MINT,
      amount_requested: "2000",
      token_amount_settled: "2000",
    });
  });

  it("ledgers every payout of a wallet whose redemptions reuse one request address", async () => {
    const requestAddress = "ParReusedRequestAddress11111111111111111";
    const payouts = [];
    for (const amount of ["10", "20"]) {
      const { request } = await createRequest({
        mechanism: "operator_redemption",
        requestAddress,
        intermediateMint: INTERMEDIATE_MINT,
        intermediateAmount: amount,
        quotedAssets: amount,
        discountBps: null,
        maturityTimestamp: null,
        deadlineTimestamp: null,
      });
      const paid = await repository.advanceRequest({
        withdrawalRequestId: request.id,
        organizationId: ORG,
        toStatus: "fulfilled",
        closingSignature: `par-paid-${amount}`,
        assetsPaid: amount,
      });
      expect(paid?.status).toBe("fulfilled");
      await endReuseEmbargo(requestAddress);
      payouts.push({
        withdrawal_request_id: request.id,
        provider_reference: request.creation_signature,
        token_amount_settled: amount,
      });
    }
    const recorded = await getDb(env)
      .prepare(
        `SELECT withdrawal_request_id, provider_reference, token_amount_settled
           FROM earn_movements WHERE position_id = ? ORDER BY withdrawal_request_id`
      )
      .bind(POSITION)
      .all();
    expect(recorded.results).toEqual(payouts);
  });

  it("records late creation evidence without reopening a settled request", async () => {
    const { request } = await createRequest();
    const identity = { withdrawalRequestId: request.id, organizationId: ORG };
    await repository.advanceRequest({
      ...identity,
      toStatus: "pending",
      creationTimestamp: "1800000000",
    });
    await repository.advanceRequest({
      ...identity,
      toStatus: "cancelled",
      closingSignature: `cancel-${request.id}`,
      cancelledAt: "2026-09-18T01:00:00.000Z",
    });
    for (const closingSignature of ["unrelated", `cancel-${request.id}`]) {
      await repository.advanceRequest({
        ...identity,
        toStatus: "cancelled",
        closingSignature,
        closingSlot: closingSignature === "unrelated" ? "42" : "9007199254740995",
        cancelledAt: "2026-09-18T01:00:00.000Z",
      });
    }
    for (const evidence of [
      { receiptSlot: "9007199254740993" },
      { unitsBefore: "100" },
      { unitsBefore: "80" },
    ]) {
      expect(
        await repository.advanceRequest({ ...identity, toStatus: "pending", ...evidence })
      ).toBeNull();
    }
    expect((await positionLedgers([POSITION])).get(POSITION)?.events).toContainEqual(
      expect.objectContaining({
        kind: "cancelled",
        before: "100",
        slot: "9007199254740993",
        closingSlot: "9007199254740995",
      })
    );
  });

  it("distinguishes a cancelled share escrow from an intermediate redemption in replay", async () => {
    const ledger = await fundCustodyPosition("100");
    const deposit = await getDb(env)
      .prepare("SELECT id FROM earn_movements WHERE position_id = ? AND direction = 'deposit'")
      .bind(POSITION)
      .first<{ id: string }>();
    if (!deposit) throw new Error("Expected the funded deposit");
    expect(
      await ledger.recordDepositShares({
        organizationId: ORG,
        movementId: deposit.id,
        sharesOut: "100",
      })
    ).toBe(true);
    const events = async () => (await positionLedgers([POSITION])).get(POSITION)?.events;
    const landThenCancel = async (overrides: Partial<CreateSignedQueuedWithdrawalRequestInput>) => {
      const { request } = await createRequest(overrides);
      await repository.advanceRequest({
        withdrawalRequestId: request.id,
        organizationId: ORG,
        toStatus: "pending",
        creationTimestamp: "1800000000",
        unitsBefore: "100",
      });
      await repository.advanceRequest({
        withdrawalRequestId: request.id,
        organizationId: ORG,
        toStatus: "cancelled",
        closingSignature: `cancel-${request.id}`,
        cancelledAt: "2026-09-18T01:00:00.000Z",
      });
    };
    expect(await events()).toContainEqual(
      expect.objectContaining({ kind: "deposit", shares: "100" })
    );

    // A solver queue escrows its shares, so the cancel hands them back.
    await landThenCancel({ shares: "10" });
    expect(await events()).toContainEqual(
      expect.objectContaining({
        kind: "cancelled",
        shares: "10",
        intermediateMint: null,
        intermediateAmount: null,
      })
    );

    // Hastra burns PRIME into the intermediate when the request lands, so the
    // cancel hands back the intermediate and the shares stay gone.
    await landThenCancel({
      mechanism: "operator_redemption",
      requestAddress: "ParCancelledSharesAddress111111111111111",
      shares: "40",
      intermediateMint: INTERMEDIATE_MINT,
      intermediateAmount: "40",
      quotedAssets: "40",
      discountBps: null,
      maturityTimestamp: null,
      deadlineTimestamp: null,
    });
    expect(await events()).toContainEqual(
      expect.objectContaining({
        kind: "cancelled",
        shares: "40",
        before: "100",
        intermediateMint: INTERMEDIATE_MINT,
        intermediateAmount: "40",
      })
    );
  });

  it("returns the winner to concurrent identical cancellation submissions", async () => {
    const created = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "expired_cancelable",
      nonce: "8",
      creationTimestamp: "1700000000",
    });
    const common = {
      organizationId: ORG,
      projectId: PROJECT,
      environment: "sandbox" as const,
      withdrawalRequestId: created.request.id,
      signedTransaction: "AQ==",
      lastValidBlockHeight: "12346",
      clientRequestId: "queued-concurrent-cancel-key",
      idempotencyFingerprint: "queued-concurrent-cancel-fingerprint",
      createdBy: USER,
    };
    const results = await Promise.all([
      repository.createSignedCancel({
        ...common,
        actionId: "earn_vault_withdrawal_action_concurrent_cancel_winner",
        signature: "queued-concurrent-cancel-signature-winner",
      }),
      repository.createSignedCancel({
        ...common,
        actionId: "earn_vault_withdrawal_action_concurrent_cancel_loser",
        signature: "queued-concurrent-cancel-signature-loser",
      }),
    ]);
    expect(results.filter(({ replayed }) => replayed)).toHaveLength(1);
    expect(new Set(results.map(({ action }) => action.id))).toEqual(
      new Set([results[0]?.action.id])
    );
    expect(results.every(({ request }) => request.status === "cancelling")).toBe(true);
  });

  it("keeps provider-proven submitted requests in the reconciliation claim", async () => {
    const created = await createRequest();
    await repository.advanceAction({
      actionId: created.action.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      nonce: "9",
      creationTimestamp: "1700000000",
    });
    const claimed = await repository.claimOpenRequests({ environment: "sandbox", limit: 16 });
    expect(claimed.map(({ id }) => id)).toContain(created.request.id);

    // The claim itself is a lease. A second worker cannot pick up the same
    // provider read until either the worker schedules it or the lease expires.
    const overlapping = await repository.claimOpenRequests({ environment: "sandbox", limit: 16 });
    expect(overlapping.map(({ id }) => id)).not.toContain(created.request.id);

    await getDb(env)
      .prepare("UPDATE earn_vault_withdrawal_requests SET next_check_at = ? WHERE id = ?")
      .bind("2020-01-01T00:00:00.000Z", created.request.id)
      .run();
    const retried = await repository.claimOpenRequests({ environment: "sandbox", limit: 16 });
    expect(retried.map(({ id }) => id)).toContain(created.request.id);
  });

  it("claims a request due a moment after the minute tick, once, for two minutes", async () => {
    const { action, request } = await createRequest();
    await repository.advanceAction({
      actionId: action.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    const due = () => repository.listDueRequestIds({ environment: "sandbox", limit: 1 });
    // A worker claims the ids it listed, however long ago it listed them.
    const claim = (requestIds?: string[]) =>
      repository.claimOpenRequests({ environment: "sandbox", limit: 1, requestIds });
    const claimDueIn = async (wait: string) => {
      await getDb(env).execute(
        `UPDATE earn_vault_withdrawal_requests
            SET next_check_at = sdp_format_timestamp(now() + ?::interval) WHERE id = ?`,
        [wait, request.id]
      );
      expect(await claim(["another-request"])).toEqual([]);
      expect(await due()).toEqual(wait === "1 second" ? [request.id] : []);
      return claim([request.id]);
    };
    expect(await claimDueIn("30 seconds")).toEqual([]);
    // As text, a time stored without its offset sorts before every one with it.
    await getDb(env).execute(
      `UPDATE earn_vault_withdrawal_requests
          SET next_check_at = to_char(now() AT TIME ZONE 'UTC' + interval '30 seconds', 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = ?`,
      [request.id]
    );
    expect(await claim()).toEqual([]);
    expect((await claimDueIn("1 second")).map(({ id }) => id)).toEqual([request.id]);
    expect(await claim([request.id])).toEqual([]);
    expect(await claim()).toEqual([]);
    expect(
      await getDb(env).queryOne(
        `SELECT sdp_try_parse_timestamp(next_check_at) - now()
                  BETWEEN interval '115 seconds' AND interval '120 seconds' AS held
           FROM earn_vault_withdrawal_requests WHERE id = ?`,
        [request.id]
      )
    ).toEqual({ held: true });
  });

  it("preserves the claim lease when a nonterminal advance omits the next check", async () => {
    const created = await createRequest();
    await repository.advanceAction({
      actionId: created.action.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      nonce: "9",
      creationTimestamp: "1700000000",
    });
    const [claimed] = await repository.claimOpenRequests({ environment: "sandbox", limit: 1 });
    if (!claimed) throw new Error("Expected one due queued withdrawal");
    expect(claimed.next_check_at).not.toBeNull();

    // A nonterminal advance without a replacement schedule must keep the
    // lease claimOpenRequests wrote, or the same request becomes due again
    // inside the same worker tick and hogs the whole claim budget.
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      lastIndexError: null,
    });
    await expect(
      repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
      })
    ).resolves.toMatchObject({ next_check_at: claimed.next_check_at });

    // A supplied schedule still wins, and terminal transitions clear it.
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "pending",
      nextCheckAt: "2030-01-01T00:00:00.000Z",
    });
    await expect(
      repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
      })
    ).resolves.toMatchObject({ next_check_at: "2030-01-01T00:00:00.000Z" });
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "cancelled",
      closingSignature: "queued-cancel-signature",
    });
    await expect(
      repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: created.request.id,
      })
    ).resolves.toMatchObject({ next_check_at: null });
  });

  it("defers a failed request before claiming later due work", async () => {
    const first = await createRequest();
    const second = await createRequest();
    for (const created of [first, second]) {
      await repository.advanceAction({
        actionId: created.action.id,
        organizationId: ORG,
        toStatus: "submitted",
      });
      await repository.advanceRequest({
        withdrawalRequestId: created.request.id,
        organizationId: ORG,
        toStatus: "pending",
        nonce: "9",
        creationTimestamp: "1700000000",
      });
    }

    const [failed] = await repository.claimOpenRequests({ environment: "sandbox", limit: 1 });
    if (!failed) throw new Error("Expected one due queued withdrawal");
    await repository.recordIndexError({
      withdrawalRequestId: failed.id,
      error: "provider timed out",
      claimedUntil: failed.next_check_at,
      retryAt: "2099-01-01T00:00:00.000Z",
    });

    const [next] = await repository.claimOpenRequests({ environment: "sandbox", limit: 1 });
    const expectedNext = [first.request.id, second.request.id].find((id) => id !== failed.id);
    expect(next?.id).toBe(expectedNext);
    await expect(
      repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: failed.id,
      })
    ).resolves.toMatchObject({
      last_index_error: "provider timed out",
      next_check_at: "2099-01-01T00:00:00.000Z",
    });
  });

  it("gives back a failed read's lease, but never a check set since", async () => {
    const { action, request } = await createRequest();
    await repository.advanceAction({
      actionId: action.id,
      organizationId: ORG,
      toStatus: "submitted",
    });
    const [claimed] = await repository.claimOpenRequests({ environment: "sandbox", limit: 1 });
    if (!claimed) throw new Error("Expected one due queued withdrawal");
    const fail = async (retryAt: string) => {
      await repository.recordIndexError({
        withdrawalRequestId: request.id,
        error: "provider timed out",
        claimedUntil: claimed.next_check_at,
        retryAt,
      });
      const row = await repository.getById({
        organizationId: ORG,
        environment: "sandbox",
        withdrawalRequestId: request.id,
      });
      return row?.next_check_at;
    };
    const inOneMinute = new Date(Date.now() + 60_000).toISOString();
    expect(await fail(inOneMinute)).toBe(inOneMinute);
    // The row no longer holds that claim's lease, so a late failure leaves its check alone.
    expect(await fail("2099-01-01T00:00:00.000Z")).toBe(inOneMinute);
  });

  it("expands observed payout keys without rewriting historical rows and can rerun", async () => {
    const created = await createRequest();
    await repository.advanceRequest({
      withdrawalRequestId: created.request.id,
      organizationId: ORG,
      toStatus: "fulfilled",
      closingSignature: "upgrade-payout",
      assetsPaid: "9.9",
    });
    const migration = readFileSync(
      new URL("../migrations/postgres/0123_earn_observed_payout_keys.sql", import.meta.url),
      "utf8"
    );
    const rollback = new Error("rollback migration fixture");
    await expect(
      getDb(env).transaction(async (tx) => {
        await tx.execute("DROP TRIGGER earn_observed_payout_key ON earn_movements");
        await tx.execute(
          "UPDATE earn_movements SET request_id = 'old-observed-key' WHERE withdrawal_request_id IS NOT NULL"
        );
        await tx.execute("ALTER TABLE earn_movements ALTER COLUMN request_id SET NOT NULL");
        await tx.execute(migration);
        await tx.execute(migration);
        expect(
          await tx.queryOne(
            "SELECT request_id FROM earn_movements WHERE withdrawal_request_id = ?",
            [created.request.id]
          )
        ).toEqual({ request_id: "old-observed-key" });
        await tx.execute(
          "UPDATE earn_movements SET request_id = 'another-old-writer-key' WHERE withdrawal_request_id IS NOT NULL"
        );
        expect(
          await tx.queryOne(
            "SELECT request_id, token_amount_settled FROM earn_movements WHERE withdrawal_request_id = ?",
            [created.request.id]
          )
        ).toEqual({ request_id: null, token_amount_settled: "9.9" });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  describe("environment scope", () => {
    // Each environment's vault sweep registration (a `cluster` Cron Definition)
    // claims and cleans only its own rows. Every case seeds the same state in
    // both environments, works one, and proves the other's rows were neither
    // returned nor touched. Owner-signed requests keep the fixture free of
    // custody: managed custody is Sandbox-only (ADR 0006).
    const PRODUCTION_OWNER_POSITION = "earn_position_queued_withdrawal_repo_production_external";
    const SCOPE = {
      sandbox: { projectId: PROJECT, positionId: OWNER_POSITION },
      production: { projectId: `${PROJECT}_production`, positionId: PRODUCTION_OWNER_POSITION },
    } as const satisfies Record<SdpEnvironment, { projectId: string; positionId: string }>;

    beforeEach(async () => {
      await getDb(env)
        .prepare(
          `INSERT INTO earn_positions (
             id, organization_id, project_id, environment, provider, kind,
             owner_address, vault_address, share_mint, token_mint, label,
             activated_at
           ) VALUES (?, ?, ?, 'production', 'veda', 'vault_direct', ?, ?, ?, ?,
                     'Production external Veda queued vault', sdp_iso_now())`
        )
        .bind(
          PRODUCTION_OWNER_POSITION,
          ORG,
          SCOPE.production.projectId,
          OWNER_ADDRESS,
          VAULT,
          SHARE_MINT,
          TOKEN_MINT
        )
        .run();
    });

    function otherThan(environment: SdpEnvironment): SdpEnvironment {
      return environment === "sandbox" ? "production" : "sandbox";
    }

    async function lastCheckedAt(table: string, id: string): Promise<string | null> {
      const row = await getDb(env)
        .prepare(`SELECT last_checked_at FROM ${table} WHERE id = ?`)
        .bind(id)
        .first<{ last_checked_at: string | null }>();
      if (row === null) throw new Error(`${table} row ${id} is missing`);
      return row.last_checked_at;
    }

    async function countIn(table: string, environment: SdpEnvironment): Promise<number> {
      const row = await getDb(env)
        .prepare(`SELECT COUNT(*) AS rows FROM ${table} WHERE environment = ?`)
        .bind(environment)
        .first<{ rows: number | string }>();
      if (row === null) throw new Error(`COUNT over ${table} returned no row`);
      return Number(row.rows);
    }

    async function expiredReservationIn(environment: SdpEnvironment): Promise<void> {
      sequence += 1;
      await repository.acquireRequestReservation({
        id: `earn_vault_withdrawal_reservation_scope_${sequence}`,
        organizationId: ORG,
        projectId: SCOPE[environment].projectId,
        environment,
        provider: "veda",
        vaultAddress: VAULT,
        ownerAddress: OWNER_ADDRESS,
        requestAddress: `ScopeReservationAddress${String(sequence).padStart(16, "1")}`,
        clientRequestId: `scope-reservation-key-${sequence}`,
        idempotencyFingerprint: `scope-reservation-fingerprint-${sequence}`,
        expiresAt: "2000-01-01T00:00:00.000Z",
      });
    }

    /** An unconsumed owner-signed request build in `environment`. */
    async function buildIn(environment: SdpEnvironment, lastValidBlockHeight = "20000") {
      sequence += 1;
      return repository.createWalletTransaction({
        id: `earn_wallet_withdrawal_request_transaction_scope_${sequence}`,
        organizationId: ORG,
        projectId: SCOPE[environment].projectId,
        environment,
        provider: "veda",
        positionId: SCOPE[environment].positionId,
        action: "request",
        ownerAddress: OWNER_ADDRESS,
        vaultAddress: VAULT,
        tokenMint: TOKEN_MINT,
        shareMint: SHARE_MINT,
        requestAddress: `ScopeQueueRequestAddress${String(sequence).padStart(16, "1")}`,
        shares: "1",
        quotedAssets: "0.99",
        shareDecimals: 6,
        assetDecimals: 6,
        discountBps: 25,
        maturityTimestamp: "1700000060",
        deadlineTimestamp: "1700000120",
        unsignedTransaction: "AQ==",
        lastValidBlockHeight,
        currentBlockHeight: "10000",
      });
    }

    it("skips expiry while async preparation owns the reservation lock", async () => {
      const build = await buildIn("sandbox", "100");
      const held = deferred<void>();
      const finish = deferred<void>();
      const holding = runInEnvironmentClusterScope("sandbox", () =>
        getDb(env).transaction(async (tx) => {
          await holdQueuedWithdrawalPdaLease(build.id)(tx);
          held.resolve();
          await finish.promise;
        })
      );
      await held.promise;
      try {
        expect(
          await repository.cleanupExpiredWalletBuilds({
            environment: "sandbox",
            currentBlockHeight: "101",
          })
        ).toBe(0);
      } finally {
        finish.resolve();
      }
      await holding;
      const lease = await getDb(env).queryOne<{ lease_token: string }>(
        "SELECT lease_token FROM earn_vault_withdrawal_request_pda_leases WHERE lease_token = ?",
        [build.id]
      );
      expect(lease?.lease_token).toBe(build.id);
    });

    it("refuses a build whose reservation expired before async preparation", async () => {
      const build = await buildIn("sandbox", "100");
      expect(
        await repository.cleanupExpiredWalletBuilds({
          environment: "sandbox",
          currentBlockHeight: "101",
        })
      ).toBe(1);
      await expect(
        runInEnvironmentClusterScope("sandbox", () =>
          getDb(env).transaction((tx) => holdQueuedWithdrawalPdaLease(build.id)(tx))
        )
      ).rejects.toMatchObject({ details: { reason: "queued_withdrawal_lease_unavailable" } });
    });

    /** A signed request in `environment` whose create was submitted, so both claims take it. */
    async function openRequestIn(environment: SdpEnvironment) {
      const build = await buildIn(environment);
      const created = await repository.createSignedRequest(
        requestInput({
          projectId: SCOPE[environment].projectId,
          environment,
          positionId: SCOPE[environment].positionId,
          custodyWalletId: null,
          ownerAddress: OWNER_ADDRESS,
          requestAddress: build.request_address,
          pdaLeaseToken: build.id,
          walletTransactionId: build.id,
        })
      );
      await repository.advanceAction({
        actionId: created.action.id,
        organizationId: ORG,
        toStatus: "submitted",
      });
      return created;
    }

    it.each(SDP_ENVIRONMENTS)("claims only %s unsettled actions", async (environment) => {
      const own = await openRequestIn(environment);
      const other = await openRequestIn(otherThan(environment));

      const claimed = await repository.claimUnsettledActions({ environment, limit: 128 });

      expect(claimed.map(({ id }) => id)).toEqual([own.action.id]);
      expect(
        await lastCheckedAt("earn_vault_withdrawal_request_actions", other.action.id)
      ).toBeNull();
    });

    it.each(SDP_ENVIRONMENTS)("claims only %s open requests", async (environment) => {
      const own = await openRequestIn(environment);
      const other = await openRequestIn(otherThan(environment));

      const claimed = await repository.claimOpenRequests({ environment, limit: 16 });

      expect(claimed.map(({ id }) => id)).toEqual([own.request.id]);
      expect(await lastCheckedAt("earn_vault_withdrawal_requests", other.request.id)).toBeNull();
    });

    it.each(SDP_ENVIRONMENTS)("expires only %s abandoned reservations", async (environment) => {
      for (const reserved of SDP_ENVIRONMENTS) {
        await expiredReservationIn(reserved);
      }

      await repository.cleanupExpiredReservations({ environment });

      for (const table of [
        "earn_vault_withdrawal_request_reservations",
        "earn_vault_withdrawal_request_pda_leases",
      ]) {
        expect(await countIn(table, environment)).toBe(0);
        expect(await countIn(table, otherThan(environment))).toBe(1);
      }
    });

    it.each(SDP_ENVIRONMENTS)(
      "gates and expires only %s unconsumed builds",
      async (environment) => {
        await expect(repository.hasUnconsumedWalletBuilds({ environment })).resolves.toBe(false);
        await buildIn(otherThan(environment), "100");
        await expect(repository.hasUnconsumedWalletBuilds({ environment })).resolves.toBe(false);
        await buildIn(environment, "100");
        await expect(repository.hasUnconsumedWalletBuilds({ environment })).resolves.toBe(true);

        await expect(
          repository.cleanupExpiredWalletBuilds({ environment, currentBlockHeight: "101" })
        ).resolves.toBe(1);

        await expect(repository.hasUnconsumedWalletBuilds({ environment })).resolves.toBe(false);
        await expect(
          repository.hasUnconsumedWalletBuilds({ environment: otherThan(environment) })
        ).resolves.toBe(true);
      }
    );

    describe("queued-withdrawal sweep", () => {
      const clusterRpc = installClusterRpcResponder();

      it.each(ENVIRONMENT_CLUSTER_CASES)(
        "a $environment sweep claims, cleans and reads nothing of the other environment",
        async ({ environment }) => {
          const other = otherThan(environment);
          const open = await openRequestIn(other);
          await buildIn(other, "100");
          await expiredReservationIn(other);
          const reservations = await countIn("earn_vault_withdrawal_request_reservations", other);
          const leases = await countIn("earn_vault_withdrawal_request_pda_leases", other);

          await runInEnvironmentClusterScope(environment, () =>
            reconcileEarnVaultQueuedWithdrawals(env)
          );

          expect(
            await lastCheckedAt("earn_vault_withdrawal_request_actions", open.action.id)
          ).toBeNull();
          expect(await lastCheckedAt("earn_vault_withdrawal_requests", open.request.id)).toBeNull();
          expect(await countIn("earn_vault_withdrawal_request_reservations", other)).toBe(
            reservations
          );
          expect(await countIn("earn_vault_withdrawal_request_pda_leases", other)).toBe(leases);
          await expect(repository.hasUnconsumedWalletBuilds({ environment: other })).resolves.toBe(
            true
          );
          expect(clusterRpc.calls).toEqual([]);
        }
      );
    });
  });
});
