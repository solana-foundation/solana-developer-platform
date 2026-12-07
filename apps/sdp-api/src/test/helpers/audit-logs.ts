import { onTestFinished } from "vitest";
import { z } from "zod";
import type { DatabaseClient } from "@/db/client";

/** The audit actions recorded against one resource, oldest first. */
export async function readAuditActions(
  db: DatabaseClient,
  resource: { type: string; id: string }
): Promise<string[]> {
  const rows = await db.queryMany(
    "SELECT action FROM audit_logs WHERE resource_type = ? AND resource_id = ? ORDER BY created_at, id",
    [resource.type, resource.id]
  );
  return z
    .array(z.object({ action: z.string() }))
    .parse(rows)
    .map((row) => row.action);
}

/**
 * Makes every audit insert matching `condition` (a SQL test over `NEW`) fail inside its
 * transaction until the test finishes or the returned restore runs.
 */
export async function refuseAuditInserts(
  db: DatabaseClient,
  name: string,
  condition: string
): Promise<() => Promise<void>> {
  await db.execute(`CREATE FUNCTION ${name}()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${condition} THEN
        RAISE EXCEPTION 'audit refused by test';
      END IF;
      RETURN NEW;
    END $$`);
  await db.execute(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  const restore = async () => {
    await db.execute(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`);
    await db.execute(`DROP FUNCTION IF EXISTS ${name}()`);
  };
  onTestFinished(restore);
  return restore;
}
