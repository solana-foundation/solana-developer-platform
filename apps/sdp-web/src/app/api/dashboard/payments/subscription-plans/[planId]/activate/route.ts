import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ planId: string }> };

export async function POST(request: Request, context: RouteContext) {
  const { planId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.activate",
    path: `/v1/payments/subscription-plans/${encodeURIComponent(planId)}/activate`,
  });
}
