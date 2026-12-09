import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
} from "@/test/helpers/migration-db";

const migrationFile = "0264_fireblocks_csr_keys_check.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const KEY_CHECK = "fireblocks_csr_requests_key_check";
const NONE = { key: null, credential: null, version: null };
let client: Client;

function insertCsr(
  id: string,
  columns: { key: string | null; credential: string | null; version: string | null }
) {
  return client.query(
    `INSERT INTO fireblocks_csr_requests
       (id, organization_id, project_id, idempotency_key, csr_pem, encrypted_private_key,
        provider_credential_id, key_version_ref, created_by, expires_at)
     VALUES ($1, 'org_0264', 'proj_0264', $1, 'csr-pem', $2, $3, $4, 'user_0264',
             '2999-01-01T00:00:00.000Z')`,
    [id, columns.key, columns.credential, columns.version]
  );
}

async function archive(id: string) {
  await client.query("UPDATE fireblocks_csr_requests SET status = 'archived' WHERE id = $1", [id]);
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
  await seedOrgProject(client, "0264");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0264 Fireblocks CSR keys check", () => {
  it("archives every CSR still holding a key and erases the key, whatever its status", async () => {
    await insertCsr("fbcsr_active", { key: "v2.a", credential: "pcred_a", version: "ref_a" });
    await insertCsr("fbcsr_archived", { ...NONE, key: "v2.b" });
    await archive("fbcsr_archived");

    await client.query(migrationSql);

    expect(await readCsrs()).toEqual([
      ["fbcsr_active", "archived", null, "pcred_a", "ref_a"],
      ["fbcsr_archived", "archived", null, null, null],
    ]);
  });

  it.each([
    ["provider credential id", { ...NONE, version: "ref_x" }, [null, "ref_x"]],
    ["key version", { ...NONE, credential: "pcred_x" }, ["pcred_x", null]],
  ])("archives an active CSR missing its %s", async (_name, columns, names) => {
    await insertCsr("fbcsr_unnamed", columns);

    await client.query(migrationSql);

    expect(await readCsrs()).toEqual([["fbcsr_unnamed", "archived", null, ...names]]);
  });

  it("leaves a keyless active CSR naming both, and a keyless archived CSR, unchanged", async () => {
    await insertCsr("fbcsr_named", { ...NONE, credential: "pcred_n", version: "ref_n" });
    await insertCsr("fbcsr_archived", NONE);
    await archive("fbcsr_archived");
    const before = (await client.query("SELECT * FROM fireblocks_csr_requests ORDER BY id")).rows;

    await client.query(migrationSql);

    const after = (await client.query("SELECT * FROM fireblocks_csr_requests ORDER BY id")).rows;
    expect(after).toEqual(before);
    expect(await readCsrs()).toEqual([
      ["fbcsr_archived", "archived", null, null, null],
      ["fbcsr_named", "active", null, "pcred_n", "ref_n"],
    ]);
  });

  it("then refuses a CSR holding a key or an active one missing a name, and accepts one naming both", async () => {
    await client.query(migrationSql);
    await insertCsr("fbcsr_named", { ...NONE, credential: "pcred_n", version: "ref_n" });

    for (const refused of [
      () => insertCsr("fbcsr_keyed", { key: "v2.k", credential: "pcred_k", version: "ref_k" }),
      () => insertCsr("fbcsr_unnamed", { ...NONE, version: "ref_u" }),
      () =>
        client.query(
          "UPDATE fireblocks_csr_requests SET encrypted_private_key = 'v2.k' WHERE id = $1",
          ["fbcsr_named"]
        ),
      () =>
        client.query("UPDATE fireblocks_csr_requests SET key_version_ref = NULL WHERE id = $1", [
          "fbcsr_named",
        ]),
    ]) {
      await expectSqlstate(client, refused, CHECK_VIOLATION, KEY_CHECK);
    }
  });
});
