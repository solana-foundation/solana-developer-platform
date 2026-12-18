import type { Action } from "@sdp/types/actions";
import { DEPOSIT_SYNC_STATUSES } from "@sdp/types/unified-transactions";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { env } from "@/test/helpers/env";
import {
  installPaymentsRouteTestHooks,
  TEST_API_KEY,
  TEST_CUSTODY_WALLET_ID,
  TEST_ORG,
  TEST_PROJECT,
  TEST_WALLET_ID,
} from "@/test/helpers/payments-routes";

// The summary totals the rows the list returns (ADR 0015): Home's volume reads it, not chain.

const bodySchema = z.object({
  data: z.object({
    totals: z.array(
      z.object({ token: z.string(), amount: z.string(), transactionCount: z.number() })
    ),
    transactionCount: z.number(),
    withoutAmountCount: z.number(),
    depositSync: z
      .object({ status: z.enum(DEPOSIT_SYNC_STATUSES), syncedAt: z.string().nullable() })
      .optional(),
  }),
});

const errorSchema = z.object({ error: z.object({ code: z.string() }) });

async function grantKey(grants: Action[]): Promise<void> {
  await getDb(env)
    .prepare("UPDATE api_keys SET grants = ? WHERE id = ?")
    .bind(grants, TEST_API_KEY.id)
    .run();
}

function summary(query: string) {
  return app.request(
    `/v1/transactions/summary${query}`,
    { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } },
    env
  );
}

function hoursAgo(hours: number): string {
  return encodeURIComponent(new Date(Date.now() - hours * 60 * 60 * 1000).toISOString());
}

describe("GET /v1/transactions/summary", () => {
  installPaymentsRouteTestHooks();

  it("answers totals with the freshness of the deposits it counts", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    const response = await summary(`?createdAtFrom=${hoursAgo(24)}`);

    expect(response.status).toBe(200);
    const data = bodySchema.parse(await response.json()).data;
    expect(data.transactionCount).toBe(data.totals.reduce((n, t) => n + t.transactionCount, 0));
    expect(data.depositSync?.status).toBe("updating");
  });

  // ADR 0015: a send signed outside SDP is listed, not counted as volume, unless asked for.
  it("leaves external sends out of the totals unless the kind filter names them", async () => {
    await grantKey(["transactions.read", "transfers.read"]);
    await getDb(env).execute(
      `INSERT INTO payment_transfers
         (id, organization_id, project_id, wallet_id, custody_wallet_id, source_address,
          destination_address, token, amount, type, direction, status, signature, observed_at,
          instruction_index, created_at, updated_at)
       VALUES ('xfr_summary_external', ?, ?, ?, ?, 'SummaryWallet111', 'Elsewhere111', ?, '2',
         'transfer', 'outbound', 'finalized', 'sig_summary_external', now(), 0, sdp_iso_now(),
         sdp_iso_now())`,
      [TEST_ORG.id, TEST_PROJECT.id, TEST_WALLET_ID, TEST_CUSTODY_WALLET_ID, SOL_MINT]
    );
    const count = async (query: string) =>
      bodySchema.parse(await (await summary(`?createdAtFrom=${hoursAgo(1)}${query}`)).json()).data
        .transactionCount;

    expect(await count("")).toBe(0);
    expect(await count("&module=payments")).toBe(0);
    expect(await count("&module=payments&kind=external_send")).toBe(1);
  });

  it("requires a lower bound and refuses a range over 31 days", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    for (const query of [
      "",
      `?createdAtFrom=${hoursAgo(32 * 24)}`,
      `?createdAtFrom=${hoursAgo(1)}&createdAtTo=${hoursAgo(2)}`,
    ]) {
      const response = await summary(query);
      expect(response.status, query).toBe(400);
      expect(errorSchema.parse(await response.json()).error.code).toBe("BAD_REQUEST");
    }
  });

  it("blames the lower bound when it is in the future and no upper bound is given", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    const response = await summary(`?createdAtFrom=${hoursAgo(-1)}`);

    expect(response.status).toBe(400);
    const body = JSON.stringify(await response.json());
    expect(body).toContain("createdAtFrom is in the future");
    expect(body).not.toContain("createdAtTo");
  });

  it("refuses a blank token filter on the summary and the list", async () => {
    await grantKey(["transactions.read", "transfers.read"]);

    for (const path of [
      `/v1/transactions/summary?createdAtFrom=${hoursAgo(1)}&token=`,
      `/v1/transactions/summary?createdAtFrom=${hoursAgo(1)}&token=%20%20`,
      "/v1/transactions?token=",
    ]) {
      const response = await app.request(
        path,
        { headers: { Authorization: `Bearer ${TEST_API_KEY.raw}` } },
        env
      );
      expect(response.status, path).toBe(400);
      expect(errorSchema.parse(await response.json()).error.code).toBe("BAD_REQUEST");
    }
  });

  it("refuses a Payments kind the caller cannot read, as the list does", async () => {
    await grantKey(["transactions.read"]);

    const response = await summary(`?createdAtFrom=${hoursAgo(1)}&module=payments&kind=deposit`);

    expect(response.status).toBe(403);
    expect(errorSchema.parse(await response.json()).error.code).toBe("INSUFFICIENT_PERMISSIONS");
  });

  it("counts nothing for a caller with no module read", async () => {
    await grantKey(["transactions.read"]);

    const response = await summary(`?createdAtFrom=${hoursAgo(1)}`);

    expect(response.status).toBe(200);
    expect(bodySchema.parse(await response.json()).data).toEqual({
      totals: [],
      transactionCount: 0,
      withoutAmountCount: 0,
    });
  });
});
