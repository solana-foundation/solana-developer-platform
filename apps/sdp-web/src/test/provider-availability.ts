import {
  CUSTODY_MODES,
  CUSTODY_PROVIDERS,
  type CustodyMode,
  type CustodyProvider,
  isCustodyModeAllowedInEnvironment,
} from "@sdp/types/custody";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import type { CustodySetup, Integration, Integrations } from "@sdp/types/integrations";
import type { Project } from "@sdp/types/projects";
import {
  COMPLIANCE_PROVIDERS,
  type ComplianceProviderId,
  EARN_PROVIDERS,
  type EarnProviderId,
  // biome-ignore lint/style/noRestrictedImports: the fixture mirrors the API, which lists every ramp provider the deployment knows
  RAMP_PROVIDERS,
  type RampProviderId,
} from "@sdp/types/provider-access";
import type { ManagedRpcProvider } from "@sdp/types/rpc";

/**
 * Builds `GET /v1/integrations` the way the API returns it for a Project: every
 * provider the deployment knows (for Earn, every provider on the Earn shelf), in
 * family and tuple order, with the listed ones available and the rest
 * unavailable as not entitled, or for Earn, which has no organization gate, as
 * not configured. A custody mode the Project's environment does not allow is
 * unavailable as not allowed. A custody provider with an active Connection is
 * connected in BYOK while the Project may use BYOK; otherwise one the Project may
 * use as Managed custody is provided, and the rest are not connected. The managed RPC pool
 * follows, in the order given.
 *
 * @param input - The Project and the providers it can use.
 * @param input.project - The Project the integrations belong to.
 * @param input.custody - The custody providers with modes, each with its modes.
 * @param input.connected - The custody providers with an active Connection.
 * @param input.compliance - The available compliance providers.
 * @param input.ramps - The available ramp providers.
 * @param input.earn - The available earn providers.
 * @param input.rpc - The managed RPC pool, in failover order.
 * @returns The Project's integrations.
 */
export function projectProviderAvailability(input: {
  project: Project;
  custody: readonly { provider: CustodyProvider; modes: CustodyMode[] }[];
  connected: readonly CustodyProvider[];
  compliance: readonly ComplianceProviderId[];
  ramps: readonly RampProviderId[];
  earn: readonly EarnProviderId[];
  rpc: readonly Exclude<ManagedRpcProvider, "default">[];
}): Integrations {
  const providers: Integration[] = [
    ...CUSTODY_PROVIDERS.map((provider): Integration => {
      const modes = input.custody.flatMap((entry) =>
        entry.provider === provider ? entry.modes : []
      );
      return {
        family: "custody",
        provider,
        modes,
        unavailableModes: CUSTODY_MODES.filter((mode) => !modes.includes(mode)).map((mode) => ({
          mode,
          reason: isCustodyModeAllowedInEnvironment(input.project.environment, mode)
            ? "provider_not_entitled"
            : "custody_mode_not_allowed",
        })),
        setup: custodySetup(custodySetupStatus(input.connected.includes(provider), modes)),
      };
    }),
    ...COMPLIANCE_PROVIDERS.map(
      (provider): Integration =>
        input.compliance.includes(provider)
          ? { family: "compliance", provider, available: true }
          : { family: "compliance", provider, available: false, reason: "provider_not_entitled" }
    ),
    ...RAMP_PROVIDERS.map(
      (provider): Integration =>
        input.ramps.includes(provider)
          ? { family: "ramps", provider, available: true }
          : { family: "ramps", provider, available: false, reason: "provider_not_entitled" }
    ),
    ...EARN_PROVIDERS.filter(isEarnProviderOnShelf).map(
      (provider): Integration =>
        input.earn.includes(provider)
          ? { family: "earn", provider, available: true }
          : { family: "earn", provider, available: false, reason: "provider_not_configured" }
    ),
    ...input.rpc.map((provider): Integration => ({ family: "rpc", provider, available: true })),
  ];
  return { environment: input.project.environment, providers };
}

function custodySetupStatus(
  connected: boolean,
  modes: readonly CustodyMode[]
): CustodySetup["status"] {
  if (connected && modes.includes("byok")) return "connected";
  if (modes.includes("managed")) return "provided";
  return "not_connected";
}

function custodySetup(status: CustodySetup["status"]): CustodySetup {
  switch (status) {
    case "connected":
      return { status, mode: "byok" };
    case "provided":
    case "not_connected":
      return { status };
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled custody setup status: ${String(unhandled)}`);
    }
  }
}
