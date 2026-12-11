import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  checkMigrationChange,
  findBlockingStatements,
  findBreakingStatements,
  findRemovedViewColumns,
} from "./check-migration-compat.mjs";

const SQL = "apps/sdp-api/src/db/migrations/postgres/0102_example.sql";
const POSTGRES = new URL("../apps/sdp-api/src/db/migrations/postgres/", import.meta.url);
const check = (sql, changed = [SQL]) => checkMigrationChange(changed, () => sql);
const reasons = (sql) => findBreakingStatements(sql).map((finding) => finding.split(":")[0]);
const blockers = (sql, history) =>
  findBlockingStatements(sql, history).map((finding) => finding.split(",")[0]);
const readMigration = (name) => readFileSync(new URL(name, POSTGRES), "utf8");

test("additive migrations pass", () => {
  const sql =
    "ALTER TABLE a ADD COLUMN b TEXT;\n" +
    "CREATE INDEX IF NOT EXISTS a_b ON a (b);\n" +
    "ALTER TABLE a ADD COLUMN c TEXT NOT NULL DEFAULT '', ADD COLUMN d NUMERIC(10,2);\n" +
    "ALTER TABLE a ADD COLUMN e BIGINT GENERATED ALWAYS AS IDENTITY NOT NULL;\n" +
    "ALTER TABLE a ADD CONSTRAINT a_shape CHECK (b IS NULL OR c IS NOT NULL);\n" +
    "ALTER TABLE a ADD CONSTRAINT a_fk FOREIGN KEY (b) REFERENCES x (id);\n" +
    "INSERT INTO a (b) VALUES ('x') ON CONFLICT DO NOTHING;\n" +
    "CREATE POLICY p ON a FOR UPDATE USING (true);\n" +
    "CREATE TRIGGER t BEFORE UPDATE OR DELETE ON a FOR EACH STATEMENT EXECUTE FUNCTION f();\n" +
    "COMMENT ON COLUMN a.b IS 'has -- dashes; and a semicolon';\n" +
    "-- DROP TABLE a;";
  assert.deepEqual(findBreakingStatements(sql), []);
  const locksAccepted = `-- sdp:migration-locks: blocking\n${sql}`;
  assert.deepEqual(check(locksAccepted, [SQL, "apps/sdp-api/src/routes/a.ts"]), []);
});

test("backfills of columns and tables this file adds pass, rewrites of existing data do not", () => {
  const backfill =
    "ALTER TABLE a ADD COLUMN IF NOT EXISTS next_check_at TEXT;\n" +
    "UPDATE a SET next_check_at = COALESCE(last_checked_at, updated_at), updated_at = now() WHERE status IN ('x', 'y') AND next_check_at IS NULL;\n" +
    "CREATE TABLE b (id TEXT PRIMARY KEY, v TEXT NOT NULL);\n" +
    "INSERT INTO b (id, v) SELECT id, v FROM a ON CONFLICT (id) DO UPDATE SET v = EXCLUDED.v;\n" +
    "DELETE FROM b WHERE v = '';\n" +
    "ALTER TABLE b ADD COLUMN w TEXT NOT NULL;";
  assert.deepEqual(findBreakingStatements(backfill), []);

  assert.deepEqual(
    reasons(
      "UPDATE counterparties cpa SET provider_status = 'x', updated_at = now() FROM projects prj WHERE prj.id = cpa.project_id;\n" +
        "DELETE FROM a WHERE x = 1;\n" +
        "WITH ranked AS (SELECT id FROM a) UPDATE a SET x = 2 WHERE id IN (SELECT id FROM ranked);\n" +
        "WITH repaired AS (UPDATE a SET status = 'confirmed' WHERE status = 'finalized' RETURNING id) UPDATE p SET closed_at = NULL FROM repaired WHERE p.id = repaired.id;\n" +
        "INSERT INTO a (id, x) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET x = EXCLUDED.x;\n" +
        "TRUNCATE a;"
    ),
    [
      "rewrites rows",
      "rewrites rows",
      "rewrites rows",
      "rewrites rows",
      "rewrites rows",
      "rewrites rows",
      "rewrites rows",
    ]
  );
});

