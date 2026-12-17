import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedHeliusRingsConnection,
  seedOrgProject,
} from "@/test/helpers/migration-db";

it("requires a clean drain and keeps old writers from restarting work after cutover", async () => {
  const file = "0313_check_retiring_movements.sql";
  const client = await openDatabaseBefore(file);
  try {
    const scope = await seedOrgProject(client, "0313");
    const { projectId } = scope;
    const check = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const setStops = (ids: string[]) =>
      client.query("UPDATE projects SET disabled_movements = $1 WHERE id = $2", [ids, projectId]);
    await setStops(["payments.transfer", "private_channels.transfer"]);
    await expect(client.query(check)).rejects.toThrow("Retired movement controls remain");
    await setStops(["payments.transfer"]);

    const withdraw = (id: string) =>
      client.query(
        `INSERT INTO private_channel_withdrawals
           (id, organization_id, project_id, instance_id, wallet_id, owner, destination, mint, amount, status)
         VALUES ($1, 'org_0313', $2, 'instance', 'wallet', 'owner', 'recipient', 'mint', '1', 'confirmed')`,
        [id, projectId]
      );
    await withdraw("withdrawal");
    await expect(client.query(check)).rejects.toThrow("Reconcile outstanding");
    await client.query(
      "UPDATE private_channel_withdrawals SET status = 'settled', settlement_ref = 'release'"
    );

    const connection = await seedHeliusRingsConnection(client, { ...scope, tag: "0313" });
    await client.query(
      `INSERT INTO helius_rings_wallets (id, organization_id, project_id, sdp_wallet_id, name)
       VALUES ('wallet', 'org_0313', $1, 'custody', 'Treasury')`,
      [projectId]
    );
    const prepare = () =>
      client.query(
        `INSERT INTO helius_rings_operations
           (id, organization_id, project_id, wallet_id, rings_connection_id, op_type, intent_key)
         VALUES ('op', 'org_0313', $1, 'wallet', $2, 'shield', 'intent')`,
        [projectId, connection]
      );
    await prepare();
    await expect(client.query(check)).rejects.toThrow("Reconcile outstanding");
    await client.query("DELETE FROM helius_rings_operations WHERE id = 'op'");

    await client.query(
      `INSERT INTO private_channel_users (id, organization_id, project_id, spc_credential_ciphertext)
       VALUES ('principal', 'org_0313', $1, 'ciphertext')`,
      [projectId]
    );
    await expect(client.query(check)).rejects.toThrow("Revoke and erase");
    await client.query("UPDATE private_channel_users SET spc_credential_ciphertext = NULL");

    await client.query(check);
    await expect(withdraw("late")).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "retired_channel_withdrawals",
    });
    await expect(prepare()).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "retired_rings_operations",
    });
    await expect(
      client.query("UPDATE private_channel_users SET spc_credential_ciphertext = 'late'")
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "retired_channel_credentials" });
    const project = await client.query("SELECT disabled_movements FROM projects WHERE id = $1", [
      projectId,
    ]);
    expect(project.rows[0].disabled_movements).toEqual(["payments.transfer"]);
  } finally {
    await client.end();
  }
});
