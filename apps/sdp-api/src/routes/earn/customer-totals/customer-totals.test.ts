import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { HUMAN_SESSION_REQUIRED_MESSAGE } from "@/middleware/human-session";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import {
  type EarnAuthzTenant,
  seedEarnApiKey,
  seedEarnAttempt,
  seedEarnAuthzTenant,
} from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const OWNER = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const FEE_PAYER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SETTLED = "2026-03-07T12:00:00.000Z";
const NO_FEES = { actual: "0", quoted: "0" };

const clusterRpc = installClusterRpcStub();
let tenant: EarnAuthzTenant;

beforeEach(async () => {
  await seedTestDatabase(env);
  await clearKVStores(env);
  tenant = await seedEarnAuthzTenant(env, "totals", { environment: "sandbox" });
});

const read = (query = "", token = tenant.token, projectId = tenant.project.id) =>
  app.request(
    `/v1/earn/customer-totals${query}`,
    { headers: { Authorization: `Bearer ${token}`, "x-project-id": projectId } },
    env
  );

/** One customer's deposits: a recorded fee, a quoted one, and an amount and fee nobody recorded. */
async function seedDeposits() {
  const db = getDb(env);
  const scope = {
    organizationId: tenant.org.id,
    projectId: tenant.project.id,
    environment: "sandbox",
  } as const;
  const tenantIds = [scope.organizationId, scope.projectId, scope.environment];
  await db.execute(
    `INSERT INTO earn_positions
       (id, organization_id, project_id, environment, provider, owner_address, vault_address, kind,
        share_mint, token_mint, label, activated_at)
     VALUES ('position', ?, ?, ?, 'veda', ?, 'vault', 'vault_direct', 'share', 'usdc', 'Vault', ?)`,
    [...tenantIds, OWNER, SETTLED]
  );
  for (const [id, amount] of [
    ["recorded", "10.5"],
    ["quoted", "4"],
    ["unknown", null],
  ])
    await db.execute(
      `INSERT INTO earn_movements
         (id, organization_id, project_id, environment, provider, owner_address, vault_address,
          position_id, execution_model, direction, status, denomination, amount_requested,
          amount_settled, confirmed_at, settled_at, signature, signed_transaction,
          last_valid_block_height, request_id, idempotency_fingerprint)
       VALUES (?, ?, ?, ?, 'veda', ?, 'vault', 'position', 'vault_direct', 'deposit', 'finalized',
         'usdc', '1', ?, ?, ?, ?, 'AQ==', '100', ?, 'fingerprint')`,
      [id, ...tenantIds, OWNER, amount, SETTLED, SETTLED, `signature-${id}`, id]
    );
  for (const id of ["recorded", "quoted", "undated"])
    await seedEarnAttempt(db, {
      ...scope,
      id,
      buildRef: { kind: "earn.strategy_transaction", id: "build" },
    });
  await db.execute("UPDATE operations SET terms = ?::jsonb WHERE id = 'op_quoted'", [
    JSON.stringify({ fees: [{ kind: "network_partner", mint: SOL_MINT, value: "0.000005" }] }),
  ]);
  for (const [id, mode, payer, landedAt] of [
    ["recorded", "wallet", OWNER, SETTLED],
    ["undated", "sponsored", FEE_PAYER, null],
  ])
    await db.execute(
      `INSERT INTO operation_attempt_network_fees
         (attempt_id, organization_id, project_id, environment, owner_address, fee_mode, fee_payer,
          lamports, landed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 5000, ?)`,
      [id, ...tenantIds, OWNER, mode, payer, landedAt]
    );
}

describe("GET /v1/earn/customer-totals", () => {
  it("totals one project's period from the database alone", async () => {
    await seedDeposits();
    const period = await read("?from=2026-03-07&to=2026-03-07");
    expect(period.status, await period.clone().text()).toBe(200);
    expect((await period.json()).data).toEqual({
      totalsByToken: [{ tokenMint: "usdc", deposits: "14.5", withdrawals: "0" }],
      networkFees: {
        wallet: { actual: "0.000005", quoted: "0" },
        partner: { actual: "0", quoted: "0.000005" },
        sponsored: NO_FEES,
      },
      coverage: {
        unknownAmountCount: 1,
        quotedFeeCount: 1,
        unknownFeeCount: 1,
        undatedFeeCount: 1,
      },
    });

    // With both sides open, a fee needs no date to count.
    expect((await (await read()).json()).data).toMatchObject({
      networkFees: { sponsored: { actual: "0.000005", quoted: "0" } },
      coverage: { undatedFeeCount: 0 },
    });

    const elsewhere = await read("", tenant.token, "prj_totals_production");
    expect((await elsewhere.json()).data).toEqual({
      totalsByToken: [],
      networkFees: { wallet: NO_FEES, partner: NO_FEES, sponsored: NO_FEES },
      coverage: {
        unknownAmountCount: 0,
        quotedFeeCount: 0,
        unknownFeeCount: 0,
        undatedFeeCount: 0,
      },
    });
    expect(clusterRpc.calls).toEqual([]);
  });

  it("refuses an API key with earn.read before validating the dates", async () => {
    const key = await seedEarnApiKey(env, tenant, {
      id: "key_totals",
      grants: ["earn.read"],
      environment: "sandbox",
    });
    const response = await read("?from=2026-02-30", key.raw);
    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatchObject({
      code: "FORBIDDEN",
      message: HUMAN_SESSION_REQUIRED_MESSAGE,
      details: { reason: "human_session_required" },
    });
  });

  it.each([
    "?from=2026-02-30",
    "?from=2026-03-07T00:00:00.000Z",
    "?to=0000-01-01",
    "?from=",
    "?from=2026-03-08&to=2026-03-07",
    "?days=30",
  ])("answers 400 for %s", async (query) => {
    expect((await read(query)).status).toBe(400);
  });
});