test("contractions are flagged per ALTER TABLE action and for every DROP", () => {
  assert.deepEqual(
    reasons(
      "ALTER TABLE a DROP COLUMN b;\n" +
        "ALTER TABLE a ADD COLUMN c TEXT NOT NULL, ADD COLUMN d TEXT NOT NULL DEFAULT 'x';\n" +
        "ALTER TABLE a ALTER COLUMN e TYPE BIGINT;\n" +
        "ALTER TABLE a ALTER f SET NOT NULL;\n" +
        "ALTER TABLE a RENAME COLUMN g TO h;\n" +
        'ALTER TABLE IF EXISTS "a" DROP i;\n' +
        'ALTER TABLE "public"."accounts" DROP COLUMN old;\n' +
        "ALTER TABLE ONLY public.accounts ADD COLUMN j TEXT NOT NULL;\n" +
        "ALTER TABLE a DROP CONSTRAINT a_unique;\n" +
        "DROP INDEX CONCURRENTLY IF EXISTS a_b_idx;\n" +
        "DROP FUNCTION f(text);\n" +
        "DROP TRIGGER t ON a;\n" +
        "DROP TABLE old_table;"
    ),
    [
      "drops a column",
      "adds a NOT NULL column without a DEFAULT",
      "changes a column type",
      "makes an existing column NOT NULL",
      "renames a table or column",
      "drops a column",
      "drops a column",
      "adds a NOT NULL column without a DEFAULT",
      "drops a constraint",
      "drops a index",
      "drops a function",
      "drops a trigger",
      "drops a table",
    ]
  );
});

test("dropping something this file recreates is a replace, not a contraction", () => {
  const sql =
    "ALTER TABLE a DROP CONSTRAINT IF EXISTS a_shape;\n" +
    "ALTER TABLE a ADD CONSTRAINT a_shape CHECK (x IS NOT NULL);\n" +
    "ALTER TABLE b DROP CONSTRAINT b_kind_check, ADD CONSTRAINT b_kind_check_v2 CHECK (kind IN ('x', 'y'));\n" +
    "DROP INDEX IF EXISTS a_idx;\n" +
    "CREATE UNIQUE INDEX a_idx ON a (x, y);\n" +
    "DROP TRIGGER IF EXISTS t ON a;\n" +
    "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW EXECUTE FUNCTION f();\n" +
    "CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;\n" +
    "ALTER TABLE a ADD COLUMN tmp TEXT;\n" +
    "ALTER TABLE a DROP COLUMN tmp;\n" +
    "CREATE TABLE scratch (id TEXT);\n" +
    "DROP TABLE scratch;";
  assert.deepEqual(findBreakingStatements(sql), []);
});

test("recreating an existing object does not launder its removal", () => {
  assert.deepEqual(
    reasons(
      "DROP TABLE a;\n" +
        "CREATE TABLE a (id TEXT PRIMARY KEY);\n" +
        "CREATE TABLE IF NOT EXISTS b (id TEXT PRIMARY KEY);\n" +
        "DELETE FROM b WHERE id = 'x';\n" +
        "ALTER TABLE c DROP CONSTRAINT c_old_check;\n" +
        "ALTER TABLE c ADD CONSTRAINT c_new_check CHECK (x > 0);"
    ),
    ["drops a table", "rewrites rows", "drops a constraint"]
  );
});

