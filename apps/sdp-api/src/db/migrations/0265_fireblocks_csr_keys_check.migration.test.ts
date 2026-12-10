import { readFileSync } from "node:fs";
import path from "node:path";
import { FIREBLOCKS_CSR_STATUSES, type FireblocksCsrStatus } from "@sdp/types/custody";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
} from "@/test/helpers/migration-db";

const migrationFile = "0265_fireblocks_csr_keys_check.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const KEY_CHECK = "fireblocks_csr_requests_key_check";
const [GENERATING, ACTIVE, ARCHIVED] = FIREBLOCKS_CSR_STATUSES;
const ACTIVE_ROW = {
  status: ACTIVE,
  key: null,
  credential: "pcred_a",
  version: "ref_a",
  pem: "pem",
};
const GENERATING_ROW = {
  ...ACTIVE_ROW,
  status: GENERATING,
  credential: "pcred_g",
  version: null,
  pem: null,
};
let client: Client;

function insertCsr(
  id: string,
  row: {
    status: FireblocksCsrStatus;
    key: string | null;
    credential: string | null;
    version: string | null;
    pem: string | null;
  }
) {
  return client.query(
    `INSERT INTO fireblocks_csr_requests
       (id, status, organization_id, project_id, idempotency_key, csr_pem, encrypted_private_key,
        provider_credential_id, key_version_ref, created_by, expires_at)
     VALUES ($1, $2, 'org_0265', 'proj_0265', $1, $3, $4, $5, $6, 'user_0265',
             '2999-01-01T00:00:00.000Z')`,
    [id, row.status, row.pem, row.key, row.credential, row.version]
  );
}

async function readCsrs() {
  const { rows } = await client.query({
    text: `SELECT id, status, encrypted_private_key, provider_credential_id, key_version_ref
             FROM fireblocks_csr_requests ORDER BY id`,
    rowMode: "array",
  });
  return rows;
}

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
}, 60_000);

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  await seedOrgProject(client, "0265");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0265 Fireblocks CSR keys check", () => {
  it("archives every CSR still holding a key and erases the key, whatever its status", async () => {
    await insertCsr("fbcsr_active", { ...ACTIVE_ROW, key: "v2.a" });
    await insertCsr("fbcsr_archived", {
      ...ACTIVE_ROW,
      status: ARCHIVED,
      credential: "pcred_b",
      key: "v2.b",
    });

    await client.query(migrationSql);

    expect(await readCsrs()).toEqual([
      ["fbcsr_active", "archived", null, "pcred_a", "ref_a"],
      ["fbcsr_archived", "archived", null, "pcred_b", "ref_a"],
    ]);
  });

  it.each([
    ["provider credential id", { ...ACTIVE_ROW, credential: null }, [null, "ref_a"]],
    ["key version", { ...ACTIVE_ROW, version: null }, ["pcred_a", null]],
  ])("archives an active CSR missing its %s", async (_name, row, names) => {
    await insertCsr("fbcsr_unnamed", row);

    await client.query(migrationSql);

    expect(await readCsrs()).toEqual([["fbcsr_unnamed", "archived", null, ...names]]);
  });

  it("leaves keyless active, generating and archived CSRs unchanged", async () => {
    await insertCsr("fbcsr_active", ACTIVE_ROW);
    await insertCsr("fbcsr_generating", GENERATING_ROW);
    await insertCsr("fbcsr_archived", {
      ...ACTIVE_ROW,
      status: ARCHIVED,
      credential: null,
      version: null,
    });
    const before = (await client.query("SELECT * FROM fireblocks_csr_requests ORDER BY id")).rows;

    await client.query(migrationSql);

    const after = (await client.query("SELECT * FROM fireblocks_csr_requests ORDER BY id")).rows;
    expect(after).toEqual(before);
    expect(await readCsrs()).toEqual([
      ["fbcsr_active", "active", null, "pcred_a", "ref_a"],
      ["fbcsr_archived", "archived", null, null, null],
      ["fbcsr_generating", "generating", null, "pcred_g", null],
    ]);
  });

  it.each([
    ["holding a key", { ...ACTIVE_ROW, key: "v2.k" }],
    ["active without a provider credential id", { ...ACTIVE_ROW, credential: null }],
    ["active without a CSR", { ...ACTIVE_ROW, pem: null }],
    ["generating with a key version", { ...GENERATING_ROW, version: "ref_g" }],
    ["generating with a CSR", { ...GENERATING_ROW, pem: "pem" }],
    ["generating without a provider credential id", { ...GENERATING_ROW, credential: null }],
  ])("then refuses inserting a CSR %s", async (_name, row) => {
    await client.query(migrationSql);

    await expectSqlstate(client, () => insertCsr("fbcsr_refused", row), CHECK_VIOLATION, KEY_CHECK);
  });

  it("then accepts generating and active CSRs naming what their status needs, and refuses an update adding a key or dropping a name", async () => {
    await client.query(migrationSql);
    await insertCsr("fbcsr_active", ACTIVE_ROW);
    await insertCsr("fbcsr_generating", GENERATING_ROW);

    for (const update of [
      "UPDATE fireblocks_csr_requests SET encrypted_private_key = 'v2.k' WHERE id = 'fbcsr_active'",
      "UPDATE fireblocks_csr_requests SET key_version_ref = NULL WHERE id = 'fbcsr_active'",
    ]) {
      await expectSqlstate(client, () => client.query(update), CHECK_VIOLATION, KEY_CHECK);
    }
  });
});
