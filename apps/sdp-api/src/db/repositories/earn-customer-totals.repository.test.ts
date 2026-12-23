import { sumDecimalAmounts } from "@sdp/payments/decimal";
import { type EarnTransactionFailureCode, OPERATION_NETWORK_FEE_KIND } from "@sdp/types/operations";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { listCustomerHistory } from "@/db/repositories/earn-customer-routes.repository";
import {
  createPostgresEarnMovementsRepository,
  queuedFulfillmentMovementId,
} from "@/db/repositories/earn-movements.repository";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedEarnAttempt, seedEarnAuthzTenant } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import {
  type CustomerPeriod,
  sumCustomerNetworkFees,
  sumCustomerSettlements,
} from "./earn-customer-totals.repository";
import { insertNetworkFee } from "./earn-network-fees.repository";

const OWNER = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const OTHER_OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const CUSTODY_WALLET = "cwlt_customer_totals";
const SETTLED = "2026-03-07T12:00:00.000Z";

// 8 March 2026 is 23 hours long in New York, so a period counted in local days loses its last hour.
const DAY_BEFORE = "2026-03-06T23:59:59.999Z";
const FIRST_INSTANT = "2026-03-07T00:00:00.000Z";
const LAST_INSTANT = "2026-03-08 23:59:59.999";
const DAY_AFTER = "2026-03-09T00:00:00.000Z";
const WEEKEND = { from: "2026-03-07", to: "2026-03-08" };

/** A queued withdrawal its customer cancelled: it paid nothing out. */
const CANCELLED = { status: "cancelled", fulfilled_at: null, cancelled_at: SETTLED };

type FeeQuote = { mode: keyof typeof OPERATION_NETWORK_FEE_KIND; sol: string };
type Row = Record<string, string | number | boolean | null>;
type Holding = Awaited<ReturnType<typeof seedHolding>>;

let scope: OperationScope;
let otherProject: OperationScope;

beforeEach(async () => {
  await seedTestDatabase(env);
  const tenant = await seedEarnAuthzTenant(env, "customer_totals", { environment: "sandbox" });
  scope = { organizationId: tenant.org.id, projectId: tenant.project.id, environment: "sandbox" };
  otherProject = { ...scope, projectId: "prj_customer_totals_production" };
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    provider: "privy",
    id: CUSTODY_WALLET,
    publicKey: OTHER_OWNER,
  });
});

async function insert(table: string, row: Row) {
  const columns = Object.keys(row);
  await getDb(env).execute(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    Object.values(row)
  );
}

/** A vault holding, and the columns its ledger rows repeat. */
async function seedHolding(id: string, tokenMint: string, columns: Row = {}) {
  const holding = {
    organization_id: scope.organizationId,
    project_id: scope.projectId,
    environment: scope.environment,
    provider: "veda",
    owner_address: OWNER,
    custody_wallet_id: null,
    vault_address: `vault-${id}`,
    ...columns,
  };
  await insert("earn_positions", {
    id,
    kind: "vault_direct",
    share_mint: "share",
    token_mint: tokenMint,
    label: id,
    activated_at: SETTLED,
    ...holding,
  });
  return { ...holding, position_id: id };
}

/** A finalized atomic movement unless `columns` says otherwise. */
const seedMovement = (id: string, holding: Holding, columns: Row) =>
  insert("earn_movements", {
    id,
    ...holding,
    execution_model: "vault_direct",
    status: "finalized",
    confirmed_at: SETTLED,
    settled_at: SETTLED,
    denomination: "denomination",
    amount_requested: "1",
    signature: `signature-${id}`,
    signed_transaction: "AQ==",
    last_valid_block_height: "100",
    request_id: id,
    idempotency_fingerprint: id,
    ...columns,
  });

const seedDeposit = (id: string, holding: Holding, amount: string | null, columns: Row = {}) =>
  seedMovement(id, holding, { direction: "deposit", amount_settled: amount, ...columns });

const seedWithdrawal = (id: string, holding: Holding, payout: string | null, columns: Row = {}) =>
  seedMovement(id, holding, {
    direction: "withdrawal",
    amount_settled: "1",
    token_amount_settled: payout,
    ...columns,
  });

