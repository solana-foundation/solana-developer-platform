import type { CustodyProvider } from "@sdp/types/custody";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { AuditService } from "@/services/audit.service";
import type { ProviderConfigRecorder } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

/** Records `provider_connected` in the transaction that creates the Managed config, and only then. */
export function recordManagedProviderConnected(
  c: Context<{ Bindings: Env }>,
  connection: { provider: CustodyProvider; projectId: string }
): ProviderConfigRecorder {
  return (save) =>
    new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
      const saved = await save(tx);
      return {
        entry: saved.inserted
          ? {
              action: "create",
              resourceType: "custody_config",
              resourceId: saved.configId,
              metadata: {
                event: "provider_connected",
                provider: connection.provider,
                projectId: connection.projectId,
              },
            }
          : null,
        result: saved,
      };
    });
}