test("statements inside DO blocks are checked", () => {
  const guarded =
    "DO $$\nBEGIN\n  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'a' AND column_name = 'b') THEN\n" +
    "    ALTER TABLE a DROP COLUMN b;\n  END IF;\nEND $$;";
  assert.deepEqual(reasons(guarded), ["drops a column"]);

  const readOnly =
    "DO $body$\nDECLARE\n  n INTEGER := 0;\nBEGIN\n  SELECT count(*) INTO n FROM a;\n" +
    "  IF n > 0 THEN\n    RAISE EXCEPTION 'unexpected rows: %; refusing', n;\n  END IF;\n" +
    "  ALTER TABLE a ADD COLUMN c TEXT;\nEND\n$body$;";
  assert.deepEqual(findBreakingStatements(readOnly), []);

  const scratch =
    "DO $$\nBEGIN\n  CREATE TABLE scratch (id TEXT);\n  INSERT INTO scratch SELECT id FROM a;\n" +
    "  DELETE FROM scratch WHERE id IS NULL;\n  DROP TABLE scratch;\nEND $$;";
  assert.deepEqual(findBreakingStatements(scratch), []);
  assert.deepEqual(reasons("DO $$\nBEGIN\n  DROP TABLE a;\n  CREATE TABLE a (id TEXT);\nEND $$;"), [
    "drops a table",
  ]);
  assert.deepEqual(
    reasons(
      "DO $$\nBEGIN\n  IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'accounts') THEN\n" +
        "    CREATE TABLE accounts (id TEXT);\n  ELSE\n    DROP TABLE accounts;\n  END IF;\nEND $$;"
    ),
    ["drops a table"]
  );
  assert.deepEqual(
    findBreakingStatements(
      "CREATE TABLE scratch (id TEXT);\n" +
        "DO $$\nBEGIN\n  IF EXISTS (SELECT 1 FROM scratch) THEN\n    DELETE FROM scratch;\n    DROP TABLE scratch;\n  END IF;\nEND $$;\n" +
        "DO $$\nBEGIN\n  CREATE TABLE t (id TEXT);\n  IF true THEN\n    DROP TABLE t;\n  END IF;\nEND $$;"
    ),
    []
  );
  assert.deepEqual(
    reasons(
      "DO $$\nBEGIN\n  IF true THEN\n    CREATE TABLE t (id TEXT);\n  END IF;\nEND $$;\nDELETE FROM t WHERE id IS NULL;"
    ),
    ["rewrites rows"]
  );
  assert.deepEqual(
    reasons(
      "DO $$\nBEGIN\n  CREATE TABLE accounts (id TEXT);\nEXCEPTION\n  WHEN duplicate_table THEN\n    DROP TABLE accounts;\nEND $$;\n" +
        "DELETE FROM accounts WHERE id IS NULL;"
    ),
    ["drops a table", "rewrites rows"]
  );
  assert.deepEqual(
    findBreakingStatements(
      "DO $$\nBEGIN\n  PERFORM 1;\nEXCEPTION\n  WHEN OTHERS THEN\n    CREATE TABLE scratch (id TEXT);\n" +
        "    INSERT INTO scratch SELECT 1;\n    DROP TABLE scratch;\nEND $$;"
    ),
    []
  );
});

test("a flagged migration needs the breaking directive", () => {
  const violations = check("ALTER TABLE a DROP COLUMN b;");
  assert.equal(violations.length, 1);
  assert.match(violations[0], /sdp:migration-compat: breaking/);
});

test("the breaking directive allows a migrations-only PR", () => {
  const sql = "-- sdp:migration-compat: breaking\nALTER TABLE a DROP COLUMN b;";
  assert.deepEqual(
    check(sql, [SQL, "apps/sdp-api/src/db/migrations/drop-b.migration.test.ts"]),
    []
  );
  assert.equal(check(sql, [SQL, "apps/sdp-api/src/routes/a.ts"]).length, 1);
});

test("the breaking directive ignores changed test files and test helpers outside the migrations directory", () => {
  const sql = "-- sdp:migration-compat: breaking\nALTER TABLE a DROP COLUMN b;";
  assert.deepEqual(
    check(sql, [
      SQL,
      "apps/sdp-api/src/routes/foo.test.ts",
      "apps/sdp-web/playwright/tests/bar.e2e.spec.ts",
      "apps/sdp-api/src/test/helpers/custody.ts",
      "packages/sdp-api-integration/src/helpers/integration.ts",
    ]),
    []
  );
});

test("the breaking directive flags source files whose paths only resemble a test helper root", () => {
  const sql = "-- sdp:migration-compat: breaking\nALTER TABLE a DROP COLUMN b;";
  assert.deepEqual(
    check(sql, [SQL, "apps/sdp-api/src/testing-utils.ts", "packages/sdp-api-integration-x/foo.ts"]),
    [
      `${SQL} is marked breaking, so the PR must change nothing outside apps/sdp-api/src/db/migrations/ except test files and test helpers; found apps/sdp-api/src/testing-utils.ts, packages/sdp-api-integration-x/foo.ts.`,
    ]
  );
});

test("the breaking directive still flags a source file renamed to a test file", () => {
  const sql = "-- sdp:migration-compat: breaking\nALTER TABLE a DROP COLUMN b;";
  const renamedToTestFile = check(sql, [
    SQL,
    "apps/sdp-api/src/routes/foo.test.ts",
    "apps/sdp-api/src/routes/foo.ts",
  ]);
  assert.deepEqual(renamedToTestFile, [
    `${SQL} is marked breaking, so the PR must change nothing outside apps/sdp-api/src/db/migrations/ except test files and test helpers; found apps/sdp-api/src/routes/foo.ts.`,
  ]);
  assert.doesNotMatch(renamedToTestFile[0], /foo\.test\.ts/);
});

