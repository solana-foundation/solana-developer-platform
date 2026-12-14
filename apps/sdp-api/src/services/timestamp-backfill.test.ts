import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { parseBackofficeCommand, runBackofficeCommand } from "@/services/backoffice-ops";
import { runTimestampMaintenance } from "@/services/timestamp-backfill";
import { adminDatabaseUrl, env } from "@/test/helpers/env";
import { TEST_RUNTIME_ROLE } from "@/test/runtime-role";

vi.mock("@/db/timestamp-mirrors", () => ({
  TIMESTAMP_MIRRORS: [
    { table: "clock_probe", columns: ["created_at", "expires_at"], primaryKey: ["org", "seq"] },
  ],
}));

const admin = new Client({ connectionString: adminDatabaseUrl });

beforeAll(async () => {
  await admin.connect();
  await admin.query(`
    CREATE TABLE clock_probe (
      org text, seq integer, created_at text, expires_at text,
      created_at_ts timestamptz, expires_at_ts timestamptz, untouched text,
      PRIMARY KEY (org, seq)
    );
    ALTER TABLE clock_probe ENABLE ROW LEVEL SECURITY;
    ALTER TABLE clock_probe FORCE ROW LEVEL SECURITY;
    CREATE POLICY system_only ON clock_probe USING (
      current_setting('app.tenant_isolation_identity', true) = 'system'
    );
    GRANT SELECT, UPDATE ON clock_probe TO ${TEST_RUNTIME_ROLE};

    CREATE FUNCTION clock_probe_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Immutable'; END IF;
      CASE OLD.untouched
        WHEN 'change field' THEN NEW.untouched := 'changed';
        WHEN 'change source' THEN NEW.created_at := sdp_iso_now();
        WHEN 'skip' THEN RETURN NULL;
        WHEN 'raise' THEN RAISE EXCEPTION 'Sensitive value %', OLD.org;
        ELSE NULL;
      END CASE;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER immutable BEFORE UPDATE ON clock_probe
    FOR EACH ROW EXECUTE FUNCTION clock_probe_guard();

    CREATE FUNCTION clock_probe_mirror() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.created_at_ts := sdp_parse_timestamp(NEW.created_at);
      NEW.expires_at_ts := sdp_parse_timestamp(NEW.expires_at);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER mirror BEFORE UPDATE OF created_at_ts ON clock_probe
    FOR EACH ROW EXECUTE FUNCTION clock_probe_mirror();
  `);
});

beforeEach(async () => {
  await admin.query("TRUNCATE clock_probe");
});

afterAll(async () => {
  await admin.query(`DROP TABLE clock_probe;
    DROP FUNCTION clock_probe_guard();
    DROP FUNCTION clock_probe_mirror();`);
  await admin.end();
});

function run(action: "check" | "backfill") {
  return runWithSystemDatabaseIdentity("test:timestamp-maintenance", () =>
    runBackofficeCommand(env, parseBackofficeCommand(["timestamp-mirrors", action, "clock_probe"]))
  );
}

