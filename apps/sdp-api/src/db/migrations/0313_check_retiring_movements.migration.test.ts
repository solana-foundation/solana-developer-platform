import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { MIGRATIONS_DIR, openDatabaseBefore, seedOrgProject } from "@/test/helpers/migration-db";

it("protects unrelated payment stops and blocks a cutover with an unreleased withdrawal", async () => {
  const file = "0313_check_retiring_movements.sql";
  const client = await openDatabaseBefore(file);
  try {
    const { projectId } = await seedOrgProject(client, "0313");
    const check = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const setStops = (ids: string[]) =>
      client.query("UPDATE projects SET disabled_movements = $1 WHERE id = $2", [ids, projectId]);
    await setStops(["payments.transfer", "private_channels.transfer"]);
    await expect(client.query(check)).rejects.toThrow("Retired movement controls remain");
    await setStops(["payments.transfer"]);
    await client.query(check);

    await client.query(
      `INSERT INTO private_channel_withdrawals
         (id, organization_id, project_id, instance_id, wallet_id, owner, destination, mint, amount, status)
       VALUES ('withdrawal', 'org_0313', $1, 'instance', 'wallet', 'owner', 'recipient', 'mint', '1', 'confirmed')`,
      [projectId]
    );
    await expect(client.query(check)).rejects.toThrow("Reconcile outstanding");
    await client.query(
      "UPDATE private_channel_withdrawals SET status = 'settled', settlement_ref = 'release'"
    );
    await client.query(check);
  } finally {
    await client.end();
  }
});