test("files outside the postgres directory and deleted files are ignored", () => {
  assert.deepEqual(
    checkMigrationChange([SQL, "apps/sdp-api/src/routes/a.ts"], () => null),
    []
  );
  assert.deepEqual(check("DROP TABLE a;", ["apps/sdp-api/src/db/migrations/notes.sql"]), []);
});

test("IF NOT EXISTS additions do not launder later removals", () => {
  assert.deepEqual(
    reasons(
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS email TEXT;\n" +
        "ALTER TABLE a DROP COLUMN email;\n" +
        "CREATE UNIQUE INDEX IF NOT EXISTS existing_uq ON a (x);\n" +
        "DROP INDEX existing_uq;\n" +
        "DROP TABLE scratch, users;\n" +
        "DROP INDEX IF EXISTS replaced_idx;\n" +
        "CREATE INDEX IF NOT EXISTS replaced_idx ON a (y);"
    ),
    ["drops a column", "drops a index", "drops a table", "drops a table"]
  );
  assert.deepEqual(
    findBreakingStatements(
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS next_check_at TEXT;\nUPDATE a SET next_check_at = updated_at;"
    ),
    []
  );
});

test("defaults, new constraints, and dynamic SQL", () => {
  assert.deepEqual(
    reasons(
      "ALTER TABLE a ADD COLUMN c TEXT NOT NULL DEFAULT 'x';\n" +
        "ALTER TABLE a ALTER COLUMN c DROP DEFAULT;\n" +
        "ALTER TABLE a ALTER COLUMN existing DROP DEFAULT;\n" +
        "ALTER TABLE a ADD CONSTRAINT a_uq UNIQUE (existing_col);\n" +
        "ALTER TABLE a ADD CONSTRAINT a_fk FOREIGN KEY (existing_col) REFERENCES b (id);\n" +
        "ALTER TABLE a ADD CONSTRAINT a_ex EXCLUDE USING gist (r WITH &&);\n" +
        "DO $$\nBEGIN\n  EXECUTE format('ALTER TABLE %I DROP COLUMN old', 'a');\nEND $$;"
    ),
    [
      "removes a default the previous image relies on",
      "removes a default the previous image relies on",
      "adds a unique constraint over existing columns",
      "adds a foreign key over existing columns",
      "adds an exclusion constraint on an existing table",
      "runs dynamic SQL that cannot be checked",
    ]
  );
  assert.deepEqual(
    findBreakingStatements(
      "ALTER TABLE a ADD COLUMN nullable TEXT DEFAULT 'x';\n" +
        "ALTER TABLE a ALTER COLUMN nullable DROP DEFAULT;\n" +
        "ALTER TABLE a ADD COLUMN ref_id TEXT;\n" +
        "ALTER TABLE a ADD CONSTRAINT a_ref_fk FOREIGN KEY (ref_id) REFERENCES b (id);\n" +
        "ALTER TABLE a ADD CONSTRAINT a_ref_uq UNIQUE (ref_id);\n" +
        "ALTER TABLE a ADD CONSTRAINT a_check CHECK (x > 0);\n" +
        "CREATE TABLE n (id TEXT PRIMARY KEY, v TEXT);\n" +
        "ALTER TABLE n ADD CONSTRAINT n_uq UNIQUE (v);\n" +
        "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW EXECUTE FUNCTION f();"
    ),
    []
  );
});

