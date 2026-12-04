import type { CustodyMode, CustodyProvider } from "@sdp/types/custody";
import type { CustodyIntegration, Integrations } from "@sdp/types/integrations";
import type {
  ComplianceProviderId,
  OrganizationProviderAvailabilityResponse,
  ProviderAvailabilityEntry,
  RampProviderId,
} from "@sdp/types/provider-access";
import type { SdpApiClient } from "@/lib/sdp-api";

export interface DashboardProviderAvailability extends OrganizationProviderAvailabilityResponse {
  enabledComplianceProviders: ComplianceProviderId[];
  rampProviderAccess: RampProviderAccess;
}

/**
 * Whether any ramp provider is usable by the organization — entitled,
 * configured, and enabled. `null` (e.g. a failed provider-access fetch)
 * means none are usable.
 */
export type RampProviderAccess = Readonly<
  Partial<Record<RampProviderId, ProviderAvailabilityEntry>>
>;

export function hasEnabledRampProvider(access: RampProviderAccess | null): boolean {
  if (access === null) {
    return false;
  }
  return Object.values(access).some((entry) => entry.entitled && entry.configured && entry.enabled);
}

/**
 * Why an organization cannot use a provider, in the order the API checks: the organization's
 * entitlement, the deployment's credentials, then whether the deployment runs the provider.
 */
export type ProviderAccessRefusal = "not_entitled" | "not_configured" | "disabled";

/**
 * The first check an organization's provider availability entry fails.
 *
 * @param entry - The organization's availability entry for one provider.
 * @returns The refusal, or null when the organization can use the provider.
 */
export function providerAccessRefusal(
  entry: ProviderAvailabilityEntry
): ProviderAccessRefusal | null {
  if (!entry.entitled) return "not_entitled";
  if (!entry.configured) return "not_configured";
  if (!entry.enabled) return "disabled";
  return null;
}

/**
 * Restricts a ramp provider access record to the feature-flag-enabled providers.
 *
 * @param access - The provider access record reported for the organization.
 * @param enabledProviders - The ramp providers enabled by feature flags.
 * @returns The access record without flagged-off providers.
 */
export function filterEnabledRampProviderAccess(
  access: RampProviderAccess,
  enabledProviders: readonly RampProviderId[]
): RampProviderAccess {
  const enabled = new Set<string>(enabledProviders);
  return Object.fromEntries(Object.entries(access).filter(([provider]) => enabled.has(provider)));
}

export async function fetchProviderAvailability(
  request: SdpApiClient["request"],
  organizationId: string
): Promise<DashboardProviderAvailability> {
  const response = await request(
    `/v1/organizations/${encodeURIComponent(organizationId)}/provider-availability`
  );
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SDP API request failed (${response.status}): ${body}`);
  }

  const json = (await response.json()) as { data: OrganizationProviderAvailabilityResponse };
  const data = json.data;

  return {
    ...data,
    enabledComplianceProviders: Object.entries(data.providers.compliance)
      .filter(([, entry]) => entry.enabled)
      .map(([provider]) => provider as ComplianceProviderId),
    rampProviderAccess: data.providers.ramps,
  };
}

/** The custody modes a provider the project can use may be set up in. */
export type AvailableCustodyModes = readonly [CustodyMode, ...CustodyMode[]];

/** A custody provider the project can set up in at least one mode. */
export type ProjectCustodyAvailability = Omit<CustodyIntegration, "modes"> & {
  modes: AvailableCustodyModes;
};

/**
 * Whether a provider offers at least one custody mode.
 *
 * @param modes - The modes a project availability entry reports.
 * @returns True when `modes` is not empty.
 */
export function hasCustodyMode(modes: readonly CustodyMode[]): modes is AvailableCustodyModes {
  return modes.length > 0;
}

/**
 * The custody providers the project can set up in at least one mode.
 *
 * @param availability - The project's provider availability.
 * @returns The custody entries whose `modes` are not empty, in tuple order.
 */
export function availableCustodyProviders(
  availability: Integrations
): ProjectCustodyAvailability[] {
  return availability.providers.flatMap((entry): ProjectCustodyAvailability[] => {
    if (entry.family !== "custody") {
      return [];
    }
    const { modes } = entry;
    return hasCustodyMode(modes) ? [{ ...entry, modes }] : [];
  });
}

/**
 * Whether the project may set a custody provider up in a mode.
 *
 * @param availability - The project's provider availability.
 * @param provider - The custody provider.
 * @param mode - The custody mode.
 * @returns True when the provider's `modes` include `mode`.
 */
export function offersCustodyMode(
  availability: Integrations,
  provider: CustodyProvider,
  mode: CustodyMode
): boolean {
  return availability.providers.some(
    (entry) =>
      entry.family === "custody" && entry.provider === provider && entry.modes.includes(mode)
  );
}

/**
 * The custody providers SDP provides to the project as Managed custody (Integration State
 * Provided): every custody entry whose `modes` include `managed`, in tuple order.
 *
 * @param availability - The project's provider availability.
 * @returns The providers the project can create Managed wallets with, no setup step first.
 */
export function providedManagedCustodyProviders(availability: Integrations): CustodyProvider[] {
  return availability.providers.flatMap((entry) =>
    entry.family === "custody" && entry.modes.includes("managed") ? [entry.provider] : []
  );
}
