import type { Integration, IntegrationDisplayState } from "@sdp/types/integrations";
import { getCustodyProviderEntry } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { hasCustodyMode } from "@/lib/provider-availability";

/** The integrations the integrations pages list; Earn providers have their own pages. */
export type ListedIntegration = Exclude<Integration, { family: "earn" }>;

/**
 * The state the integrations pages show for a provider, or null when they do
 * not list it: a custody provider hidden from the catalog or with no mode the
 * project can set it up in, or a compliance or ramp provider the project
 * cannot use.
 */
export function integrationDisplayState(
  integration: ListedIntegration
): IntegrationDisplayState | null {
  switch (integration.family) {
    case "custody": {
      if (!getCustodyProviderEntry(integration.provider).visible) {
        return null;
      }
      switch (integration.setup.status) {
        case "connected":
          return { status: "connected", mode: integration.setup.mode };
        case "provided":
          return { status: "provided" };
        case "not_connected":
          return hasCustodyMode(integration.modes)
            ? { status: "not_configured", modes: integration.modes }
            : null;
        default: {
          const exhaustive: never = integration.setup;
          throw new Error(`Unknown custody setup: ${String(exhaustive)}`);
        }
      }
    }
    case "compliance":
    case "ramps":
      return integration.available ? { status: "provided" } : null;
    case "rpc":
      return { status: "provided" };
    default: {
      const exhaustive: never = integration;
      throw new Error(`Unknown integration family: ${String(exhaustive)}`);
    }
  }
}
