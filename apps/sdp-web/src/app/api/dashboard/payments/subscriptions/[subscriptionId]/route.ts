import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ subscriptionId: string }> };

export async function GET(request: Request, context: RouteContext) {
  const { subscriptionId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscriptions.get",
    path: `/v1/payments/subscriptions/${encodeURIComponent(subscriptionId)}`,
  });
}