/** A queued withdrawal, fulfilled unless `columns` says otherwise. */
const seedRequest = (id: string, holding: Holding, paid: string | null, columns: Row = {}) =>
  insert("earn_vault_withdrawal_requests", {
    id,
    ...holding,
    owner_address: holding.owner_address ?? OTHER_OWNER,
    token_mint: "token",
    share_mint: "share",
    request_address: `address-${id}`,
    status: "fulfilled",
    fulfilled_at: SETTLED,
    assets_paid: paid,
    shares: "1",
    quoted_assets: "1",
    share_decimals: 6,
    asset_decimals: 6,
    discount_bps: 0,
    maturity_timestamp: 10,
    deadline_timestamp: 20,
    client_request_id: id,
    idempotency_fingerprint: id,
    ...columns,
  });

/** What the customer signed for a queued withdrawal, finalized unless `columns` says otherwise. */
const seedAction = (id: string, requestId: string, columns: Row = {}) =>
  insert("earn_vault_withdrawal_request_actions", {
    id,
    organization_id: scope.organizationId,
    project_id: scope.projectId,
    environment: scope.environment,
    withdrawal_request_id: requestId,
    action: "request",
    status: "finalized",
    signature: `signature-${id}`,
    signed_transaction: "AQ==",
    last_valid_block_height: "100",
    client_request_id: id,
    idempotency_fingerprint: id,
    confirmed_at: LAST_INSTANT,
    settled_at: LAST_INSTANT,
    ...columns,
  });

/** The ledger row a fulfilled request gets once its closing transaction is known. */
const seedPayout = (requestId: string, holding: Holding, paid: string) =>
  seedWithdrawal(queuedFulfillmentMovementId(requestId), holding, paid, {
    withdrawal_request_id: requestId,
    provider_reference: requestId,
    signed_transaction: null,
    last_valid_block_height: null,
    request_id: null,
  });

const settlements = (period: CustomerPeriod = {}, tenant = scope) =>
  sumCustomerSettlements(getDb(env), tenant, period);

