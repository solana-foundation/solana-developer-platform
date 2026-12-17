import type { OnboardingStatusResponse } from "@/app/(session)/dashboard/[projectId]/onboarding-status";
import { fetchCounterparties } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { fetchIssuedTokenSymbolsWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import { getEnabledRampProviders, isRampsEnabled } from "@/flags/ramps";
import {
  fetchProviderAvailability,
  filterEnabledRampProviderAccess,
} from "@/lib/provider-availability";
import { createOrgSdpApiClient, createSdpApiClient } from "@/lib/sdp-api";

const UNLINKED_ONBOARDING_STATUS = {
  linked: false,
  organization: null,
} satisfies OnboardingStatusResponse;

export async function loadPaymentsActionPageData() {
  const [orgClient, apiClient, rampsOffered] = await Promise.all([
    createOrgSdpApiClient(),
    createSdpApiClient(),
    isRampsEnabled(),
  ]);
  // Provider access serves only Ramps (the fiat rails), so where Ramps does not run here, its
  // two reads are skipped.
  const providerAccessPromise = rampsOffered
    ? orgClient
        .fetch<OnboardingStatusResponse>("/v1/onboarding/status")
        .catch(() => UNLINKED_ONBOARDING_STATUS)
        .then((onboardingStatus) =>
          onboardingStatus.organization
            ? fetchProviderAvailability(orgClient.request, onboardingStatus.organization.id).catch(
                () => null
              )
            : null
        )
    : Promise.resolve(null);
  const [issuedTokenSymbolsResult, counterpartiesResult, providerAccess, enabledRampProviders] =
    await Promise.all([
      fetchIssuedTokenSymbolsWhenIssuanceEnabled(apiClient.request),
      fetchCounterparties(apiClient.request),
      providerAccessPromise,
      getEnabledRampProviders(),
    ]);

  return {
    issuedTokenSymbolsByMint: Object.fromEntries(
      (issuedTokenSymbolsResult.data ?? []).map((token) => [token.mintAddress, token.symbol])
    ),
    enabledRampProviders,
    rampProviderAccess: providerAccess
      ? filterEnabledRampProviderAccess(providerAccess.rampProviderAccess, enabledRampProviders)
      : null,
    counterpartiesResult,
  };
}
