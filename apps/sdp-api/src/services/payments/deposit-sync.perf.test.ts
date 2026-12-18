/**
 * Load simulation for the deposit sync's queries (ADR 0015). Off by default; run with
 * `SIM_PERF=1 npx vitest run deposit-sync.perf`. Seeds a busy project among many, then times
 * each new statement and prints its plan as the runtime role, under row-level security.
 */

import { describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresUnifiedTransactionsRepository } from "@/db/repositories/unified-transactions.repository.postgres";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { createDepositSyncsRepository, requestDepositSync } from "./deposit-sync";

const ORG = "org_perf";
const BUSY = "prj_perf_busy";
const USER = "usr_perf";
const OTHER_PROJECTS = 20;
const TRANSFERS_PER_PROJECT = 12_000;
const BUSY_WALLETS = 200;
const ENVIRONMENT_WALLETS = 2_000;
/** Test setup silences the console; the report goes straight to stderr. */
const report = (line: string) => process.stderr.write(`${line}\n`);
const system = <T>(work: () => Promise<T>) => runWithSystemDatabaseIdentity("test:perf", work);

async function time<T>(label: string, work: () => Promise<T>, runs = 20) {
  const samples: number[] = [];
  // Warms the plan cache; the timed runs follow.
  let result = await work();
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    result = await work();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  const p50 = required(samples[Math.floor(runs / 2)]);
  const p95 = required(samples[Math.floor(runs * 0.95)]);
  report(`PERF ${label}: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
  return { p50, p95, result };
}

async function plan(label: string, sql: string, params: unknown[]) {
  const rows = await getDb(env).queryMany<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`,
    params
  );
  report(`PLAN ${label}\n${rows.map((row) => row["QUERY PLAN"]).join("\n")}`);
}

async function seed(): Promise<{ busyWallet: string; signatures: string[] }> {
  const db = getDb(env);
  return system(async () => {
    await db.execute(
      `INSERT INTO users (id, email, email_verified, status)
       VALUES (?, 'perf@example.com', 1, 'active') ON CONFLICT (id) DO NOTHING`,
      [USER]
    );
    // The busy project and its neighbours each in an organization of their own.
    const tenants = [
      { org: ORG, project: BUSY },
      ...Array.from({ length: OTHER_PROJECTS }, (_, i) => ({
        org: `org_perf_${i}`,
        project: `prj_perf_${i}`,
      })),
    ];
    for (const { org, project } of tenants) {
      await db.execute(
        `INSERT INTO organizations (id, name, slug, tier, status)
         VALUES (?, ?, ?, 'individual', 'active') ON CONFLICT (id) DO NOTHING`,
        [org, org, org]
      );
      await seedDefaultProjects(db, {
        organizationId: org,
        createdBy: USER,
        members: [],
        ids: { sandbox: project, production: `${project}_production` },
      });
    }
    for (const table of ["payment_transfers", "wallet_deposit_syncs", "custody_wallets"]) {
      await db.execute(`DELETE FROM ${table} WHERE organization_id LIKE 'org_perf%'`, []);
    }
    // Wallets: BUSY_WALLETS in the busy project, the rest spread over the others.
    await db.execute(
      `INSERT INTO custody_wallets (id, wallet_id, public_key, status, created_at,
         organization_id, project_id, provider, environment)
       SELECT 'cwlt_perf_' || i, 'wal_perf_' || i, lpad(i::text, 44, '1'), 'active', sdp_iso_now(),
              CASE WHEN i < ? THEN ? ELSE 'org_perf_' || (i % ?) END,
              CASE WHEN i < ? THEN ? ELSE 'prj_perf_' || (i % ?) END, 'local', 'sandbox'
         FROM generate_series(0, ? - 1) AS i`,
      [BUSY_WALLETS, ORG, OTHER_PROJECTS, BUSY_WALLETS, BUSY, OTHER_PROJECTS, ENVIRONMENT_WALLETS]
    );
    // Transfers: SDP sends and recorded deposits in every project, a tenth of them deposits.
    // A bulk seed, so it lifts the test database's statement timeout for itself.
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL statement_timeout = 0");
      await tx.execute(
        `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id, wallet_id,
         source_address, destination_address, token, amount, type, direction, status, signature,
         observed_at, instruction_index, created_at, updated_at)
       SELECT 'xfr_perf_' || p || '_' || i,
              CASE WHEN p = 0 THEN ? ELSE 'org_perf_' || (p - 1) END,
              CASE WHEN p = 0 THEN ? ELSE 'prj_perf_' || (p - 1) END,
              'cwlt_perf_' || CASE WHEN p = 0 THEN i % ? ELSE ? + ((p - 1) + ? * (i % 50)) END,
              'wal_perf_' || CASE WHEN p = 0 THEN i % ? ELSE ? + ((p - 1) + ? * (i % 50)) END,
              'src', 'dst', 'mint', '1', 'transfer',
              CASE WHEN i % 10 = 0 THEN 'inbound' ELSE 'outbound' END, 'finalized',
              'sigperf' || p || '_' || i,
              CASE WHEN i % 10 = 0 THEN now() - (i || ' seconds')::interval END,
              CASE WHEN i % 10 = 0 THEN 0 END,
              sdp_format_timestamp(now() - (i || ' seconds')::interval),
              sdp_iso_now()
         FROM generate_series(0, ?) AS p, generate_series(0, ? - 1) AS i`,
        [
          ORG,
          BUSY,
          BUSY_WALLETS,
          BUSY_WALLETS,
          OTHER_PROJECTS,
          BUSY_WALLETS,
          BUSY_WALLETS,
          OTHER_PROJECTS,
          OTHER_PROJECTS,
          TRANSFERS_PER_PROJECT,
        ]
      );
    });
    // Every wallet in the environment is wanted and stale.
    await db.execute(
      `INSERT INTO wallet_deposit_syncs (organization_id, project_id, environment, address,
         wanted_at, synced_at)
       SELECT DISTINCT organization_id, project_id, 'sandbox', public_key, now(),
              now() - interval '5 minutes'
         FROM custody_wallets WHERE organization_id LIKE 'org_perf%'`,
      []
    );
    await db.execute("ANALYZE payment_transfers", []);
    await db.execute("ANALYZE wallet_deposit_syncs", []);
    await db.execute("ANALYZE custody_wallets", []);
    const signatures = Array.from({ length: 100 }, (_, i) => `sigperf0_${i * 7}`);
    return { busyWallet: "cwlt_perf_1", signatures };
  });
}

