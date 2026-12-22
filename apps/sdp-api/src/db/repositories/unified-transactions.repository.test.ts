import {
  PAYMENT_TRANSACTION_KINDS,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { SOL_MINT, wellKnownMint } from "@sdp/types/well-known-tokens";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import {
  decodeTimestampKeysetCursor,
  encodeKeysetCursor,
  encodeTimestampKeysetCursor,
} from "@/lib/keyset-cursor";
import { customerHistory } from "@/routes/earn/core/customer-history";
import { unifiedTransactionsQuerySchema } from "@/routes/transactions/schemas";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { listLegacyCustomerMovements } from "./earn-customer-routes.repository";
import { createPostgresEarnMovementsRepository } from "./earn-movements.repository";
import type { SummarizeUnifiedTransactionsInput } from "./unified-transactions.repository";
import { createPostgresUnifiedTransactionsRepository } from "./unified-transactions.repository.postgres";

const PROJECT = "prj_unified_transactions";
const WALLET = "wallet_unified_transactions";
const CUSTODY_WALLET = "cwlt_unified_transactions";
const OTHER_CUSTODY_WALLET = "cwlt_unified_transactions_other";
const CREATED_AT = "2026-09-15T10:00:00.000Z";

async function seedTransfer(input: {
  id: string;
  type: string;
  status: string;
  custodyWalletId: string | null;
  counterpartyId: string | null;
  createdAt?: string;
  token?: string;
  amount?: string;
}): Promise<void> {
  if (input.counterpartyId !== null) {
    await getDb(env).execute(
      `INSERT INTO counterparties (id, organization_id, project_id, entity_type, display_name)
       VALUES (?, ?, ?, 'individual', ?)
       ON CONFLICT (id) DO NOTHING`,
      [input.counterpartyId, TEST_ORG.id, PROJECT, input.counterpartyId]
    );
  }
  await getDb(env)
    .prepare(
      `INSERT INTO payment_transfers
         (id, organization_id, project_id, wallet_id, custody_wallet_id, source_address,
          destination_address, token, amount, type, direction, status, counterparty_id,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'source', 'destination', ?, ?, ?, 'outbound', ?, ?, ?, ?)`
    )
    .bind(
      input.id,
      TEST_ORG.id,
      PROJECT,
      WALLET,
      input.custodyWalletId,
      input.token ?? wellKnownMint("USDC", "devnet"),
      input.amount ?? "10",
      input.type,
      input.status,
      input.counterpartyId,
      input.createdAt ?? CREATED_AT,
      CREATED_AT
    )
    .run();
}

describe("UnifiedTransactionsRepository (postgres)", () => {
  afterEach(() => seedTestDatabase(env));

  beforeEach(async () => {
    await seedTestDatabase(env);
    const db = getDb(env);
    await db
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'individual', 'active')"
      )
      .bind(TEST_ORG.id, TEST_ORG.name, TEST_ORG.slug)
      .run();
    await db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(TEST_USER.id, TEST_USER.email)
      .run();
    await seedDefaultProjects(db, {
      organizationId: TEST_ORG.id,
      createdBy: TEST_USER.id,
      members: [],
      ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
    });
    for (const [id, walletId, publicKey] of [
      [CUSTODY_WALLET, WALLET, "UnifiedWallet111"],
      [OTHER_CUSTODY_WALLET, "wallet-other", "UnifiedWallet222"],
    ] as const) {
      await seedManagedCustodyWallet(db, {
        organizationId: TEST_ORG.id,
        projectId: PROJECT,
        provider: "local",
        id,
        walletId,
        publicKey,
      });
    }
  });

  it("separates two treasury transfers and four embedded movements through exit", async () => {
    const db = getDb(env);
    const usdc = wellKnownMint("USDC", "devnet");
    const owner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    for (const [id, amount, direction] of [
      ["fund", "5", "outbound"],
      ["return", "4.999998", "inbound"],
    ]) {
      await db.execute(
        `INSERT INTO payment_transfers
        (id,organization_id,project_id,wallet_id,custody_wallet_id,source_address,destination_address,token,amount,type,direction,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'transfer',?,'finalized',?,?)`,
        [
          id,
          TEST_ORG.id,
          PROJECT,
          WALLET,
          CUSTODY_WALLET,
          direction === "inbound" ? owner : "UnifiedWallet111",
          direction === "inbound" ? "UnifiedWallet111" : owner,
          usdc,
          amount,
          direction,
          CREATED_AT,
          CREATED_AT,
        ]
      );
    }
    for (const [provider, label, amount, payout] of [
      ["kamino", "Steakhouse", "3", "3"],
      ["veda", "Veda", "2", "1.999998"],
    ]) {
      await db.execute(
        `INSERT INTO earn_positions
        (id,organization_id,project_id,environment,provider,kind,owner_address,vault_address,share_mint,token_mint,label,activated_at,closed_at)
        VALUES (?,?,?,'sandbox',?,'vault_direct',?,?,?,?,?,?,?)`,
        [
          provider,
          TEST_ORG.id,
          PROJECT,
          provider,
          owner,
          provider,
          `shares-${provider}`,
          usdc,
          label,
          CREATED_AT,
          CREATED_AT,
        ]
      );
      for (const direction of ["deposit", "withdrawal"]) {
        const id = `${provider}-${direction}`;
        const deposit = direction === "deposit";
        await db.execute(
          `INSERT INTO earn_movements
          (id,organization_id,project_id,environment,provider,execution_model,direction,position_id,status,confirmed_at,settled_at,denomination,
           amount_requested,amount_settled,token_amount_settled,shares_out,owner_address,vault_address,signature,signed_transaction,last_valid_block_height,
           request_id,idempotency_fingerprint,created_at,updated_at,deposit_receipt_observed_at)
          VALUES (?,?,?,'sandbox',?,'vault_direct',?,?,'finalized',?,?,?,?,?,?,?,?,?,?,'AQ==','100',?,?,?,?,?)`,
          [
            id,
            TEST_ORG.id,
            PROJECT,
            provider,
            direction,
            provider,
            CREATED_AT,
            CREATED_AT,
            deposit ? usdc : `shares-${provider}`,
            amount,
            amount,
            deposit ? amount : payout,
            deposit ? amount : null,
            owner,
            provider,
            `sig-${id}`,
            id,
            id,
            CREATED_AT,
            CREATED_AT,
            deposit && provider === "kamino" ? CREATED_AT : null,
          ]
        );
      }
    }
    const tenant = {
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      environment: "sandbox",
    } as const;
    const repo = createPostgresUnifiedTransactionsRepository(db);
    const base: SummarizeUnifiedTransactionsInput = {
      ...tenant,
      modules: ["payments", "earn"],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      excludedRampProviders: [],
      createdAtFrom: CREATED_AT,
    };
    for (const [scope, count] of [
      ["organization", 2],
      ["customers", 4],
      ["all", 6],
      [undefined, 6],
    ] as const) {
      const input = { ...base, scope, limit: 1 };
      const ids = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await repo.list({ ...input, cursor });
        expect(page.rows).toHaveLength(1);
        ids.add(page.rows[0].id);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(ids.size).toBe(count);
      const summary = await inSandboxScope(() => repo.summarize(input));
      expect(summary.transactionCount).toBe(count);
      expect(summary.totals[0].amount).toBe(count === 6 ? "19.999996" : "9.999998");
    }
    expect(
      (await repo.list({ ...base, scope: "organization", limit: 10, search: "veda" })).rows
    ).toEqual([]);
    expect(
      (await repo.list({ ...base, scope: "customers", modules: ["payments"], limit: 10 })).rows
    ).toEqual([]);
    const read = (projectId: string) =>
      customerHistory(
        db,
        createPostgresEarnMovementsRepository(db),
        { ...tenant, projectId },
        [],
        { holdings: [], live: new Map() },
        Date.parse("2026-09-16T00:00:00Z")
      );
    await db.execute("UPDATE earn_movements SET created_at = ? WHERE id = ?", [
      "2026-09-15 10:00:00",
      "veda-deposit",
    ]);
    const first = await listLegacyCustomerMovements(db, tenant, owner, 2, null);
    expect(first[1].createdAt).toBe(CREATED_AT);
    const second = await listLegacyCustomerMovements(db, tenant, owner, 2, first[1]);
    expect([...first, ...second].map((row) => row.settled)).toEqual(["1.999998", "2", "3", "3"]);
    expect(
      await listLegacyCustomerMovements(db, { ...tenant, projectId: "other" }, owner, 2, null)
    ).toEqual([]);
    const { history } = await read(PROJECT);
    expect(history.positions).toMatchObject([
      { deposits: "3", withdrawals: "3", earned: "0" },
      { deposits: "2", withdrawals: "1.999998", earned: "-0.000002" },
    ]);
    expect((await read("other")).history.positions).toEqual([]);
    expect(history.references).toEqual({});
    const dashboard = { ...base, includeWalletIdentity: true, limit: 10 };
    const addressRows = await repo.list({ ...dashboard, scope: "customers" });
    expect(addressRows.rows.map((row) => row.activityWallet)).toEqual(
      Array(4).fill({ address: owner })
    );
    const treasury = await repo.list({ ...dashboard, scope: "organization" });
    expect(treasury.rows.map((row) => row.activityWallet)).toEqual(
      Array(2).fill({ address: "UnifiedWallet111" })
    );
    await db.execute(
      "INSERT INTO earn_customer_references (organization_id, project_id, environment, owner_address, external_id) VALUES (?, ?, 'sandbox', ?, 'customer_12345')",
      [TEST_ORG.id, PROJECT, owner]
    );
    const combined = await repo.list({ ...dashboard, scope: "all" });
    for (const row of combined.rows) {
      expect(row.activityWallet).toEqual(
        row.module === "earn"
          ? { address: owner, externalId: "customer_12345" }
          : { address: "UnifiedWallet111" }
      );
    }
    expect(
      (await repo.list({ ...base, scope: "all", limit: 10 })).rows.every(
        (row) => !row.activityWallet
      )
    ).toBe(true);
    expect((await read(PROJECT)).history.references).toEqual({ [owner]: "customer_12345" });
    expect((await read("other")).history.references).toEqual({});
    // A later settlement is measurable even when the original acquisition
    // is unknown. Count the position once across multiple deposits.
    await db.execute("UPDATE earn_positions SET cost_basis_known = false WHERE id = 'veda'");
    await db.execute(
      `INSERT INTO earn_movements
       SELECT (jsonb_populate_record(NULL::earn_movements, to_jsonb(m) || jsonb_build_object(
         'id','veda-next','request_id','veda-next','signature','sig-veda-next',
         'created_at','2026-09-15 11:00:00'))).*
       FROM earn_movements m WHERE id = 'veda-deposit'`
    );
    expect((await read(PROJECT)).history.positions).toMatchObject([
      { id: "kamino", firstActivity: CREATED_AT, lastActivity: "2026-09-15T11:00:00.000Z" },
      {
        id: "veda",
        deposits: "4",
        withdrawals: "1.999998",
        earned: null,
        firstActivity: CREATED_AT,
        lastActivity: "2026-09-15T11:00:00.000Z",
      },
    ]);
    await db.execute("DELETE FROM earn_movements WHERE id='kamino-deposit'");
    expect((await read(PROJECT)).history.positions.map((p) => p.id)).toEqual(["veda"]);
  });

  describe("movements signed outside SDP", () => {
    async function seedObserved(input: {
      id: string;
      custodyWalletId: string;
      direction: "inbound" | "outbound";
      source: string;
      destination: string;
    }): Promise<void> {
      await getDb(env).execute(
        `INSERT INTO payment_transfers
           (id, organization_id, project_id, wallet_id, custody_wallet_id, source_address,
            destination_address, token, amount, type, direction, status, signature,
            observed_at, instruction_index, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '1', 'transfer', ?, 'finalized', ?, now(), 0, ?, ?)`,
        [
          input.id,
          TEST_ORG.id,
          PROJECT,
          WALLET,
          input.custodyWalletId,
          input.source,
          input.destination,
          wellKnownMint("USDC", "devnet"),
          input.direction,
          `sig_${input.id}`,
          CREATED_AT,
          CREATED_AT,
        ]
      );
    }

    function list(custodyWalletId?: string) {
      return createPostgresUnifiedTransactionsRepository(getDb(env)).list({
        organizationId: TEST_ORG.id,
        projectId: PROJECT,
        modules: ["payments"],
        excludedRampProviders: [],
        paymentKinds: PAYMENT_TRANSACTION_KINDS,
        custodyWalletId,
        limit: 25,
      });
    }

    it("lists a send out as external_send and a move between wallets as internal_transfer", async () => {
      await seedObserved({
        id: "xfr_observed_out",
        custodyWalletId: CUSTODY_WALLET,
        direction: "outbound",
        source: "UnifiedWallet111",
        destination: "Elsewhere111",
      });
      await seedObserved({
        id: "xfr_observed_internal",
        custodyWalletId: CUSTODY_WALLET,
        direction: "inbound",
        source: "UnifiedWallet222",
        destination: "UnifiedWallet111",
      });
      await seedObserved({
        id: "xfr_observed_in",
        custodyWalletId: CUSTODY_WALLET,
        direction: "inbound",
        source: "Elsewhere111",
        destination: "UnifiedWallet111",
      });

      const kinds = Object.fromEntries((await list()).rows.map((row) => [row.id, row.kind]));
      expect(kinds).toEqual({
        xfr_observed_out: "external_send",
        xfr_observed_internal: "internal_transfer",
        xfr_observed_in: "deposit",
      });
      // The view's `kind` keeps what the previous API revision parses, so it still lists these
      // rows while it serves, or after a rollback to it.
      const previous = await getDb(env).queryMany<{ module_id: string; kind: string }>(
        "SELECT module_id, kind FROM unified_transactions WHERE module_id LIKE 'xfr_observed_%' ORDER BY module_id"
      );
      expect(previous).toEqual([
        { module_id: "xfr_observed_in", kind: "deposit" },
        { module_id: "xfr_observed_internal", kind: "deposit" },
        { module_id: "xfr_observed_out", kind: "pay" },
      ]);
    });

    // The move is recorded once, by the receiving wallet; the sending wallet lists it by address,
    // as it lists a payment SDP sent into it from another wallet.
    it("lists a row on each wallet it names by address", async () => {
      await seedObserved({
        id: "xfr_observed_internal",
        custodyWalletId: CUSTODY_WALLET,
        direction: "inbound",
        source: "UnifiedWallet222",
        destination: "UnifiedWallet111",
      });
      await getDb(env).execute(
        `INSERT INTO payment_transfers
           (id, organization_id, project_id, wallet_id, custody_wallet_id, source_address,
            destination_address, token, amount, type, direction, status, created_at, updated_at)
         VALUES ('xfr_sdp_into', ?, ?, 'wallet-other', ?, 'UnifiedWallet222', 'UnifiedWallet111',
           ?, '1', 'transfer', 'outbound', 'confirmed', ?, ?)`,
        [
          TEST_ORG.id,
          PROJECT,
          OTHER_CUSTODY_WALLET,
          wellKnownMint("USDC", "devnet"),
          CREATED_AT,
          CREATED_AT,
        ]
      );
      await seedTransfer({
        id: "xfr_unrelated",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: OTHER_CUSTODY_WALLET,
        counterpartyId: null,
      });

      const ids = async (wallet: string) => (await list(wallet)).rows.map((row) => row.id).sort();
      expect(await ids(OTHER_CUSTODY_WALLET)).toEqual([
        "xfr_observed_internal",
        "xfr_sdp_into",
        "xfr_unrelated",
      ]);
      expect(await ids(CUSTODY_WALLET)).toEqual(["xfr_observed_internal", "xfr_sdp_into"]);
    });
  });

  it("filters by module, kind, and status class", async () => {
    await seedTransfer({
      id: "xfr_unified_match",
      type: "transfer_batch",
      status: "confirmed",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: null,
    });
    await seedTransfer({
      id: "xfr_unified_other",
      type: "transfer",
      status: "processing",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: null,
    });
    const result = await createPostgresUnifiedTransactionsRepository(getDb(env)).list({
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      module: "payments",
      kind: "batch_pay",
      status: "succeeded",
      limit: 25,
    });
    expect(result.rows.map((row) => row.id)).toEqual(["xfr_unified_match"]);
  });

  it("includes the same instant at both bounds regardless of fractional precision and offset", async () => {
    for (const [id, createdAt] of [
      ["xfr_canonical", CREATED_AT],
      ["xfr_older", "2026-09-15 09:59:59"],
      ["xfr_legacy", "2026-09-15 10:00:00"],
      ["xfr_newer", "2026-09-15 10:00:01"],
      ["xfr_invalid", "2026-09-15 25:00:00"],
      ["xfr_prior_date", "2026-09-14T22:00:00-12:00"],
      ["xfr_later_date", "2026-09-16T00:00:00+14:00"],
    ] as const) {
      await seedTransfer({
        id,
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        createdAt,
      });
    }
    const query = unifiedTransactionsQuerySchema.parse({
      createdAtFrom: "2026-09-15T10:00:00Z",
      createdAtTo: "2026-09-15T05:00:00.0-05:00",
      limit: 2,
    });
    const repository = createPostgresUnifiedTransactionsRepository(getDb(env));
    const scope = {
      ...query,
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"] as const,
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
    };
    const first = await repository.list(scope);
    expect(first.rows.map((row) => row.id)).toEqual(["xfr_prior_date", "xfr_legacy"]);
    if (first.nextCursor === null) throw new Error("first page did not produce a cursor");
    const second = await repository.list({ ...scope, cursor: first.nextCursor });
    expect(second.rows.map((row) => row.id)).toEqual(["xfr_later_date", "xfr_canonical"]);
    expect(second.nextCursor).toBeNull();
    expect([...first.rows, ...second.rows].every((row) => row.createdAt === CREATED_AT)).toBe(true);
  });

  it("paginates by UTC instant while retaining the original order of legacy walks", async () => {
    const farAhead = "2026-09-16T00:00:00+23:59";
    for (const [id, createdAt] of [
      ["xfr_far_behind", "2026-09-14T23:59:55-23:59"],
      ["xfr_far_ahead", farAhead],
      ["xfr_legacy", "2026-09-15 12:00:00+00:00"],
      ["xfr_canonical", CREATED_AT],
      ["xfr_unreadable", "2026-09-10 25:00:00"],
      ["xfr_unrepresentable", "0000-01-01T00:00:00+01:00"],
    ] as const) {
      await seedTransfer({
        id,
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        createdAt,
      });
    }
    const repository = createPostgresUnifiedTransactionsRepository(getDb(env));
    const scope = {
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"] as const,
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      limit: 1,
    };
    const list = (cursor?: string) =>
      runWithTenantDatabaseIdentity(scope, () => repository.list({ ...scope, cursor }));

    const first = await list();
    expect(first.rows.map(({ id, createdAt }) => [id, createdAt])).toEqual([
      ["xfr_far_behind", "2026-09-15T23:58:55.000Z"],
    ]);
    if (first.nextCursor === null) throw new Error("first page did not produce a cursor");
    expect(decodeTimestampKeysetCursor(first.nextCursor)?.order).toBe("instant");
    const second = await list(first.nextCursor);
    expect(second.rows.map(({ id, createdAt }) => [id, createdAt])).toEqual([
      ["xfr_legacy", "2026-09-15T12:00:00.000Z"],
    ]);
    if (second.nextCursor === null) throw new Error("second page did not produce a cursor");
    const third = await list(second.nextCursor);
    expect(third.rows.map((row) => row.id)).toEqual(["xfr_canonical"]);
    if (third.nextCursor === null) throw new Error("third page did not produce a cursor");
    const fourth = await list(third.nextCursor);
    expect(fourth.rows.map((row) => row.id)).toEqual(["xfr_far_ahead"]);
    expect(fourth.nextCursor).toBeNull();

    const legacy = await list(
      encodeKeysetCursor(
        JSON.stringify({ createdAt: farAhead, module: "payments" }),
        "xfr_far_ahead"
      )
    );
    expect(legacy.rows.map((row) => row.id)).toEqual(["xfr_canonical"]);
    if (legacy.nextCursor === null) throw new Error("legacy page did not produce a cursor");
    expect(decodeTimestampKeysetCursor(legacy.nextCursor)?.order).toBe("legacy");
    expect((await list(legacy.nextCursor)).rows.map((row) => row.id)).toEqual(["xfr_legacy"]);
  });

  it("matches search as a prefix of the identifier, never a substring", async () => {
    await seedTransfer({
      id: "xfr_unified_searchable",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: null,
    });
    const repository = createPostgresUnifiedTransactionsRepository(getDb(env));
    const base = {
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"] as UnifiedTransactionModule[],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      limit: 25,
    };

    const byPrefix = await repository.list({ ...base, search: "xfr_unified_sea" });
    expect(byPrefix.rows.map((row) => row.id)).toEqual(["xfr_unified_searchable"]);

    // A leading wildcard would force a sequential scan of every module's
    // money table behind the view, so substring search is deliberately not
    // offered.
    const bySubstring = await repository.list({ ...base, search: "unified_searchable" });
    expect(bySubstring.rows).toEqual([]);
  });

  it("filters by counterparty ID", async () => {
    await seedTransfer({
      id: "xfr_unified_counterparty_match",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: "cpty_match",
    });
    await seedTransfer({
      id: "xfr_unified_counterparty_other",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: "cpty_other",
    });

    const result = await createPostgresUnifiedTransactionsRepository(getDb(env)).list({
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      counterpartyId: "cpty_match",
      limit: 25,
    });

    expect(result.rows.map((row) => row.id)).toEqual(["xfr_unified_counterparty_match"]);
  });

  it("restricts rows to the permitted module allowlist", async () => {
    await seedTransfer({
      id: "xfr_unified_permitted",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: null,
    });
    await getDb(env)
      .prepare(
        `INSERT INTO issued_tokens
           (id, project_id, organization_id, mint_address, name, symbol, decimals, created_by)
         VALUES ('tok_unified_permissions', ?, ?, 'UnifiedPermissionsMint', 'Unified', 'UNI', 6, ?)`
      )
      .bind(PROJECT, TEST_ORG.id, TEST_USER.id)
      .run();
    await getDb(env)
      .prepare(
        `INSERT INTO issuance_transactions
           (id, token_id, organization_id, type, status, operation_params)
         VALUES ('itx_unified_denied', 'tok_unified_permissions', ?, 'mint', 'confirmed', '{}')`
      )
      .bind(TEST_ORG.id)
      .run();

    const result = await createPostgresUnifiedTransactionsRepository(getDb(env)).list({
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      limit: 25,
    });

    expect(result.rows.map((row) => row.id)).toEqual(["xfr_unified_permitted"]);
  });

  it("round-trips a keyset cursor across equal timestamps", async () => {
    await seedTransfer({
      id: "xfr_unified_a",
      type: "transfer",
      status: "processing",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: null,
    });
    await getDb(env)
      .prepare(
        `INSERT INTO issued_tokens
           (id, project_id, organization_id, mint_address, name, symbol, decimals, created_by,
            created_at, updated_at)
         VALUES ('tok_unified', ?, ?, 'UnifiedMint111', 'Unified', 'UNI', 6, ?, ?, ?)`
      )
      .bind(PROJECT, TEST_ORG.id, TEST_USER.id, CREATED_AT, CREATED_AT)
      .run();
    await getDb(env)
      .prepare(
        `INSERT INTO issuance_transactions
           (id, token_id, organization_id, type, status, operation_params, created_at, updated_at)
         VALUES ('itx_unified_b', 'tok_unified', ?, 'mint', 'processing', '{}', ?, ?)`
      )
      .bind(TEST_ORG.id, CREATED_AT, CREATED_AT)
      .run();
    const repository = createPostgresUnifiedTransactionsRepository(getDb(env));
    const first = await repository.list({
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments", "issuance"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      limit: 1,
    });
    if (first.nextCursor === null) throw new Error("first page did not produce a cursor");
    const second = await repository.list({
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments", "issuance"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      cursor: first.nextCursor,
      limit: 1,
    });
    expect([...first.rows, ...second.rows].map((row) => row.id)).toEqual([
      "xfr_unified_a",
      "itx_unified_b",
    ]);
  });

  it("projects the custody wallet label for labeled, unlabeled, and walletless rows", async () => {
    await getDb(env)
      .prepare("UPDATE custody_wallets SET label = ? WHERE id = ?")
      .bind("Treasury", CUSTODY_WALLET)
      .run();
    await seedTransfer({
      id: "xfr_unified_lbl_labeled",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: CUSTODY_WALLET,
      counterpartyId: null,
    });
    await seedTransfer({
      id: "xfr_unified_lbl_unlabeled",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: OTHER_CUSTODY_WALLET,
      counterpartyId: null,
    });
    await seedTransfer({
      id: "xfr_unified_lbl_walletless",
      type: "transfer",
      status: "confirmed",
      custodyWalletId: null,
      counterpartyId: null,
    });

    const result = await createPostgresUnifiedTransactionsRepository(getDb(env)).list({
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      limit: 25,
    });

    expect(
      result.rows.map((row) => ({ id: row.id, custodyWalletLabel: row.custodyWalletLabel }))
    ).toEqual([
      { id: "xfr_unified_lbl_walletless", custodyWalletLabel: null },
      { id: "xfr_unified_lbl_unlabeled", custodyWalletLabel: null },
      { id: "xfr_unified_lbl_labeled", custodyWalletLabel: "Treasury" },
    ]);
  });

  it.each([
    encodeKeysetCursor(JSON.stringify({ createdAt: CREATED_AT }), "missing-fields"),
    encodeTimestampKeysetCursor(
      JSON.stringify({ createdAt: "2026-09-15 10:00:00", module: "payments" }),
      "missing-offset",
      "instant"
    ),
  ])("rejects an invalid inner cursor as a bad request", async (cursor) => {
    const repository = createPostgresUnifiedTransactionsRepository(getDb(env));
    await expect(
      repository.list({
        organizationId: TEST_ORG.id,
        projectId: PROJECT,
        modules: ["payments"],
        excludedRampProviders: [],
        paymentKinds: PAYMENT_TRANSACTION_KINDS,
        cursor,
        limit: 25,
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  describe("summarize", () => {
    const USDC = wellKnownMint("USDC", "devnet");
    const SOL = SOL_MINT;
    const scope: SummarizeUnifiedTransactionsInput = {
      organizationId: TEST_ORG.id,
      projectId: PROJECT,
      modules: ["payments"],
      excludedRampProviders: [],
      paymentKinds: PAYMENT_TRANSACTION_KINDS,
      status: "succeeded",
      createdAtFrom: "2026-09-15T00:00:00.000Z",
    };

    /** The summary as a sandbox request reads it: on devnet, in the request's cluster scope. */
    function summarize(input: SummarizeUnifiedTransactionsInput) {
      return inSandboxScope(() =>
        createPostgresUnifiedTransactionsRepository(getDb(env)).summarize(input)
      );
    }

    it("sums each token exactly over the succeeded rows in range", async () => {
      const rows = [
        { id: "xfr_sum_a", amount: "10.1", token: USDC, status: "confirmed" },
        { id: "xfr_sum_b", amount: "0.2", token: USDC, status: "finalized" },
        { id: "xfr_sum_c", amount: "1.000000001", token: SOL, status: "completed" },
        { id: "xfr_sum_pending", amount: "99", token: USDC, status: "processing" },
        { id: "xfr_sum_failed", amount: "99", token: USDC, status: "failed" },
        {
          id: "xfr_sum_yesterday",
          amount: "99",
          token: USDC,
          status: "confirmed",
          createdAt: "2026-09-14T23:59:59.999Z",
        },
        // Stored with its offset: 23:30 the day before in UTC, so outside the range.
        {
          id: "xfr_sum_offset",
          amount: "99",
          token: USDC,
          status: "confirmed",
          createdAt: "2026-09-15T01:30:00.000+02:00",
        },
      ];
      for (const row of rows) {
        await seedTransfer({
          type: "transfer",
          custodyWalletId: CUSTODY_WALLET,
          counterpartyId: null,
          ...row,
        });
      }

      const summary = await summarize(scope);

      // 10.1 + 0.2 is exactly 10.3: the database adds decimals, not floats.
      expect(summary.totals).toHaveLength(2);
      expect(summary.totals).toEqual(
        expect.arrayContaining([
          { token: SOL, amount: "1.000000001", transactionCount: 1 },
          { token: USDC, amount: "10.3", transactionCount: 2 },
        ])
      );
      expect(summary).toMatchObject({ transactionCount: 3, withoutAmountCount: 0 });
    });

    // Older rows can store a well-known token by symbol: one asset is still one total.
    it("counts a token stored by its symbol under its mint", async () => {
      await seedTransfer({
        id: "xfr_sum_symbol",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        amount: "1.5",
        token: "SOL",
      });
      await seedTransfer({
        id: "xfr_sum_mint",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        amount: "2",
        token: SOL,
      });

      const summary = await summarize(scope);

      expect(summary.totals).toEqual([{ token: SOL, amount: "3.5", transactionCount: 2 }]);
    });

    it("counts a row it cannot add without adding it", async () => {
      await seedTransfer({
        id: "xfr_sum_amount",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        amount: "5",
      });
      await seedTransfer({
        id: "xfr_sum_unreadable",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        amount: "encrypted",
      });

      const summary = await summarize(scope);

      expect(summary).toEqual({
        totals: [{ token: USDC, amount: "5", transactionCount: 1 }],
        transactionCount: 2,
        withoutAmountCount: 1,
      });
    });

    it("covers the rows the list does for the same filters", async () => {
      await seedTransfer({
        id: "xfr_sum_wallet",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: CUSTODY_WALLET,
        counterpartyId: null,
        amount: "3",
      });
      await seedTransfer({
        id: "xfr_sum_other_wallet",
        type: "transfer",
        status: "confirmed",
        custodyWalletId: OTHER_CUSTODY_WALLET,
        counterpartyId: null,
        amount: "4",
      });
      const repository = createPostgresUnifiedTransactionsRepository(getDb(env));
      const filters = { ...scope, custodyWalletId: OTHER_CUSTODY_WALLET };

      const [summary, list] = await Promise.all([
        summarize(filters),
        repository.list({ ...filters, limit: 100 }),
      ]);

      expect(list.rows.map((row) => row.id)).toEqual(["xfr_sum_other_wallet"]);
      expect(summary.totals).toEqual([{ token: USDC, amount: "4", transactionCount: 1 }]);
      const none = await summarize({ ...scope, modules: ["earn"] });
      expect(none).toEqual({ totals: [], transactionCount: 0, withoutAmountCount: 0 });
    });
  });
});
