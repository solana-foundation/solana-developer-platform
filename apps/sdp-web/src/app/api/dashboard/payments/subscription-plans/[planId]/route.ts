import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ planId: string }> };

export async function GET(request: Request, context: RouteContext) {
  const { planId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.get",
    path: `/v1/payments/subscription-plans/${encodeURIComponent(planId)}`,
  });
}

/** A draft's edits, or `{ status: "archived" }`. */
export async function PATCH(request: Request, context: RouteContext) {
  const { planId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.update",
    path: `/v1/payments/subscription-plans/${encodeURIComponent(planId)}`,
  });
}
