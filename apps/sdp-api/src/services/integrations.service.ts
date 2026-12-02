import { configuredManagedRpcProviders } from "@sdp/rpc/factory";
import type { CustodyProvider, ProviderMode } from "@sdp/types/custody";
import type { CustodySetup, Integration, Integrations } from "@sdp/types/integrations";
import { assertNever } from "@sdp/types/payments";
import type { ProjectProviderAvailabilityEntry } from "@sdp/types/provider-access";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import {
  getProjectProviderAvailability,
  type ProjectProviderScope,
} from "@/services/provider-availability.service";
import type { Env } from "@/types/env";

interface ActiveCustodyRecordRow {
  provider: CustodyProvider;
  mode: ProviderMode;
}

/**
 * The project's provider availability with each custody provider's setup,
 * read from one snapshot so a setup that changes records mid-read is never
 * reported as neither. Availability follows the rule that admits the
 * provider's use, so an available entry is never refused for availability at
 * its entry point.
 *
 * @throws 404 when the project is not an active project of the organization.
 */
export async function getProjectIntegrations(
  env: Env,
  db: DatabaseClient,
  scope: ProjectProviderScope,
  isProviderInChannel: (entry: ProjectProviderAvailabilityEntry) => boolean
): Promise<Integrations> {
  const { availability, activeCustodyModes } = await db.transaction(async (tx) => {
    await tx.queryMany("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    return {
      availability: await getProjectProviderAvailability(env, tx, scope),
      activeCustodyModes: await loadActiveCustodyModes(tx, scope),
    };
  });

  const providers = availability.providers.filter(isProviderInChannel).map((entry): Integration => {
    switch (entry.family) {
      case "custody":
        return {
          ...entry,
          setup: custodySetup(entry.modes, activeCustodyModes.get(entry.provider)),
        };
      case "compliance":
      case "ramps":
      case "earn":
        return entry;
      default:
        return assertNever(entry);
    }
  });
  // Failover order, so the first row is the provider the pool tries first.
  const rpc = configuredManagedRpcProviders(CLUSTER_BY_SDP_ENVIRONMENT[availability.environment])
    .filter((provider) => provider !== "default")
    .map((provider): Integration => ({ family: "rpc", provider, available: true }));

  return { environment: availability.environment, providers: [...providers, ...rpc] };
}

async function loadActiveCustodyModes(
  db: DatabaseExecutor,
  scope: ProjectProviderScope
): Promise<Map<CustodyProvider, Set<ProviderMode>>> {
  const rows = await db.queryMany<ActiveCustodyRecordRow>(
    `SELECT provider, 'managed' AS mode
       FROM custody_configs
      WHERE organization_id = ?
        AND project_id = ?
        AND status = 'active'
     UNION
     SELECT provider, 'byok' AS mode
       FROM custody_connections
      WHERE organization_id = ?
        AND project_id = ?
        AND status = 'active'`,
    [scope.organizationId, scope.projectId, scope.organizationId, scope.projectId]
  );
  const modesByProvider = new Map<CustodyProvider, Set<ProviderMode>>();
  for (const row of rows) {
    const modes = modesByProvider.get(row.provider) ?? new Set<ProviderMode>();
    modes.add(row.mode);
    modesByProvider.set(row.provider, modes);
  }
  return modesByProvider;
}

/**
 * Connected only while the project may still use the mode its record runs in;
 * a project's own account is the stronger statement of setup, so BYOK wins when
 * the project holds both records.
 */
function custodySetup(
  admittedModes: readonly ProviderMode[],
  activeModes: ReadonlySet<ProviderMode> | undefined
): CustodySetup {
  const connectedMode = (["byok", "managed"] as const).find(
    (mode) => activeModes?.has(mode) && admittedModes.includes(mode)
  );
  return connectedMode === undefined
    ? { status: "not_connected" }
    : { status: "connected", mode: connectedMode };
}
