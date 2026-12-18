import type { Action } from "@sdp/types/actions";
import { DEPOSIT_SYNC_STATUSES } from "@sdp/types/unified-transactions";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { env } from "@/test/helpers/env";
import {
  installPaymentsRouteTestHooks,
  TEST_API_KEY,
  TEST_CUSTODY_WALLET_ID,
  TEST_PROJECT,
} from "@/test/helpers/payments-routes";

// Listing deposits asks for them to be fresh (ADR 0015): the read marks the project's wallets
// wanted, with no chain I/O, and says how fresh the recorded deposits are.

const bodySchema = z.object({
  data: z.object({
    depositSync: z
      .object({ status: z.enum(DEPOSIT_SYNC_STATUSES), syncedAt: z.string().nullable() })
      .optional(),
  }),
});

async function grantKey(grants: Action[]): Promise<void> {
  await getDb(env)
    .prepare("UPDATE api_keys SET grants = ? WHERE id = ?")
    .bind(grants, TEST_API_KEY.id)
    .run();
}

async function list(query = "") {
  const response = await app.request(
    `/v1/transactions${query}`,
    { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } },
    env
  );
  expect(response.status).toBe(200);
  return bodySchema.parse(await response.json()).data;
}

async function wantedWallets(): Promise<string[]> {
  const rows = await getDb(env).queryMany<{ custody_wallet_id: string }>(
    "SELECT (SELECT cw.id FROM custody_wallets cw WHERE cw.organization_id = s.organization_id AND cw.project_id = s.project_id AND cw.public_key = s.address ORDER BY cw.id LIMIT 1) AS custody_wallet_id FROM wallet_deposit_syncs s WHERE project_id = ? AND wanted_at IS NOT NULL",
    [TEST_PROJECT.id]
  );
  return rows.map((row) => row.custody_wallet_id);
}

describe("GET /v1/transactions: deposit freshness", () => {
  installPaymentsRouteTestHooks();
  beforeEach(async () => {
    await getDb(env).execute("DELETE FROM wallet_deposit_syncs WHERE project_id = ?", [
      TEST_PROJECT.id,
    ]);
  });

  it("marks the project's wallets wanted and says deposits are updating", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    const data = await list();

    expect(data.depositSync).toEqual({ status: "updating", syncedAt: null });
    expect(await wantedWallets()).toContain(TEST_CUSTODY_WALLET_ID);
  });

  it("says deposits are current once each wallet synced within the minute", async () => {
    await grantKey(["transactions.read", "transfers.read"]);
    await list();
    await getDb(env).execute(
      "UPDATE wallet_deposit_syncs SET status = 'read', synced_at = now() WHERE project_id = ?",
      [TEST_PROJECT.id]
    );

    const data = await list();

    expect(data.depositSync?.status).toBe("current");
    expect(data.depositSync?.syncedAt).toMatch(/Z$/);
  });

  it("asks for nothing when the caller cannot read deposits", async () => {
    await grantKey(["transactions.read", "transfer_batches.read"]);

    expect((await list()).depositSync).toBeUndefined();
    expect(await wantedWallets()).toEqual([]);
  });

  it("asks for nothing when the list cannot include deposits", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    expect((await list("?module=payments&kind=pay")).depositSync).toBeUndefined();
    expect(await wantedWallets()).toEqual([]);
  });

  it("marks nothing when the status filter can list no recorded deposit", async () => {
    // Every recorded deposit is succeeded, so a failed or pending filter used to mark wallets
    // for a sync whose rows it can never show.
    await grantKey(["transactions.read", "transfers.read"]);

    expect((await list("?status=failed")).depositSync).toBeUndefined();
    const summary = await app.request(
      `/v1/transactions/summary?status=pending&createdAtFrom=${encodeURIComponent(
        new Date(Date.now() - 60 * 60 * 1000).toISOString()
      )}`,
      { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } },
      env
    );
    expect(summary.status).toBe(200);
    expect(bodySchema.parse(await summary.json()).data.depositSync).toBeUndefined();
    expect(
      await getDb(env).queryMany("SELECT 1 FROM wallet_deposit_syncs WHERE project_id = ?", [
        TEST_PROJECT.id,
      ])
    ).toEqual([]);
  });

  it("marks nothing for a transfers list filtered to rows no recorded deposit can be", async () => {
    // A recorded deposit is `finalized` and has no provider.
    await grantKey(["transactions.read", "transfers.read"]);

    for (const query of ["?status=failed", "?status=pending,confirmed", "?provider=moonpay"]) {
      const response = await app.request(
        `/v1/payments/transfers${query}`,
        { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } },
        env
      );
      expect(response.status, query).toBe(200);
    }
    expect(await wantedWallets()).toEqual([]);

    const finalized = await app.request(
      "/v1/payments/transfers?status=finalized",
      { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } },
      env
    );
    expect(finalized.status).toBe(200);
    expect(await wantedWallets()).toContain(TEST_CUSTODY_WALLET_ID);
  });

  it("marks only the named wallet of the project, and none outside it", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    await list("?custodyWalletId=cwlt_not_in_this_project");

    expect(await wantedWallets()).toEqual([]);
  });
});