describe.skipIf(!process.env.SIM_PERF)("deposit sync load", () => {
  it("keeps every new statement fast on a busy, crowded database", async () => {
    const { busyWallet, signatures } = await seed();
    const repo = createDepositSyncsRepository(env);
    const tenant = <T>(work: () => Promise<T>) =>
      runWithTenantDatabaseIdentity({ organizationId: ORG }, work);

    // The read path: one statement a list request adds, for 200 wallets.
    const mark = await time("markWanted (200 wallets, tenant)", () =>
      tenant(() =>
        requestDepositSync(repo, {
          organizationId: ORG,
          projectId: BUSY,
          custodyWalletId: undefined,
        })
      )
    );
    const list = await time("GET /v1/transactions query (50 rows, tenant)", () =>
      tenant(() =>
        createPostgresUnifiedTransactionsRepository(getDb(env)).list({
          organizationId: ORG,
          projectId: BUSY,
          modules: ["payments", "earn", "dvp", "issuance"],
          paymentKinds: ["pay", "deposit", "request_deposit"],
          excludedRampProviders: [],
          limit: 50,
        })
      )
    );

    const withoutDeposits = await time("GET /v1/transactions query, no deposit kind (tenant)", () =>
      tenant(() =>
        createPostgresUnifiedTransactionsRepository(getDb(env)).list({
          organizationId: ORG,
          projectId: BUSY,
          modules: ["payments", "earn", "dvp", "issuance"],
          paymentKinds: ["pay", "request_deposit"],
          excludedRampProviders: [],
          limit: 50,
        })
      )
    );
    report(
      `PERF list cost of listing deposits: ${(list.p50 - withoutDeposits.p50).toFixed(1)} ms at p50`
    );
    // Home's volume: the summary over a day. Every busy-project row is from the last few hours,
    // so the day holds all of them, about 12k payments: a far busier day than Home sees.
    const summary = await time("GET /v1/transactions/summary query (a day, tenant)", () =>
      tenant(() =>
        inSandboxScope(() =>
          createPostgresUnifiedTransactionsRepository(getDb(env)).summarize({
            organizationId: ORG,
            projectId: BUSY,
            modules: ["payments"],
            paymentKinds: ["pay", "deposit", "request_deposit"],
            excludedRampProviders: [],
            module: "payments",
            status: "succeeded",
            createdAtFrom: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
          })
        )
      )
    );
    report(`PERF summary counted ${summary.result.transactionCount} transactions`);
    // Before this change the busy project held only SDP sends: drop its deposits and read again.
    const sends = await time(
      "GET /v1/transactions query, sends only in the table (tenant)",
      async () => {
        await system(() =>
          getDb(env).execute(
            "UPDATE payment_transfers SET direction = 'outbound', observed_at = NULL, instruction_index = NULL WHERE project_id = ? AND observed_at IS NOT NULL",
            [BUSY]
          )
        );
        return tenant(() =>
          createPostgresUnifiedTransactionsRepository(getDb(env)).list({
            organizationId: ORG,
            projectId: BUSY,
            modules: ["payments", "earn", "dvp", "issuance"],
            paymentKinds: ["pay", "deposit", "request_deposit"],
            excludedRampProviders: [],
            limit: 50,
          })
        );
      },
      5
    );
    report(`PERF baseline list with no deposits stored: p50 ${sends.p50.toFixed(1)} ms`);

    // The worker path.
    const claim = await time(
      "claimDue (12 of 2,000 wanted, system)",
      () =>
        system(async () => {
          const claims = await repo.claimDue({
            environment: "sandbox",
            wantedSinceMs: 600_000,
            staleBeforeMs: 60_000,
            leaseMs: 1,
            limit: 12,
          });
          return claims;
        }),
      10
    );
    const owned = await time("owned-signature probe (100 signatures, system)", () =>
      system(() =>
        getDb(env).queryMany(
          `SELECT DISTINCT u.signature FROM unified_transactions u
            WHERE u.organization_id = ? AND u.project_id = ?
              AND u.signature IN (${signatures.map(() => "?").join(", ")})
              AND NOT (u.module = 'payments' AND EXISTS (
                SELECT 1 FROM payment_transfers own
                 WHERE own.id = u.module_id AND own.observed_at IS NOT NULL))`,
          [ORG, BUSY, ...signatures]
        )
      )
    );
    const release = await time("deleteClaimedDeposits (one wallet, system)", () =>
      system(() =>
        repo.deleteClaimedDeposits({
          custodyWalletId: busyWallet,
          walletId: "wal_perf_1",
          organizationId: ORG,
          environment: "sandbox",
          projectId: BUSY,
          address: "",
          scan: {},
          status: "unread",
          leaseToken: "",
          failures: 0,
          syncedAt: null,
        })
      )
    );

    await system(() =>
      plan(
        "owned-signature probe",
        `SELECT DISTINCT u.signature FROM unified_transactions u
          WHERE u.organization_id = ? AND u.project_id = ? AND u.signature IN (?, ?, ?)
            AND NOT (u.module = 'payments' AND EXISTS (SELECT 1 FROM payment_transfers own
              WHERE own.id = u.module_id AND own.observed_at IS NOT NULL))`,
        [ORG, BUSY, ...signatures.slice(0, 3)]
      )
    );
    await system(() =>
      plan(
        "claimDue candidates",
        `SELECT s.address FROM wallet_deposit_syncs s
          WHERE s.environment = 'sandbox' AND s.wanted_at IS NOT NULL
            AND s.wanted_at > now() - interval '10 minutes'
            AND (s.synced_at IS NULL OR s.synced_at < now() - interval '1 minute'
                 OR EXISTS (SELECT 1 FROM jsonb_each(s.scan) e WHERE e.value->>'upper' IS NOT NULL))
            AND (s.retry_at IS NULL OR s.retry_at <= now())
            AND (s.lease_until IS NULL OR s.lease_until < now())
          ORDER BY s.synced_at NULLS FIRST, s.address LIMIT 12`,
        []
      )
    );

    // p50s: p95 over a few samples on a shared machine is one outlier.
    expect(mark.p50).toBeLessThan(25);
    // Listing deposits against the same list without them, on the same table: the cost this
    // change adds. The sends-only baseline is reported above but moves with the cache.
    expect(list.p50).toBeLessThan(withoutDeposits.p50 * 1.25);
    expect(claim.p50).toBeLessThan(25);
    expect(owned.p50).toBeLessThan(25);
    expect(release.p50).toBeLessThan(25);
    expect(summary.p50).toBeLessThan(500);
  }, 600_000);
});
