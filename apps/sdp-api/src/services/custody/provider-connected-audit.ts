import type { CustodyProvider } from "@sdp/types/custody";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { AuditService } from "@/services/audit.service";
import type { Env } from "@/types/env";

export async function logManagedProviderConnected(
  c: Context<{ Bindings: Env }>,
  connection: { configId: string; provider: CustodyProvider; projectId: string }
): Promise<void> {
  await new AuditService(getDb(c.env)).log(c, {
    action: "create",
    resourceType: "custody_config",
    resourceId: connection.configId,
    metadata: {
      event: "provider_connected",
      provider: connection.provider,
      projectId: connection.projectId,
    },
  });
}