describe("customer settlement totals", () => {
  it("equals the lifetime ledger while the period is open", async () => {
    const kamino = await seedHolding("kamino", "usdc", { provider: "kamino" });
    await seedDeposit("kamino-receipt", kamino, "10.5", {
      deposit_receipt_observed_at: SETTLED,
      amount_requested: "11",
      token_amount_settled: "10.5",
      shares_out: "10",
    });
    await seedDeposit("kamino-no-receipt", kamino, "3");
    await seedWithdrawal("kamino-paid", kamino, "2.250001");
    await seedWithdrawal("kamino-no-payout", kamino, null);

    const veda = await seedHolding("veda", "usdc", { owner_address: OTHER_OWNER });
    await seedDeposit("veda-deposit", veda, "4");
    await seedDeposit("veda-failed", veda, null, {
      status: "failed",
      confirmed_at: null,
      settled_at: null,
      failure_reason: "refused",
    });
    await seedWithdrawal("veda-in-flight", veda, null, { status: "confirmed", settled_at: null });
    await seedRequest("veda-in-ledger", veda, "1.1");
    await seedPayout("veda-in-ledger", veda, "1.1");
    await seedRequest("veda-queue-only", veda, "0.9");
    await seedRequest("veda-queue-unvalued", veda, null);
    await seedRequest("veda-open", veda, null, { status: "pending", fulfilled_at: null });
    await seedRequest("veda-cancelled", veda, null, CANCELLED);

    // An import with no deposit counts once a watch has seen its holding.
    const imported = await seedHolding("import", "pyusd");
    await getDb(env).execute(
      "UPDATE earn_positions SET cost_basis_known = false WHERE id = 'import'"
    );
    await seedWithdrawal("import-exit", imported, "7");
    const { position_id: _, custody_wallet_id: __, ...watched } = imported;
    await insert("earn_customer_routes", {
      ...watched,
      build_id: "watch",
      strategy_id: "strategy",
      token_mint: "pyusd",
      share_mint: "share",
      last_valid_block_height: "100",
      status: "active",
    });

    // Neither belongs to a customer of this project.
    const treasury = { owner_address: null, custody_wallet_id: CUSTODY_WALLET };
    await seedDeposit("treasury", await seedHolding("treasury", "usdc", treasury), "100");
    const elsewhere = { project_id: otherProject.projectId };
    await seedDeposit("elsewhere", await seedHolding("elsewhere", "usdc", elsewhere), "50");

    const totals = await settlements();
    expect(totals).toEqual([
      { token_mint: "pyusd", deposits: "0", withdrawals: "7", unvalued_count: 0 },
      { token_mint: "usdc", deposits: "14.5", withdrawals: "4.250001", unvalued_count: 3 },
    ]);

    const customers = (await listCustomerHistory(getDb(env), scope)).filter((row) => row.tracked);
    const lifetime = await createPostgresEarnMovementsRepository(
      getDb(env)
    ).aggregatePositionLedgers({
      ...scope,
      positionIds: customers.map((row) => row.id),
      changedSince: SETTLED,
    });
    for (const total of totals) {
      const ledgers = customers
        .filter((row) => row.token_mint === total.token_mint)
        .map((row) => required(lifetime.get(row.id)));
      expect({
        deposits: sumDecimalAmounts(ledgers.map((ledger) => ledger.finalizedDeposits)),
        withdrawals: sumDecimalAmounts(ledgers.map((ledger) => ledger.finalizedWithdrawals)),
        unvalued: ledgers.reduce(
          (sum, ledger) => sum + ledger.unvaluedDepositCount + ledger.unvaluedWithdrawalCount,
          0
        ),
      }).toEqual({
        deposits: total.deposits,
        withdrawals: total.withdrawals,
        unvalued: total.unvalued_count,
      });
    }

    expect(await settlements({}, otherProject)).toMatchObject([{ deposits: "50" }]);
  });

  it("counts whole UTC days, both ends included, in any session time zone", async () => {
    const veda = await seedHolding("veda", "usdc");
    await seedDeposit("before", veda, "1", { settled_at: DAY_BEFORE });
    await seedDeposit("first", veda, "2", { settled_at: FIRST_INSTANT });
    await seedDeposit("last", veda, "4", { settled_at: LAST_INSTANT });
    await seedDeposit("after", veda, "8", { settled_at: DAY_AFTER });
    await seedRequest("queued-last", veda, "0.1", { fulfilled_at: LAST_INSTANT });
    await seedRequest("queued-after", veda, "0.2", { fulfilled_at: DAY_AFTER });

    for (const zone of ["UTC", "America/New_York"]) {
      const read = (period: CustomerPeriod) =>
        getDb(env).transaction(async (tx) => {
          await tx.execute(`SET LOCAL TIME ZONE '${zone}'`);
          return sumCustomerSettlements(tx, scope, period);
        });
      expect(await read(WEEKEND)).toMatchObject([{ deposits: "6", withdrawals: "0.1" }]);
      expect(await read({ from: WEEKEND.from })).toMatchObject([
        { deposits: "14", withdrawals: "0.3" },
      ]);
      expect(await read({ to: WEEKEND.to })).toMatchObject([{ deposits: "7", withdrawals: "0.1" }]);
      expect(await read({})).toMatchObject([{ deposits: "15", withdrawals: "0.3" }]);
    }
    // The widest dates the API accepts.
    expect(await settlements({ from: "0001-01-01", to: "9999-12-31" })).toEqual(
      await settlements()
    );
  });

  it("keeps a token's row at zero when nothing settled in the period", async () => {
    await seedDeposit("deposit", await seedHolding("veda", "usdc"), "5");
    expect(await settlements({ from: "2026-04-01" })).toEqual([
      { token_mint: "usdc", deposits: "0", withdrawals: "0", unvalued_count: 0 },
    ]);
  });

  it("counts the fee but excludes a withdrawal from an untracked position of the same wallet", async () => {
    const tracked = await seedHolding("tracked", "usdc");
    await seedDeposit("deposit", tracked, "10", { settled_at: DAY_BEFORE });
    const imported = await seedHolding("imported", "usdc");
    await getDb(env).execute(
      "UPDATE earn_positions SET cost_basis_known = false WHERE id = 'imported'"
    );
    await seedWithdrawal("exit", imported, "7");
    await seedFee("exit", "6000");

    expect(await settlements(WEEKEND)).toEqual([
      { token_mint: "usdc", deposits: "0", withdrawals: "0", unvalued_count: 0 },
    ]);
    expect(await networkFees(WEEKEND)).toEqual({ "actual network_wallet": ["0.000006", 1] });
  });

  it("counts a settlement with an unreadable date only while the period is open", async () => {
    const veda = await seedHolding("veda", "usdc");
    await seedDeposit("dated", veda, "1");
    await seedDeposit("undated", veda, "2", { settled_at: "yesterday" });
    expect(await settlements()).toMatchObject([{ deposits: "3" }]);
    expect(await settlements(WEEKEND)).toMatchObject([{ deposits: "1" }]);
    expect(await networkFees()).toEqual({ unknown: [null, 2] });
    expect(await networkFees(WEEKEND)).toEqual({ unknown: [null, 1] });
  });
});