test("repeatable views: removed output columns are contractions", () => {
  const base =
    "DROP VIEW IF EXISTS unified_transactions;\n" +
    "CREATE VIEW unified_transactions WITH (security_invoker = true) AS\nSELECT\n  u.id,\n  u.kind,\n  cw.label AS custody_wallet_label,\n  COALESCE(u.status, 'x') AS status\nFROM unified u\nLEFT JOIN custody_wallets cw ON cw.id = u.custody_wallet_id;";
  const head = base.replace("  u.kind,\n", "").replace("custody_wallet_label", "wallet_label");
  assert.deepEqual(findRemovedViewColumns(base, head), [
    "removes column kind from view unified_transactions",
    "removes column custody_wallet_label from view unified_transactions",
  ]);
  assert.deepEqual(
    findRemovedViewColumns(base, `${base}\nCREATE VIEW other AS SELECT 1 AS one;`),
    []
  );
  assert.deepEqual(findRemovedViewColumns(base, ""), [
    "drops the repeatable view unified_transactions",
  ]);
  const wildcard = base.replace(/SELECT[\s\S]*?FROM unified u/, "SELECT u.* FROM unified u");
  const unverifiable = [
    "cannot verify the output columns of view unified_transactions through a wildcard projection",
  ];
  assert.deepEqual(findRemovedViewColumns(base, wildcard), unverifiable);
  assert.deepEqual(findRemovedViewColumns(wildcard, head), unverifiable);
  assert.deepEqual(findRemovedViewColumns(wildcard, `${wildcard}\n`), []);

  const file = "apps/sdp-api/src/db/migrations/postgres/repeatable/unified_transactions.sql";
  assert.equal(
    checkMigrationChange(
      [file],
      () => head,
      () => base
    ).length,
    1
  );
  assert.deepEqual(
    checkMigrationChange(
      [file],
      () => base,
      () => base
    ),
    []
  );
});

test("existing migrations: a same-file backfill passes and a data repair is flagged", () => {
  assert.deepEqual(
    findBreakingStatements(readMigration("0118_earn_queued_withdrawal_schedule.sql")),
    []
  );
  assert.deepEqual(reasons(readMigration("0116_bvnk_offramp_provider_data.sql")), [
    "rewrites rows",
    "rewrites rows",
  ]);
});

test("unnamed table constraints are constraints, not columns", () => {
  assert.deepEqual(
    reasons(
      "ALTER TABLE a ADD UNIQUE (existing_col);\n" +
        "ALTER TABLE a ADD FOREIGN KEY (existing_col) REFERENCES b (id);\n" +
        "ALTER TABLE a ADD CHECK (existing_col IS NOT NULL);"
    ),
    ["adds a unique constraint over existing columns", "adds a foreign key over existing columns"]
  );
});

test("index builds on existing tables need CONCURRENTLY", () => {
  assert.deepEqual(
    blockers(
      "CREATE INDEX idx_a ON a (x);\n" +
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_b ON ONLY public.b USING gin (x);\n" +
        'CREATE INDEX ON "c"(x);\n' +
        "CREATE TABLE IF NOT EXISTS d (id TEXT);\n" +
        "CREATE INDEX idx_d ON d (id);\n" +
        "DO $$\nBEGIN\n  CREATE INDEX idx_e ON e (x);\nEND $$;"
    ),
    Array(5).fill("builds an index without CONCURRENTLY")
  );
  assert.deepEqual(
    findBlockingStatements(
      "-- sdp:migration-mode: non-transactional\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_a ON a (x);"
    ),
    []
  );
  assert.deepEqual(
    findBlockingStatements(
      "CREATE TABLE n (id TEXT PRIMARY KEY, v TEXT);\n" +
        "CREATE UNIQUE INDEX idx_n ON n (v);\n" +
        "DO $$\nBEGIN\n  CREATE TABLE m (id TEXT);\n  CREATE INDEX idx_m ON m (id);\nEND $$;"
    ),
    []
  );
});

test("foreign keys on existing tables need NOT VALID", () => {
  assert.deepEqual(
    blockers(
      "ALTER TABLE a ADD CONSTRAINT a_b_fk FOREIGN KEY (b_id) REFERENCES b (id);\n" +
        "ALTER TABLE a ADD FOREIGN KEY (c_id) REFERENCES c (id) ON DELETE CASCADE;\n" +
        "ALTER TABLE a ADD COLUMN d_id TEXT REFERENCES d (id);\n" +
        "ALTER TABLE a ADD COLUMN e_id TEXT, ADD CONSTRAINT a_e_fk FOREIGN KEY (e_id) REFERENCES e (id);"
    ),
    [
      "adds a foreign key without NOT VALID",
      "adds a foreign key without NOT VALID",
      "adds a column with an inline REFERENCES",
      "adds a foreign key without NOT VALID",
    ]
  );
  assert.deepEqual(
    findBlockingStatements(
      "ALTER TABLE a ADD CONSTRAINT a_b_fk FOREIGN KEY (b_id) REFERENCES b (id) NOT VALID;\n" +
        "ALTER TABLE a ADD COLUMN note TEXT DEFAULT 'REFERENCES x';\n" +
        "CREATE TABLE n (id TEXT PRIMARY KEY, a_id TEXT REFERENCES a (id));\n" +
        "ALTER TABLE n ADD CONSTRAINT n_a_fk FOREIGN KEY (a_id) REFERENCES a (id);\n" +
        "ALTER TABLE n ADD COLUMN b_id TEXT REFERENCES b (id);"
    ),
    []
  );
});

