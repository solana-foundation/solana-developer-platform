import type { CustodyMode } from "@sdp/types/custody";
import type { Integration } from "@sdp/types/integrations";
import { getCustodyProviderEntry } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { type AvailableCustodyModes, hasCustodyMode } from "@/lib/provider-availability";

/** The integrations the integrations pages list; Earn providers have their own pages. */
export type ListedIntegration = Exclude<Integration, { family: "earn" }>;

/**
 * What the integrations pages show for a provider: one the project can set up
 * in `modes`, one SDP supplies, or one the project has set up in `mode`.
 */
export type IntegrationDisplayState =
  | { status: "not_configured"; modes: AvailableCustodyModes }
  | { status: "provided" }
  | { status: "connected"; mode: CustodyMode };

export type IntegrationDisplayStatus = IntegrationDisplayState["status"];

/** Whether the project sets an integration in each status up itself; SDP supplies a provided one. */
const INTEGRATION_DISPLAY_STATUS_CONFIGURABLE = {
  not_configured: true,
  provided: false,
  connected: true,
} as const satisfies Record<IntegrationDisplayStatus, boolean>;

export function isConfigurableIntegrationDisplayState(state: IntegrationDisplayState): boolean {
  return INTEGRATION_DISPLAY_STATUS_CONFIGURABLE[state.status];
}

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
