import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLIC_SYSTEM_PATH_PREFIXES } from "@/middleware/database-identity";

const sourceRoot = join(process.cwd(), "src");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

describe("tenant data-access boundary", () => {
  it("scans the source tree it polices", () => {
    // An empty walk cannot tell "covered" from "scanned nothing": every
    // boundary below asserts its violations list is empty over this walk's
    // output, so pin it to the files those rules name.
    const scanned = sourceFiles(sourceRoot).map((file) => relative(sourceRoot, file));
    expect(scanned.length).toBeGreaterThan(400);
    expect(scanned).toEqual(
      expect.arrayContaining([
        "db/identity.ts",
        "db/operator-access.ts",
        "db/repositories/repository-factory.ts",
        join("routes", "issuance", "handlers", "metadata.ts"),
      ])
    );
  });
  it("limits public system database access to webhooks and payment pages", () => {
    expect(PUBLIC_SYSTEM_PATH_PREFIXES).toEqual([
      { prefix: "/webhooks", component: "http:webhooks" },
      { prefix: "/pay", component: "http:pay" },
    ]);
  });
  it("keeps raw TokenService construction out of authenticated issuance handlers", () => {
    const handlers = sourceFiles(join(sourceRoot, "routes", "issuance", "handlers"));
    const violations = handlers
      .filter((path) => !path.endsWith(join("handlers", "metadata.ts")))
      .filter((path) => readFileSync(path, "utf8").includes("new TokenService("))
      .map((path) => relative(sourceRoot, path));

    expect(violations).toEqual([]);
  });

  it("keeps system repository factories in explicit public, webhook, and job paths", () => {
    const allowedPrefixes = [
      "routes/pay/context.ts",
      "routes/issuance/handlers/metadata.ts",
      "routes/webhooks/",
      "services/jobs/",
      // Provider webhook adapters run only after signed public ingress or a
      // claimed inbox row; tenant resolution happens inside the adapter.
      "services/ramps/webhooks/",
      // The provider-settlement path shared by webhooks and the ramp
      // reconciliation job: transfers are looked up by provider reference,
      // so no tenant scope exists yet.
      "services/payments/ramp-settlements.ts",
      // NOTE: the public `/pay` sponsored-transaction path: the payment request
      // is found by its public token, so no tenant scope exists.
      "services/payments/payment-request-sponsorship.ts",
      "db/repositories/repository-factory.ts",
    ];
    const violations = sourceFiles(sourceRoot)
      .filter((path) => readFileSync(path, "utf8").match(/createSystem[A-Z]\w+Repository/))
      .map((path) => relative(sourceRoot, path))
      .filter((path) => !allowedPrefixes.some((prefix) => path.startsWith(prefix)));

    expect(violations).toEqual([]);
  });

  it("keeps the raw identity runner private to its approved entry points", () => {
    // runWithDatabaseIdentity accepts any identity kind, including operator —
    // which must only ever be reachable through the audited break-glass path.
    // The kind-specific wrappers and runWithOperatorDatabaseAccess are the
    // public surface; everything else imports those.
    const allowed = ["db/identity.ts", "db/operator-access.ts", "db/client.ts"];
    const violations = sourceFiles(sourceRoot)
      .filter((path) => readFileSync(path, "utf8").includes("runWithDatabaseIdentity"))
      .map((path) => relative(sourceRoot, path))
      .filter((path) => !allowed.includes(path));

    expect(violations).toEqual([]);
  });

  it("keeps system database-identity grants in registered entry points", () => {
    // Each of these files is an explicit cross-tenant surface: HTTP auth
    // resolution, public endpoints, webhook/cron/job entry points, and ops
    // scripts. Granting the system identity anywhere else would silently
    // widen the database tenant boundary — extend this registry deliberately.
    const allowedPrefixes = [
      "db/identity.ts",
      "db/operator-access.ts",
      "cron/runner.ts",
      // Notification and fallback wakes share the guarded operation executor.
      "services/jobs/operation-worker.ts",
      "services/jobs/earn-transaction-observer.ts",
      "middleware/auth.ts",
      "middleware/clerk-auth.ts",
      // Pre-link Clerk surface: resolves the Clerk-org mapping before any
      // tenant exists, then narrows the request to the mapped organization.
      "middleware/clerk-onboarding.ts",
      "middleware/database-identity.ts",
      // The audit ledger's hash chain spans every organization by design; its
      // head/anchor reads run privileged while rows keep tenant attribution.
      "services/audit.service.ts",
      "routes/issuance/index.ts",
      "routes/members/index.ts",
      // Rebuilds the network-wide sponsorship budget window: its `global`
      // counter must count every organization's spend.
      "db/repositories/sponsorship-budget.repository.ts",
      // Integration-test harness only: runs jobs under the system identity the
      // cron runner gives them in production.
      "test/integration-support.ts",
    ];
    const violations = sourceFiles(sourceRoot)
      .filter((path) => readFileSync(path, "utf8").includes("runWithSystemDatabaseIdentity"))
      .map((path) => relative(sourceRoot, path))
      .filter((path) => !allowedPrefixes.some((prefix) => path.startsWith(prefix)));

    expect(violations).toEqual([]);
  });

  it("keeps the audited operator bypass out of application code", () => {
    // runWithOperatorDatabaseAccess is break-glass tooling for operational
    // scripts; nothing in the request/worker paths may import it.
    const violations = sourceFiles(sourceRoot)
      .filter((path) => readFileSync(path, "utf8").includes("runWithOperatorDatabaseAccess"))
      .map((path) => relative(sourceRoot, path))
      .filter((path) => path !== join("db", "operator-access.ts"));

    expect(violations).toEqual([]);
  });

  it("keeps the test-only default database identity out of production code", () => {
    const violations = sourceFiles(sourceRoot)
      .filter((path) => readFileSync(path, "utf8").includes("setDefaultDatabaseIdentityForTesting"))
      .map((path) => relative(sourceRoot, path))
      .filter((path) => !path.startsWith("test/") && path !== join("db", "identity.ts"));

    expect(violations).toEqual([]);
  });

  it("requires transactional payment repositories to receive a tenant scope", () => {
    const allowedSystemFactory = join(sourceRoot, "db", "repositories", "repository-factory.ts");
    const violations = sourceFiles(sourceRoot)
      .filter((path) => path !== allowedSystemFactory)
      .flatMap((path) => {
        const source = readFileSync(path, "utf8");
        const calls = source.matchAll(/createPostgresPaymentsRepository\(([^)]*)\)/g);
        return Array.from(calls)
          .filter((match) => !match[1]?.includes(","))
          .map(() => relative(sourceRoot, path));
      });

    expect(violations).toEqual([]);
  });

  it("requires authenticated custody handlers to construct scoped signing services", () => {
    const violations = sourceFiles(join(sourceRoot, "routes", "custody", "handlers")).flatMap(
      (path) => {
        const source = readFileSync(path, "utf8");
        const calls = source.matchAll(/createSigningService\(([^)]*)\)/g);
        return Array.from(calls)
          .filter((match) => !match[1]?.includes(","))
          .map(() => relative(sourceRoot, path));
      }
    );

    expect(violations).toEqual([]);
  });
});