test("a NOT VALID constraint is validated by a later migration, not the one that adds it", () => {
  assert.deepEqual(
    blockers(
      "ALTER TABLE a ADD CONSTRAINT a_b_fk FOREIGN KEY (b_id) REFERENCES b (id) NOT VALID;\n" +
        "ALTER TABLE a VALIDATE CONSTRAINT a_b_fk;"
    ),
    ["validates a constraint in the migration that adds it"]
  );
  assert.deepEqual(
    blockers(
      "ALTER TABLE a ADD CONSTRAINT a_b_fk FOREIGN KEY (b_id) REFERENCES b (id) NOT VALID, VALIDATE CONSTRAINT a_b_fk;"
    ),
    ["validates a constraint in the migration that adds it"]
  );
  assert.deepEqual(findBlockingStatements("ALTER TABLE a VALIDATE CONSTRAINT a_b_fk;"), []);
  assert.deepEqual(
    findBlockingStatements(
      "ALTER TABLE a ADD CONSTRAINT shared_fk FOREIGN KEY (b_id) REFERENCES b (id) NOT VALID;\n" +
        "ALTER TABLE c VALIDATE CONSTRAINT shared_fk;"
    ),
    []
  );
  assert.deepEqual(findBlockingStatements(readMigration("0100_transaction_status_checks.sql")), []);
  assert.deepEqual(
    findBlockingStatements(readMigration("0109_transaction_status_checks_validate.sql")),
    []
  );
});

test("SET NOT NULL needs a CHECK an earlier migration added and validated before it", () => {
  const added = ["ALTER TABLE a ADD CONSTRAINT a_x_not_null CHECK (x IS NOT NULL) NOT VALID;"];
  const validated = [...added, "ALTER TABLE a VALIDATE CONSTRAINT a_x_not_null;"];
  const setNotNull = "ALTER TABLE a ALTER COLUMN x SET NOT NULL;";
  const flagged = ["sets NOT NULL without a validated CHECK (column IS NOT NULL)"];

  assert.deepEqual(blockers(setNotNull), flagged);
  assert.deepEqual(blockers(setNotNull, added), flagged);
  assert.deepEqual(
    blockers(`ALTER TABLE a ADD CONSTRAINT a_x_not_null CHECK (x IS NOT NULL);\n${setNotNull}`),
    flagged
  );
  assert.deepEqual(
    blockers("ALTER TABLE a VALIDATE CONSTRAINT a_x_not_null, ALTER COLUMN x SET NOT NULL;", added),
    flagged
  );
  assert.deepEqual(
    blockers(`ALTER TABLE a DROP CONSTRAINT a_x_not_null;\n${setNotNull}`, validated),
    flagged
  );
  for (const sameStatement of [
    "ALTER TABLE a DROP CONSTRAINT a_x_not_null, ALTER COLUMN x SET NOT NULL;",
    "ALTER TABLE a ALTER COLUMN x SET NOT NULL, DROP CONSTRAINT a_x_not_null;",
  ]) {
    assert.deepEqual(blockers(sameStatement, validated), flagged);
  }
  assert.deepEqual(blockers(setNotNull, [...validated, "ALTER TABLE a DROP COLUMN x;"]), flagged);
  assert.deepEqual(blockers("ALTER TABLE a ALTER COLUMN y SET NOT NULL;", validated), flagged);

  assert.deepEqual(
    findBlockingStatements(
      `ALTER TABLE a VALIDATE CONSTRAINT a_x_not_null;\n${setNotNull}\nALTER TABLE a DROP CONSTRAINT a_x_not_null;`,
      added
    ),
    []
  );
  assert.deepEqual(findBlockingStatements(setNotNull, validated), []);
  assert.deepEqual(
    findBlockingStatements(setNotNull, [
      'ALTER TABLE a ADD CONSTRAINT a_x CHECK (("x" IS NOT NULL));',
    ]),
    []
  );
  assert.deepEqual(
    findBlockingStatements(
      "ALTER TABLE a ADD COLUMN z TEXT;\n" +
        "UPDATE a SET z = '';\n" +
        "ALTER TABLE a ALTER COLUMN z SET NOT NULL;\n" +
        "CREATE TABLE n (v TEXT);\n" +
        "ALTER TABLE n ALTER COLUMN v SET NOT NULL;"
    ),
    []
  );
});

