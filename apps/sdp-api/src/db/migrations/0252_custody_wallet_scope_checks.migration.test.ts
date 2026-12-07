import { readFileSync } from "node:fs";
import path from "node:path";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import {
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  RAISE_EXCEPTION,
  seedOrgProject,
} from "@/test/helpers/migration-db";

const migrationFile = "0252_custody_wallet_scope_checks.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const TOKEN_MINT = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const OWNER = TEST_SOLANA_ADDRESSES.wallet1;
let client: Client;
let scope: { organizationId: string; projectId: string };

// A Managed wallet as the running image writes it before this migration: under a config, with
// the scope columns 0251 added.
async function seedSandboxWallet(): Promise<void> {
  await client.query(
    `INSERT INTO custody_configs (id, organization_id, project_id, provider, config_encrypted, status)
     VALUES ('cfg_0252', $1, $2, 'privy', 'test-only', 'active')`,
    [scope.organizationId, scope.projectId]
  );
  await client.query(
    `INSERT INTO custody_wallets
       (id, custody_config_id, wallet_id, public_key, status,
        organization_id, project_id, provider, environment)
     VALUES ('cw_0252', 'cfg_0252', 'privy_0252', $1, 'active', $2, $3, 'privy', 'sandbox')`,
    [OWNER, scope.organizationId, scope.projectId]
  );
  await client.query(
    `INSERT INTO earn_strategies (id, provider, provider_reference, name, source_kind,
       deposit_mints, share_mint, apy_type, liquidity_term, environment, host_cluster)
     VALUES ('strategy_0252', 'veda', 'vault_0252', 'Veda', 'defi', $1::jsonb, $2,
       'variable', 'instant', 'sandbox', 'devnet')`,
    [JSON.stringify([TOKEN_MINT]), SOL_MINT]
  );
}

// A discovery build: it names a strategy, not a position.
async function insertDiscoveryBuild(id: string, environment: SdpEnvironment): Promise<void> {
  await client.query(
    `INSERT INTO earn_wallet_withdrawal_request_transactions (
       id, organization_id, project_id, environment, provider, strategy_id, custody_wallet_id,
       action, owner_address, vault_address, token_mint, share_mint, request_address,
       shares, quoted_assets, share_decimals, asset_decimals, discount_bps,
       maturity_timestamp, deadline_timestamp, unsigned_transaction, last_valid_block_height
     ) VALUES ($1, $2, $3, $4, 'veda', 'strategy_0252', 'cw_0252',
       'request', $5, 'vault_0252', $6, $7, $8,
       '1', '0.99', 6, 6, 25, 1700000060, 1700000120, 'AQ==', 20000)`,
    [
      id,
      scope.organizationId,
      scope.projectId,
      environment,
      OWNER,
      TOKEN_MINT,
      SOL_MINT,
      `request_${id}`,
    ]
  );
}

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
}, 60_000);

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  scope = await seedOrgProject(client, "0252");
  await seedSandboxWallet();
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0252 custody wallet scope checks", () => {
  it("migrates a custody build that matches its wallet's scope", async () => {
    await insertDiscoveryBuild("ewt_0252_matching", "sandbox");

    await client.query(migrationSql);

    const { rows } = await client.query(
      "SELECT id, custody_wallet_id FROM earn_wallet_withdrawal_request_transactions"
    );
    expect(rows).toEqual([{ id: "ewt_0252_matching", custody_wallet_id: "cw_0252" }]);
  });

  it("fails the migration on a custody build in another environment than its wallet", async () => {
    await insertDiscoveryBuild("ewt_0252_matching", "sandbox");
    await insertDiscoveryBuild("ewt_0252_mismatched", "production");

    await expectSqlstate(client, () => client.query(migrationSql), RAISE_EXCEPTION);
  });
});
