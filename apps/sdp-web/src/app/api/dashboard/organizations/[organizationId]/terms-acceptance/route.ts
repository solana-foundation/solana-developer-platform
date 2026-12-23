import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ organizationId: string }> };

export async function POST(request: Request, context: RouteContext) {
  const { organizationId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.organizations.terms-acceptance",
    // The page that takes the acceptance is outside any project.
    organizationScoped: true,
    path: `/v1/organizations/${encodeURIComponent(organizationId)}/terms-acceptance`,
  });
}
