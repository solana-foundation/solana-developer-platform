import {
  CUSTODY_PROVIDER_CATALOG,
  isKnownCustodyProvider,
  type KnownCustodyProvider,
} from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { dashboardJson } from "@/lib/dashboard-response";
import { providedManagedCustodyProviders } from "@/lib/provider-availability";
import { fetchProjectProviderAvailability } from "@/lib/provider-availability.server";
import { createTimedTrace, logRouteResult } from "@/lib/request-tracing";
import { createOrgSdpApiClient, createSdpApiClient } from "@/lib/sdp-api";

interface OnboardingStatusResponse {
  linked: boolean;
}

function formatProviderHint(providerLabels: string[]): string {
  if (providerLabels.length === 0) {
    return "wallet providers";
  }
  if (providerLabels.length === 1) {
    return providerLabels[0] ?? "wallet providers";
  }
  if (providerLabels.length === 2) {
    return `${providerLabels[0]} or ${providerLabels[1]}`;
  }

  const head = providerLabels.slice(0, -1).join(", ");
  const tail = providerLabels[providerLabels.length - 1];
  return `${head}, or ${tail}`;
}

/**
 * Not a pure proxy: combines org-scoped onboarding status with the project's
 * Managed custody availability into a derived payload, so it must repeat proxyToSdpApi's
 * missing-project 400 itself — after the linked gate, because an unlinked org
 * legitimately has no project yet and must get the linked:false payload.
 */
export async function GET(request: Request) {
  const trace = createTimedTrace("route.dashboard.wallets.quick_action_status", request);

  try {
    const orgClient = await createOrgSdpApiClient(
      trace.childContext("route.dashboard.wallets.quick_action_status.org.api")
    );
    const onboarding = await orgClient.fetch<OnboardingStatusResponse>("/v1/onboarding/status");

    if (!onboarding.linked) {
      const response = dashboardJson(
        {
          custodyEnabled: false,
          walletProvisioningEnabled: false,
          walletProvisioningReason: "Enable wallets first in the custody providers section.",
          walletProvisioningProviders: [] as KnownCustodyProvider[],
        },
        {
          trace,
        }
      );
      logRouteResult(trace, 200, { linked: false });
      return response;
    }

    const apiClient = await createSdpApiClient(
      trace.childContext("route.dashboard.wallets.quick_action_status.api")
    );
    const availability = await fetchProjectProviderAvailability(apiClient);
    const managedProviderSet = new Set<KnownCustodyProvider>(
      providedManagedCustodyProviders(availability).filter(isKnownCustodyProvider)
    );

    const walletProvisioningProviders = CUSTODY_PROVIDER_CATALOG.filter(
      (provider) => provider.supportsAdditionalWallets && managedProviderSet.has(provider.id)
    ).map((provider) => provider.id);
    const additionalWalletProviderLabels = CUSTODY_PROVIDER_CATALOG.filter(
      (provider) => provider.supportsAdditionalWallets
    ).map((provider) => provider.label);

    const custodyEnabled = managedProviderSet.size > 0;
    const walletProvisioningEnabled = walletProvisioningProviders.length > 0;
    const walletProvisioningReason = walletProvisioningEnabled
      ? ""
      : custodyEnabled
        ? `Connect ${formatProviderHint(additionalWalletProviderLabels)} to create additional wallets.`
        : "Enable wallets first in the custody providers section.";

    const response = dashboardJson(
      {
        custodyEnabled,
        walletProvisioningEnabled,
        walletProvisioningReason,
        walletProvisioningProviders,
      },
      {
        trace,
      }
    );
    logRouteResult(trace, 200, {
      custodyEnabled,
      walletProvisioningEnabled,
      providerCount: walletProvisioningProviders.length,
    });
    return response;
  } catch (error) {
    const response = dashboardJson(
      {
        error:
          error instanceof Error ? error.message : "Failed to resolve wallet quick action status",
      },
      {
        status: 500,
        trace,
      }
    );
    logRouteResult(trace, 500, {
      error:
        error instanceof Error ? error.message : "Failed to resolve wallet quick action status",
    });
    return response;
  }
}
