import { auth } from "@clerk/nextjs/server";
import type { Integration } from "@sdp/types/integrations";
import type { RampProviderId } from "@sdp/types/provider-access";
import { redirect } from "next/navigation";
import { IntegrationsCatalog } from "@/app/(session)/dashboard/[projectId]/integrations/integrations-catalog";
import type { OnboardingStatusResponse } from "@/app/(session)/dashboard/[projectId]/onboarding-status";
import { getOfferedRampProviders } from "@/flags/ramps";
import { fetchProjectProviderAvailability } from "@/lib/provider-availability.server";
import { createTimedTrace } from "@/lib/request-tracing";
import { createRequestScopedSdpApiClients } from "@/lib/sdp-api";

export default async function IntegrationsPage() {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }

  const trace = createTimedTrace("dashboard.integrations.page");
  const { organizationClient, projectClient } = await trace.step("create_sdp_api_clients", () =>
    createRequestScopedSdpApiClients({
      organizationTraceContext: trace.childContext("dashboard.integrations.org.api"),
      projectTraceContext: trace.childContext("dashboard.integrations.api"),
    })
  );
  const onboarding = await trace.step("fetch_onboarding_status", () =>
    organizationClient.fetch<OnboardingStatusResponse>("/v1/onboarding/status")
  );
  if (!onboarding.linked || !onboarding.organization) {
    redirect("/dashboard");
  }
  const [integrations, offeredRampProviders] = await Promise.all([
    trace.step("fetch_integrations", () => fetchProjectProviderAvailability(projectClient)),
    getOfferedRampProviders(),
  ]);

  trace.log({ ok: true });

  return (
    <IntegrationsCatalog
      integrations={{
        ...integrations,
        providers: integrations.providers.filter((integration) =>
          isOfferedToViewer(integration, offeredRampProviders)
        ),
      }}
    />
  );
}

// Each ramp provider also has per-user flag targeting the API cannot see, so the page
// drops whatever those flags leave out for this viewer.
function isOfferedToViewer(
  integration: Integration,
  offeredRampProviders: readonly RampProviderId[]
): boolean {
  return integration.family !== "ramps" || offeredRampProviders.includes(integration.provider);
}
