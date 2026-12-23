import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnVaultWithdrawalRequestsRepository } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedEarnAttempt, seedEarnAuthzTenant } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { insertNetworkFee, type LandedNetworkFee } from "./earn-network-fees.repository";

const OWNER = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const PAYER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const VAULT = "7uib8xGAwkaPz4ZGCA6t8sSEid5Yp9ty13PHUweTypx";
const TOKEN = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const SHARE = SOL_MINT;
const ATTEMPT = "opat_network_fee";
const LANDED = "2023-11-14T22:13:20.000Z";

let scope: OperationScope;
let otherOrganization: string;

beforeEach(async () => {
  await seedTestDatabase(env);
  const tenant = await seedEarnAuthzTenant(env, "network_fees", { environment: "sandbox" });
  const other = await seedEarnAuthzTenant(env, "network_fees_other", { environment: "sandbox" });
  scope = { organizationId: tenant.org.id, projectId: tenant.project.id, environment: "sandbox" };
  otherOrganization = other.org.id;
});

type BuildInput = Parameters<
  ReturnType<typeof createPostgresEarnWalletTransactionsRepository>["create"]
>[0];

/** An attempt over a direct build, with whatever the case changes on it. */
async function seedDirectAttempt(
  build: Partial<BuildInput> = {},
  kind = "earn.strategy_transaction"
) {
  await createPostgresEarnWalletTransactionsRepository(getDb(env)).create({
    ...scope,
    id: "build",
    provider: "kamino",
    direction: "deposit",
    ownerAddress: OWNER,
    vaultAddress: VAULT,
    tokenMint: TOKEN,
    shareMint: SHARE,
    label: "USDC Vault",
    denomination: TOKEN,
    amountRequested: "1",
    createsShareAccount: false,
    unsignedTransaction: "AQ==",
    lastValidBlockHeight: "100",
    ...build,
  });
  await seedEarnAttempt(getDb(env), { ...scope, id: ATTEMPT, buildRef: { kind, id: "build" } });
}

const landed = (overrides: Partial<LandedNetworkFee> = {}): LandedNetworkFee => ({
  attemptId: ATTEMPT,
  organizationId: scope.organizationId,
  lamports: "5000",
  feePayer: OWNER,
  blockTime: "1700000000",
  ...overrides,
});

const fees = () =>
  getDb(env).queryMany(
    `SELECT attempt_id, project_id, environment, status, owner_address, fee_mode, fee_payer,
            lamports, landed_at
       FROM operation_attempt_network_fees`
  );