test("a blocking migration needs the locks directive, which excuses nothing else", () => {
  const violations = check("CREATE INDEX idx_a ON a (x);");
  assert.equal(violations.length, 1);
  assert.match(violations[0], /CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
  assert.match(violations[0], /sdp:migration-locks: blocking/);

  const accepted = "-- sdp:migration-locks: blocking\nCREATE INDEX idx_a ON a (x);";
  assert.deepEqual(check(accepted, [SQL, "apps/sdp-api/src/routes/a.ts"]), []);
  assert.equal(check(`${accepted}\nALTER TABLE a DROP COLUMN b;`).length, 1);
});

test("the change check reads each changed file's migration history", () => {
  const sql =
    "-- sdp:migration-compat: breaking\n" +
    "ALTER TABLE a VALIDATE CONSTRAINT a_x_not_null;\n" +
    "ALTER TABLE a ALTER COLUMN x SET NOT NULL;";
  const history = ["ALTER TABLE a ADD CONSTRAINT a_x_not_null CHECK (x IS NOT NULL) NOT VALID;"];
  const requested = [];
  const readHistory = (file) => {
    requested.push(file);
    return history;
  };

  assert.deepEqual(
    checkMigrationChange(
      [SQL],
      () => sql,
      () => null,
      readHistory
    ),
    []
  );
  assert.deepEqual(requested, [SQL]);
  assert.equal(checkMigrationChange([SQL], () => sql).length, 1);
});

test("existing migrations: 0132's foreign key blocks, the concurrent build and the view do not", () => {
  assert.deepEqual(blockers(readMigration("0132_counterparty_provider_accounts_scope_fk.sql")), [
    "adds a foreign key without NOT VALID",
  ]);
  assert.deepEqual(
    findBlockingStatements(readMigration("0122_earn_kamino_receipt_repair_index.sql")),
    []
  );
  assert.deepEqual(
    findBlockingStatements(readMigration("repeatable/unified_transactions.sql")),
    []
  );
});

test("a separate backfill may update only columns added in an earlier new versioned migration", () => {
  const add = "apps/sdp-api/src/db/migrations/postgres/0101_add_lane.sql";
  const fill = "apps/sdp-api/src/db/migrations/postgres/0102_fill_lane.sql";
  const ddl = "ALTER TABLE a ADD COLUMN lane TEXT NOT NULL DEFAULT 'sync';";
  const run = (sql, base = () => null, addition = ddl) =>
    checkMigrationChange([fill, add], (file) => (file === add ? addition : sql), base);
  assert.deepEqual(run("UPDATE a SET lane = 'async' WHERE id = 'x';"), []);
  assert.equal(run("UPDATE a SET lane = 'async', status = 'done';").length, 1);
  assert.equal(run("DELETE FROM a WHERE lane = 'async';").length, 1);
  assert.equal(run("UPDATE b SET lane = 'async';").length, 1);
  assert.equal(
    run("UPDATE a SET lane = 'async';", (file) => (file === add ? ddl : null)).length,
    1
  );
  assert.equal(
    run(
      "UPDATE a SET lane = 'async';",
      () => null,
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS lane TEXT;"
    ).length,
    1
  );
  assert.equal(
    run(
      "UPDATE a SET lane = 'async';",
      () => null,
      "DO $$ BEGIN IF false THEN ALTER TABLE a ADD COLUMN lane TEXT; END IF; END $$;"
    ).length,
    1
  );
  // A later column addition cannot justify a backfill that would run first.
  assert.equal(
    checkMigrationChange([fill, add], (file) =>
      file === fill ? ddl : "UPDATE a SET lane = 'async';"
    ).length,
    1
  );
  // Earlier new columns do not weaken unrelated contraction or lock checks.
  assert.equal(run("ALTER TABLE a DROP COLUMN lane;").length, 1);
  assert.equal(run("CREATE INDEX a_lane ON a(lane);").length, 1);
});
