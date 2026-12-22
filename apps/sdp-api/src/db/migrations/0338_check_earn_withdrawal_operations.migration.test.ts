import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, it } from "vitest";
import {
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  RAISE_EXCEPTION,
  seedOrgProject,
} from "@/test/helpers/migration-db";

const migration = "0338_check_earn_withdrawal_operations.sql";
const check = readFileSync(path.join(MIGRATIONS_DIR, migration), "utf8");
let client: Client;

beforeAll(async () => {
  client = await openDatabaseBefore(migration);
}, 60_000);
afterAll(async () => {
  await client.end();
});
afterEach(async () => {
  await client.query("ROLLBACK");
});

beforeEach(async () => {
  await client.query("BEGIN");
  await seedOrgProject(client, "exits");
  await client.query(`
    INSERT INTO earn_positions
      (id, organization_id, project_id, environment, provider, kind, owner_address,
       vault_address, token_mint, share_mint, label, activated_at)
    VALUES ('holding', 'org_exits', 'proj_exits', 'sandbox', 'veda', 'vault_direct',
      repeat('1',32), repeat('2',32), repeat('3',32), repeat('4',32), 'Holding', sdp_iso_now());
    INSERT INTO earn_vault_withdrawal_requests
      (id, organization_id, project_id, environment, provider, position_id, owner_address,
       vault_address, token_mint, share_mint, request_address, status, shares, quoted_assets,
       share_decimals, asset_decimals, discount_bps, maturity_timestamp, deadline_timestamp,
       client_request_id, idempotency_fingerprint, creation_signature)
    VALUES ('exit', 'org_exits', 'proj_exits', 'sandbox', 'veda', 'holding', repeat('1',32),
      repeat('2',32), repeat('3',32), repeat('4',32), repeat('5',32), 'pending',
      '10', '9.8', 6, 6, 0, 10, 20, 'attempt', 'original', 'signature');
  `);
});

async function insertOperation(projectId = "proj_exits") {
  await client.query(
    `
    INSERT INTO operations
      (id, organization_id, project_id, environment, kind, status, intent, source, principal,
       action_principal, request_key, fingerprint, action_id, terms, resource_ref)
    VALUES ('op', 'org_exits', $1, 'sandbox', 'earn.withdraw', 'settling',
      '{"kind":"earn.withdraw","positionId":"holding","amount":{"kind":"all"}}',
      jsonb_build_object('ownerAddress', repeat('1',32)),
      '{"kind":"member","userId":"user_exits"}', '{"kind":"member","userId":"user_exits"}',
      'original', 'original', 'action', '{}', '{"kind":"earn.withdrawal_request","id":"exit"}')
  `,
    [projectId]
  );
}

it("stops rollout for an unlinked exit until it is resolved", async () => {
  await expectSqlstate(client, () => client.query(check), RAISE_EXCEPTION);
  await client.query(
    "UPDATE earn_vault_withdrawal_requests SET status = 'cancelled', cancelled_at = sdp_iso_now()"
  );
  await client.query(check);
});

it("requires the same project even when the request id matches", async () => {
  await insertOperation("other");
  await expectSqlstate(client, () => client.query(check), RAISE_EXCEPTION);
});

it("recognizes the exact request and the worker's signed attempt before it links the request", async () => {
  await insertOperation();
  await client.query(check);
  await client.query(`
    UPDATE operations SET resource_ref = NULL;
    INSERT INTO operation_attempts
      (id, operation_id, organization_id, project_id, environment, action_id, action_version,
       principal, signature, signed_transaction, last_valid_block_height, execution_requested_at)
    SELECT 'attempt', id, organization_id, project_id, environment, action_id, action_version,
      principal, 'other', 'AQ==', '200', sdp_iso_now() FROM operations;
  `);
  await expectSqlstate(client, () => client.query(check), RAISE_EXCEPTION);
  await client.query("UPDATE operation_attempts SET signature = 'signature'");
  await client.query(check);
});