/** The fee a landed attempt paid. */
async function seedFee(id: string, lamports: string, columns: Row = {}, tenant = scope) {
  await seedAttempt(id, null, tenant);
  await insert("operation_attempt_network_fees", {
    attempt_id: id,
    organization_id: tenant.organizationId,
    project_id: tenant.projectId,
    environment: tenant.environment,
    owner_address: OWNER,
    fee_mode: "wallet",
    fee_payer: OWNER,
    lamports,
    landed_at: SETTLED,
    ...columns,
  });
}

/** An attempt whose operation's review priced the network fee, or did not. */
async function seedAttempt(
  id: string,
  quote: FeeQuote | null,
  tenant = scope,
  buildRef = { kind: "earn.strategy_transaction", id: "build" }
) {
  const db = getDb(env);
  await seedEarnAttempt(db, { ...tenant, id, buildRef });
  if (quote === null) return;
  const fees = [
    { kind: "performance", bps: 1_000 },
    { kind: OPERATION_NETWORK_FEE_KIND[quote.mode], mint: SOL_MINT, value: quote.sol },
  ];
  await db.execute("UPDATE operations SET terms = ?::jsonb WHERE id = ?", [
    JSON.stringify({ fees }),
    `op_${id}`,
  ]);
}

async function seedRelease(
  id: string,
  holding: Holding,
  quote: FeeQuote | null,
  outcome: "finalized" | EarnTransactionFailureCode
) {
  const db = getDb(env);
  const buildId = `build-${id}`;
  await seedAttempt(id, quote, scope, { kind: "earn.queued_transaction", id: buildId });
  await db.execute("UPDATE operation_attempts SET execution_requested_at = ? WHERE id = ?", [
    DAY_BEFORE,
    id,
  ]);
  await insert("earn_wallet_withdrawal_request_transactions", {
    id: buildId,
    ...holding,
    action: "cancel",
    operation_only: true,
    mechanism: "operator_redemption",
    token_mint: "token",
    share_mint: "share",
    request_address: `address-${id}`,
    share_decimals: 6,
    asset_decimals: 6,
    intermediate_mint: "intermediate",
    unsigned_transaction: "AQ==",
    last_valid_block_height: "100",
    consumed_attempt_id: id,
    consumed_at: DAY_BEFORE,
    release_finalized_at: outcome === "finalized" ? LAST_INSTANT : null,
  });
  if (outcome === "finalized") return;
  await db.execute(
    `UPDATE operations SET status = 'failed', resource_ref = ?::jsonb, error = ?::jsonb,
       updated_at = ? WHERE id = ?`,
    [
      JSON.stringify({ kind: "earn.redemption_release", id: buildId }),
      JSON.stringify({ code: outcome }),
      FIRST_INSTANT,
      `op_${id}`,
    ]
  );
}

async function networkFees(period: CustomerPeriod = {}, tenant = scope) {
  const rows = await sumCustomerNetworkFees(getDb(env), tenant, period);
  return Object.fromEntries(
    rows.map((row) => [
      [row.basis, row.kind].filter(Boolean).join(" "),
      [row.sol, row.transaction_count],
    ])
  );
}

