import { configuredManagedRpcProviders } from "@sdp/rpc/factory";
import type { CustodyMode, CustodyProvider } from "@sdp/types/custody";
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

/**
 * The project's provider availability with each custody provider's setup,
 * read from one snapshot so a Connection that changes mid-read is never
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
  const { availability, connectedProviders } = await db.transaction(async (tx) => {
    await tx.queryMany("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    return {
      availability: await getProjectProviderAvailability(env, tx, scope),
      connectedProviders: await loadActiveConnectionProviders(tx, scope),
    };
  });

  const providers = availability.providers.filter(isProviderInChannel).map((entry): Integration => {
    switch (entry.family) {
      case "custody":
        return {
          ...entry,
          setup: custodySetup(entry.modes, connectedProviders.has(entry.provider)),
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

async function loadActiveConnectionProviders(
  db: DatabaseExecutor,
  scope: ProjectProviderScope
): Promise<Set<CustodyProvider>> {
  const rows = await db.queryMany<{ provider: CustodyProvider }>(
    `SELECT DISTINCT provider
       FROM custody_connections
      WHERE organization_id = ?
        AND project_id = ?
        AND status = 'active'`,
    [scope.organizationId, scope.projectId]
  );
  return new Set(rows.map((row) => row.provider));
}

/**
 * A project's own account is the stronger statement of setup, so an active
 * Connection wins while the project may still use BYOK. Otherwise a provider
 * the project may use as Managed custody is provided: SDP supplies it and
 * there is nothing to set up.
 */
function custodySetup(
  admittedModes: readonly CustodyMode[],
  hasActiveConnection: boolean
): CustodySetup {
  if (hasActiveConnection && admittedModes.includes("byok")) {
    return { status: "connected", mode: "byok" };
  }
  if (admittedModes.includes("managed")) {
    return { status: "provided" };
  }
  return { status: "not_connected" };
}
