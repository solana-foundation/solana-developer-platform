import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminDatabaseUrl } from "@/test/helpers/env";

const MINT = "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH";

/** A withdrawal names its payout swap's mint and input together, or neither. */
describe("0318 payout swap checks", () => {
  const client = new Client({ connectionString: adminDatabaseUrl });

  beforeAll(async () => {
    await client.connect();
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE operations (id TEXT PRIMARY KEY)");
    await client.query(
      "CREATE TEMP TABLE earn_wallet_transactions (id TEXT PRIMARY KEY, direction TEXT NOT NULL)"
    );
    await client.query(
      "CREATE TEMP TABLE earn_movements (id TEXT PRIMARY KEY, direction TEXT NOT NULL, status TEXT NOT NULL)"
    );
    const sql = readFileSync(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "postgres/0318_earn_withdrawal_payout_swap.sql"
      ),
      "utf8"
    );
    await client.query(sql);
  });

  afterAll(async () => {
    await client.query("ROLLBACK");
    await client.end();
  });

  /** Whether the row is accepted, inside a savepoint so a refusal doesn't end the test. */
  async function accepts(statement: string, values: unknown[]): Promise<boolean> {
    await client.query("SAVEPOINT row");
    try {
      await client.query(statement, values);
      await client.query("RELEASE SAVEPOINT row");
      return true;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT row");
      return false;
    }
  }

  const transaction = (id: string, mint: string | null, input: string | null) =>
    accepts(
      `INSERT INTO earn_wallet_transactions (id, direction, payout_swap_mint, payout_swap_input)
         VALUES ($1, 'withdrawal', $2, $3)`,
      [id, mint, input]
    );
  const movement = (id: string, mint: string | null, input: string | null) =>
    accepts(
      `INSERT INTO earn_movements (id, direction, status, payout_swap_mint, payout_swap_input)
         VALUES ($1, 'withdrawal', 'pending', $2, $3)`,
      [id, mint, input]
    );

  it.each([
    ["wallet transaction", transaction],
    ["movement", movement],
  ])("a %s takes both, neither, but never half of the pair", async (_, insert) => {
    expect(await insert("both", MINT, "9.99999")).toBe(true);
    expect(await insert("neither", null, null)).toBe(true);
    expect(await insert("mint-only", MINT, null)).toBe(false);
    expect(await insert("input-only", null, "9.99999")).toBe(false);
  });
});