describe("network fees", () => {
  it.each([
    { feeMode: "wallet", feePayer: null, paidBy: OWNER },
    { feeMode: "partner", feePayer: PAYER, paidBy: PAYER },
    { feeMode: "sponsored", feePayer: PAYER, paidBy: PAYER },
  ] as const)("records who paid a $feeMode fee", async ({ feeMode, feePayer, paidBy }) => {
    await seedDirectAttempt({ feeMode, feePayer });
    expect(await insertNetworkFee(getDb(env), landed({ feePayer: paidBy }))).toBe(1);
    expect(await fees()).toEqual([
      {
        attempt_id: ATTEMPT,
        project_id: scope.projectId,
        environment: "sandbox",
        status: "active",
        owner_address: OWNER,
        fee_mode: feeMode,
        fee_payer: paidBy,
        lamports: 5_000,
        landed_at: new Date(LANDED),
      },
    ]);
  });

  it.each([
    { build: "self-paid", feePayer: null, charged: PAYER },
    { build: "sponsored", feePayer: PAYER, charged: OWNER },
    { build: "self-paid", feePayer: null, charged: null },
  ])("records nothing when a $build build was charged to $charged", async (paid) => {
    await seedDirectAttempt({ feePayer: paid.feePayer });
    expect(await insertNetworkFee(getDb(env), landed({ feePayer: paid.charged }))).toBe(0);
    expect(await fees()).toEqual([]);
  });

  it("names no owner for a custody wallet, so Treasury fees never count as a customer's", async () => {
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      provider: "privy",
      id: "cwlt_network_fee",
      publicKey: OWNER,
    });
    await seedDirectAttempt({ custodyWalletId: "cwlt_network_fee" });
    await insertNetworkFee(getDb(env), landed());
    expect(await fees()).toMatchObject([{ owner_address: null, fee_payer: OWNER }]);
  });

  it("finds the payer of a queued withdrawal's build", async () => {
    await getDb(env).execute(
      `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider, kind,
         owner_address, vault_address, share_mint, token_mint, label, activated_at)
       VALUES ('position', ?, ?, 'sandbox', 'hastra', 'vault_direct', ?, ?, ?, ?, 'Hastra', sdp_iso_now())`,
      [scope.organizationId, scope.projectId, OWNER, VAULT, SHARE, TOKEN]
    );
    await createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env)).createWalletTransaction({
      ...scope,
      id: "queued-build",
      provider: "hastra",
      positionId: "position",
      action: "cancel",
      operationOnly: true,
      mechanism: "operator_redemption",
      ownerAddress: OWNER,
      vaultAddress: VAULT,
      tokenMint: TOKEN,
      shareMint: SHARE,
      requestAddress: PAYER,
      shareDecimals: 6,
      assetDecimals: 6,
      intermediateMint: TOKEN,
      feeMode: "sponsored",
      feePayer: PAYER,
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "100",
    });
    await seedEarnAttempt(getDb(env), {
      ...scope,
      id: ATTEMPT,
      buildRef: { kind: "earn.queued_transaction", id: "queued-build" },
    });
    await insertNetworkFee(getDb(env), landed({ feePayer: PAYER }));
    expect(await fees()).toMatchObject([
      { owner_address: OWNER, fee_mode: "sponsored", fee_payer: PAYER, lamports: 5_000 },
    ]);
  });

  it("keeps the first fee when a settled transaction is read again", async () => {
    await seedDirectAttempt();
    await insertNetworkFee(getDb(env), landed());
    expect(await insertNetworkFee(getDb(env), landed({ lamports: "9000" }))).toBe(0);
    expect(await fees()).toMatchObject([{ lamports: 5_000 }]);
  });

  it("leaves a fee undated until a later read has the block time", async () => {
    await seedDirectAttempt();
    await insertNetworkFee(getDb(env), landed({ blockTime: null }));
    // A second read without a date has nothing to add, so it leaves the row alone.
    expect(await insertNetworkFee(getDb(env), landed({ blockTime: null }))).toBe(0);
    expect(await fees()).toMatchObject([{ lamports: 5_000, landed_at: null }]);

    // Only the date is still open. The fee stays the first one read.
    await insertNetworkFee(getDb(env), landed({ lamports: "9000" }));
    expect(await fees()).toMatchObject([{ lamports: 5_000, landed_at: new Date(LANDED) }]);
  });

  it("records nothing for an id that names no attempt of the organization", async () => {
    await seedDirectAttempt();
    const db = getDb(env);
    expect(await insertNetworkFee(db, landed({ attemptId: null }))).toBe(0);
    expect(await insertNetworkFee(db, landed({ attemptId: "legacy-request-key" }))).toBe(0);
    expect(await insertNetworkFee(db, landed({ organizationId: otherOrganization }))).toBe(0);
    expect(
      await runWithTenantDatabaseIdentity({ organizationId: otherOrganization }, () =>
        insertNetworkFee(db, landed())
      )
    ).toBe(0);
    expect(await fees()).toEqual([]);
  });

  it.each([
    { differs: "kind", build: {}, kind: "earn.queued_transaction" },
    { differs: "project", build: { projectId: "prj_network_fees_production" } },
    { differs: "environment", build: { environment: "production" } },
  ] as const)("takes no payer from a build of another $differs", async (mismatch) => {
    await seedDirectAttempt(mismatch.build, "kind" in mismatch ? mismatch.kind : undefined);
    expect(await insertNetworkFee(getDb(env), landed())).toBe(0);
    expect(await fees()).toEqual([]);
  });

  it("looks up both build tables by key under row security", async () => {
    await seedDirectAttempt();
    const db = getDb(env);
    const execute = vi.spyOn(db, "execute");
    await insertNetworkFee(db, landed());
    const [sql, params] = required(execute.mock.calls[0]);
    execute.mockRestore();
    const plan = await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL enable_seqscan = off");
      return tx.queryMany(`EXPLAIN ${sql}`, params);
    });
    // An index scan without this condition still reads every build.
    expect(JSON.stringify(plan).match(/Index Cond: \(id = attempt\.build_id\)/g)).toHaveLength(2);
  });
});