it("resumes across composite keys, skips locked rows and preserves source bytes", async () => {
  await admin.query(`
    INSERT INTO clock_probe (org, seq, created_at, expires_at)
    SELECT org, seq, '2026-03-08 10:30:00', '2026-03-08T03:30:00.001987-07:00'
    FROM unnest(ARRAY['a', 'b']) AS org CROSS JOIN generate_series(1, 255) AS seq;
    INSERT INTO clock_probe VALUES
      ('a', 256, NULL, NULL, NULL),
      ('a', 257, '2026-01-02T00:00:00Z', NULL, '2026-01-02T00:00:00Z'),
      ('a', 258, NULL, '2026-01-02T00:00:00Z', NULL),
      ('a', 259, '0000-01-01T00:00:00Z', NULL, '0001-01-01 00:00:00+00 BC');
  `);
  await expect(run("check")).resolves.toEqual({
    table: "clock_probe",
    operation: "timestamp-check",
    updated: 0,
    pending: 511,
    mismatched: 0,
  });

  await admin.query("BEGIN");
  try {
    await admin.query("SELECT seq FROM clock_probe WHERE org = 'a' AND seq = 1 FOR UPDATE");
    await expect(run("backfill")).resolves.toEqual({
      table: "clock_probe",
      operation: "timestamp-backfill",
      updated: 510,
      pending: 1,
      mismatched: 0,
    });
  } finally {
    await admin.query("ROLLBACK");
  }
  await expect(run("backfill")).resolves.toMatchObject({ updated: 1, pending: 0, mismatched: 0 });
  await expect(run("backfill")).resolves.toMatchObject({ updated: 0, pending: 0, mismatched: 0 });
  const result = await admin.query(`
    SELECT created_at, expires_at, sdp_format_timestamp(created_at_ts) AS created,
      sdp_format_timestamp(expires_at_ts) AS expiry
    FROM clock_probe WHERE org = 'a' AND seq = 1`);
  expect(result.rows).toEqual([
    {
      created_at: "2026-03-08 10:30:00",
      expires_at: "2026-03-08T03:30:00.001987-07:00",
      created: "2026-03-08T10:30:00.000Z",
      expiry: "2026-03-08T10:30:00.001Z",
    },
  ]);
});

it("refuses all writes on malformed, out-of-range or conflicting clocks", async () => {
  await admin.query(`
    INSERT INTO clock_probe VALUES
      ('a', 1, '2026-01-02 00:00:00', NULL, NULL),
      ('a', 2, '2026-01-02 00:00:00', '2026-02-31T10:30:00Z', NULL),
      ('a', 3, '9999-12-31T23:00:00-01:00', NULL, NULL),
      ('a', 4, '0000-01-01T00:00:00+01:00', NULL, NULL),
      ('a', 5, '2026-01-02T00:00:00Z', NULL, '2026-01-02T00:01:00Z'),
      ('a', 6, NULL, NULL, '2026-01-02T00:01:00Z');
  `);
  await expect(run("backfill")).resolves.toEqual({
    operation: "timestamp-backfill",
    table: "clock_probe",
    updated: 0,
    pending: 1,
    mismatched: 5,
  });
  await expect(run("check")).resolves.toMatchObject({ updated: 0, pending: 1, mismatched: 5 });
});

it.each(["change field", "change source", "skip", "raise", "missing mirror", "after trigger"])(
  "rolls back the entire batch and hides row data when triggers misbehave (%s)",
  async (behavior) => {
    await admin.query(
      `
      INSERT INTO clock_probe (org, seq, created_at, untouched) VALUES
        ('sensitive', 1, '2026-01-02 00:00:00', NULL),
        ('sensitive', 2, '2026-01-02 00:00:00', $1)`,
      [behavior]
    );
    if (behavior === "missing mirror") {
      await admin.query("ALTER TABLE clock_probe DISABLE TRIGGER mirror");
    } else if (behavior === "after trigger") {
      await admin.query(`CREATE TRIGGER unexpected AFTER UPDATE ON clock_probe
        FOR EACH ROW EXECUTE FUNCTION clock_probe_mirror()`);
    }
    try {
      await expect(run("backfill")).rejects.toThrow(
        /^Timestamp maintenance failed\. Committed batches can be retried\.$/
      );
    } finally {
      await admin.query("ALTER TABLE clock_probe ENABLE TRIGGER mirror");
      await admin.query("DROP TRIGGER IF EXISTS unexpected ON clock_probe");
    }
    await expect(run("check")).resolves.toMatchObject({ updated: 0, pending: 2, mismatched: 0 });
  }
);

it("enforces the allowlist and system identity even when called directly", async () => {
  await expect(
    runWithTenantDatabaseIdentity({ organizationId: "tenant" }, () =>
      runTimestampMaintenance(env.db, { table: "clock_probe", operation: "timestamp-backfill" })
    )
  ).rejects.toThrow("requires a system database identity");
  await expect(
    runWithSystemDatabaseIdentity("test:timestamp-maintenance", () =>
      runTimestampMaintenance(env.db, {
        table: "public.clock_probe",
        operation: "timestamp-backfill",
      })
    )
  ).rejects.toThrow("Unsupported timestamp maintenance table");
});