/** One recorded fee per ten deposits. Every attempt has a quote. */
async function seedFeeHistory() {
  const db = getDb(env);
  const holding = await seedHolding("history", "usdc");
  await db.execute(
    `INSERT INTO operations
       (id, organization_id, project_id, environment, kind, status, intent, source, principal,
        action_principal, request_key, fingerprint, action_id, terms)
     SELECT 'op_' || i, ?, ?, ?, 'earn.deposit', 'completed', '{"kind":"earn.deposit"}',
            '{}', '{}', '{}', 'attempt_' || i, 'fingerprint', 'action_' || i, ?::jsonb
       FROM generate_series(1, 2000) i`,
    [
      scope.organizationId,
      scope.projectId,
      scope.environment,
      JSON.stringify({
        fees: [{ kind: OPERATION_NETWORK_FEE_KIND.partner, mint: SOL_MINT, value: "0.000005" }],
      }),
    ]
  );
  await db.execute(
    `INSERT INTO operation_attempts
       (id, operation_id, organization_id, project_id, environment, action_id, action_version, principal)
     SELECT request_key, id, organization_id, project_id, environment, action_id, action_version, principal
       FROM operations WHERE project_id = ?`,
    [scope.projectId]
  );
  await db.execute(
    `INSERT INTO earn_movements
       (id, organization_id, project_id, environment, provider, owner_address, vault_address,
        position_id, execution_model, direction, status, denomination, amount_requested,
        amount_settled, confirmed_at, settled_at, signature, signed_transaction,
        last_valid_block_height, request_id, idempotency_fingerprint)
     SELECT 'movement_' || id, organization_id, project_id, environment, ?, ?, ?, ?,
            'vault_direct', 'deposit', 'finalized', 'usdc', '1', '1', ?, ?, 'signature_' || id,
            'AQ==', '100', id, id
       FROM operation_attempts WHERE project_id = ?`,
    [
      holding.provider,
      OWNER,
      holding.vault_address,
      holding.position_id,
      SETTLED,
      SETTLED,
      scope.projectId,
    ]
  );
  await db.execute(
    `INSERT INTO operation_attempt_network_fees
       (attempt_id, organization_id, project_id, environment, owner_address, fee_mode,
        fee_payer, lamports, landed_at)
     SELECT 'attempt_' || i, ?, ?, ?, ?, 'wallet', ?, 6000, ? FROM generate_series(10, 2000, 10) i`,
    [scope.organizationId, scope.projectId, scope.environment, OWNER, OWNER, SETTLED]
  );
  await db.execute(
    "ANALYZE operations, operation_attempts, earn_movements, operation_attempt_network_fees"
  );
}

/** Explain the exact statement that produced the totals, including its date bounds. */
async function readFeeQuery(period: CustomerPeriod) {
  const query = vi.spyOn(getDb(env), "queryMany");
  try {
    const totals = await networkFees(period);
    const [sql, params] = required(query.mock.calls[0]);
    return { totals, sql, params };
  } finally {
    query.mockRestore();
  }
}

interface PlanNode {
  Plans?: PlanNode[];
  "Relation Name"?: string;
  "Index Cond"?: string;
  "Actual Loops": number;
}

function planNodes(node: PlanNode): PlanNode[] {
  return node.Plans ? [node, ...node.Plans.flatMap(planNodes)] : [node];
}

