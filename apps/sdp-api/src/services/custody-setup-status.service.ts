import {
  CUSTODY_CONNECTION_LIFECYCLES,
  CUSTODY_PROVIDERS,
  type CustodyConnectionLifecycle,
  type CustodyProvider,
  type CustodyProviderSetupStatus,
  type CustodySetupStatusResponse,
} from "@sdp/types/custody";
import type { DatabaseClient } from "@/db/client";
import {
  getProjectProviderAvailability,
  type ProjectProviderScope,
} from "@/services/provider-availability.service";
import type { Env } from "@/types/env";

interface ProviderCountRow {
  provider: string;
  status: string;
  total: number | string;
}

function emptyCounts(): Record<CustodyConnectionLifecycle, number> {
  return Object.fromEntries(CUSTODY_CONNECTION_LIFECYCLES.map((status) => [status, 0])) as Record<
    CustodyConnectionLifecycle,
    number
  >;
}

function isLifecycle(value: string): value is CustodyConnectionLifecycle {
  return (CUSTODY_CONNECTION_LIFECYCLES as readonly string[]).includes(value);
}

function isKnownProvider(value: string): value is CustodyProvider {
  return (CUSTODY_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Reports, per custody provider for a project, whether SDP provides it as
 * Managed custody and how many of the project's Connections sit in each
 * lifecycle state. Managed is provided whenever the project provider rule
 * admits the provider's Managed mode, so nothing about it is read from rows.
 * Side-effect free: it creates no Credential, Connection or wallet.
 *
 * @throws 404 when the project is not an active project of the organization.
 */
export async function getCustodySetupStatus(
  env: Env,
  db: DatabaseClient,
  scope: ProjectProviderScope
): Promise<CustodySetupStatusResponse> {
  const [availability, connectionRows] = await Promise.all([
    getProjectProviderAvailability(env, db, scope),
    db.queryMany<ProviderCountRow>(
      `SELECT provider, status, COUNT(*) AS total
         FROM custody_connections
        WHERE organization_id = ?
          AND project_id = ?
        GROUP BY provider, status`,
      [scope.organizationId, scope.projectId]
    ),
  ]);

  const countsByProvider = new Map<CustodyProvider, Record<CustodyConnectionLifecycle, number>>();
  for (const row of connectionRows) {
    if (!isKnownProvider(row.provider) || !isLifecycle(row.status)) {
      continue;
    }
    const counts = countsByProvider.get(row.provider) ?? emptyCounts();
    counts[row.status] = Number(row.total);
    countsByProvider.set(row.provider, counts);
  }

  const managedProviders = new Set(
    availability.providers.flatMap((entry) =>
      entry.family === "custody" && entry.modes.includes("managed") ? [entry.provider] : []
    )
  );

  const providers: CustodyProviderSetupStatus[] = CUSTODY_PROVIDERS.map((provider) => ({
    provider,
    managedProvided: managedProviders.has(provider),
    connectionCounts: countsByProvider.get(provider) ?? emptyCounts(),
  }));

  return { providers };
}