describe("customer network fees", () => {
  it("looks up each landed attempt once and prices only those without a receipt under tenant RLS", async () => {
    await seedFeeHistory();
    await runWithTenantDatabaseIdentity(scope, async () => {
      const db = getDb(env);
      for (const period of [{}, { from: WEEKEND.from }]) {
        const { totals, sql, params } = await readFeeQuery(period);
        expect(totals).toEqual({
          "actual network_wallet": ["0.0012", 200],
          "quoted network_partner": ["0.009", 1800],
        });

        const plan = required(
          await db.queryOne<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
            `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`,
            params
          )
        );
        const scans = planNodes(plan["QUERY PLAN"][0].Plan);
        // Inspect the executed lookups. The failed-release branch also has
        // an attempt index scan, but it never runs for this fixture.
        for (const [table, loops] of [
          ["operation_attempt_network_fees", 2000],
          ["operation_attempts", 1800],
        ] as const) {
          expect(scans).toContainEqual(
            expect.objectContaining({
              "Relation Name": table,
              "Index Cond": expect.stringContaining(".attempt_id"),
              "Actual Loops": loops,
            })
          );
        }
      }
    });
  });

  it("adds up what each payer paid for customers of the project", async () => {
    await seedFee("wallet-1", "5000");
    await seedFee("wallet-2", "10000");
    await seedFee("partner", "5000", { fee_mode: "partner", fee_payer: OTHER_OWNER });
    await seedFee("sponsored", "7001", { fee_mode: "sponsored", fee_payer: OTHER_OWNER });
    await seedFee("treasury", "900", { owner_address: null });
    await seedFee("archived", "900", { status: "archived" });
    await seedFee("elsewhere", "900", {}, otherProject);

    expect(await networkFees()).toEqual({
      "actual network_wallet": ["0.000015", 2],
      "actual network_partner": ["0.000005", 1],
      "actual network_sponsored": ["0.000007001", 1],
    });
    expect(await networkFees({}, otherProject)).toEqual({
      "actual network_wallet": ["0.0000009", 1],
    });
    expect(
      await runWithTenantDatabaseIdentity({ organizationId: "org_other" }, () => networkFees())
    ).toEqual({});
  });

  it("dates a fee by its UTC block time and reports one without a block time as a gap", async () => {
    await seedFee("before", "1", { landed_at: DAY_BEFORE });
    await seedFee("first", "2", { landed_at: FIRST_INSTANT });
    await seedFee("last", "4", { landed_at: `${LAST_INSTANT}Z` });
    await seedFee("after", "8", { landed_at: DAY_AFTER });
    await seedFee("undated", "16", { landed_at: null });

    expect(await networkFees(WEEKEND)).toEqual({
      "actual network_wallet": ["0.000000006", 2],
      "undated network_wallet": ["0.000000016", 1],
    });
    expect(await networkFees()).toEqual({ "actual network_wallet": ["0.000000031", 5] });
  });

  it("reports a landed transaction with no recorded fee as quoted or unknown", async () => {
    const veda = await seedHolding("veda", "usdc");
    await seedAttempt("quoted", { mode: "partner", sol: "0.000005" });
    await seedDeposit("quoted", veda, "1");
    await seedAttempt("unpriced", null);
    await seedDeposit("unpriced", veda, "1");
    await seedDeposit("before-operations", veda, "1");
    await seedAttempt("replaced", { mode: "partner", sol: "0.000005" });
    await getDb(env).execute("UPDATE operations SET action_version = 2 WHERE id = 'op_replaced'");
    await seedDeposit("replaced", veda, "1");

    // A recorded fee replaces the quote, and what never landed owes no fee.
    await seedFee("recorded", "5000");
    await seedDeposit("recorded", veda, "1");
    await seedAttempt("in-flight", { mode: "partner", sol: "0.000005" });
    await seedDeposit("in-flight", veda, null, { status: "confirmed", settled_at: null });
    const treasury = { owner_address: null, custody_wallet_id: CUSTODY_WALLET };
    await seedDeposit("treasury", await seedHolding("treasury", "usdc", treasury), "1");

    const expected = {
      "actual network_wallet": ["0.000005", 1],
      "quoted network_partner": ["0.000005", 1],
      unknown: [null, 3],
    };
    expect(await networkFees()).toEqual(expected);
    expect(await networkFees(WEEKEND)).toEqual(expected);
    expect(await networkFees({ from: "2026-04-01" })).toEqual({});
  });

  it("finds every kind of landed transaction once", async () => {
    const quote = { mode: "wallet", sol: "0.000005" } as const;
    const veda = await seedHolding("veda", "usdc");
    // The payment of a provider order is final before the provider settles it.
    await seedAttempt("order", quote);
    await seedDeposit("order", veda, null, {
      status: "confirmed",
      settled_at: null,
      chain_finalized_at: FIRST_INSTANT,
    });
    // The customer signed the request, not the payout its solver sent.
    await seedAttempt("request", quote);
    await seedRequest("queued", veda, "1");
    await seedPayout("queued", veda, "1");
    await seedAction("request", "queued");
    // A cancelled withdrawal landed twice: when it was requested and when it was cancelled.
    await seedRequest("cancelled", veda, null, CANCELLED);
    for (const action of ["request", "cancel"]) {
      await seedAttempt(`cancelled-${action}`, quote);
      await seedAction(`cancelled-${action}`, "cancelled", { action });
    }
    // Releasing a redemption writes neither a movement nor an action.
    await seedRelease("release", veda, quote, "finalized");
    expect(await networkFees(WEEKEND)).toEqual({ "quoted network_wallet": ["0.000025", 5] });
    expect(await networkFees({ from: WEEKEND.to })).toEqual({
      "quoted network_wallet": ["0.00002", 4],
    });
  });

  it("dates failed releases by observation until a recorded fee supplies the block time", async () => {
    const veda = await seedHolding("veda", "usdc");
    const quote = { mode: "wallet", sol: "0.000005" } as const;
    await seedRelease("quoted", veda, quote, "TRANSACTION_FAILED");
    await seedRelease("unknown", veda, null, "TRANSACTION_FAILED");
    await seedRelease("expired", veda, quote, "TRANSACTION_EXPIRED");

    const expected = { "quoted network_wallet": ["0.000005", 1], unknown: [null, 1] };
    expect(await networkFees(WEEKEND)).toEqual(expected);
    expect(await networkFees()).toEqual(expected);
    expect(await networkFees({ to: "2026-03-06" })).toEqual({});
    expect(await networkFees({ from: WEEKEND.to })).toEqual({});

    // The transaction landed one second before SDP observed the failure at midnight UTC.
    await insertNetworkFee(getDb(env), {
      attemptId: "quoted",
      organizationId: scope.organizationId,
      feePayer: OWNER,
      lamports: "6000",
      blockTime: String(Math.floor(Date.parse(DAY_BEFORE) / 1000)),
    });
    expect(await networkFees(WEEKEND)).toEqual({ unknown: [null, 1] });
    expect(await networkFees({ to: "2026-03-06" })).toEqual({
      "actual network_wallet": ["0.000006", 1],
    });
    expect(await networkFees()).toEqual({
      "actual network_wallet": ["0.000006", 1],
      unknown: [null, 1],
    });
  });

  it("ignores a failure for another action or release", async () => {
    const veda = await seedHolding("veda", "usdc");
    await seedRelease("replaced", veda, null, "TRANSACTION_FAILED");
    await seedRelease("other", veda, null, "TRANSACTION_FAILED");
    await seedRelease("movement", veda, null, "TRANSACTION_FAILED");
    await getDb(env).execute("UPDATE operations SET action_version = 2 WHERE id = 'op_replaced'");
    await getDb(env).execute(
      `UPDATE operations SET resource_ref = '{"kind":"earn.redemption_release","id":"build-replaced"}'
        WHERE id = 'op_other'`
    );
    await getDb(env).execute(
      `UPDATE operations SET resource_ref = '{"kind":"earn.movement","id":"build-movement"}'
        WHERE id = 'op_movement'`
    );
    expect(await networkFees()).toEqual({});
  });

  it("counts a failure with no recorded fee only when a receipt showed it", async () => {
    // A failure never settles, so it counts on the day SDP saw it.
    const failed = (code: EarnTransactionFailureCode | null) => ({
      status: "failed",
      failure_code: code,
      failure_reason: "reason",
      confirmed_at: null,
      settled_at: null,
      updated_at: LAST_INSTANT,
    });
    const veda = await seedHolding("veda", "usdc");
    await seedAttempt("deposit", { mode: "wallet", sol: "0.000005" });
    await seedDeposit("deposit", veda, null, failed("TRANSACTION_FAILED"));
    await seedRequest("queued", veda, null, {
      status: "failed",
      failure_reason: "reason",
      fulfilled_at: null,
    });
    await seedAction("request", "queued", failed("TRANSACTION_FAILED"));
    await seedFee("recorded", "5000");
    await seedDeposit("recorded", veda, null, failed("TRANSACTION_FAILED"));

    // One never landed, and an older failure does not say.
    await seedDeposit("expired", veda, null, failed("TRANSACTION_EXPIRED"));
    await seedDeposit("unclassified", veda, null, failed(null));

    expect(await networkFees(WEEKEND)).toEqual({
      "actual network_wallet": ["0.000005", 1],
      "quoted network_wallet": ["0.000005", 1],
      unknown: [null, 1],
    });
    expect(await networkFees({ from: "2026-03-09" })).toEqual({});
  });

  it("reads recorded fees through the project index under row security", async () => {
    const plan = await runWithTenantDatabaseIdentity(scope, async () => {
      const { sql, params } = await readFeeQuery(WEEKEND);
      return getDb(env).transaction(async (tx) => {
        await tx.execute("SET LOCAL enable_seqscan = off");
        return tx.queryMany(`EXPLAIN ${sql}`, params);
      });
    });
    expect(JSON.stringify(plan)).toMatch(/operation_attempt_network_fees_project_landed/);
  });
});
