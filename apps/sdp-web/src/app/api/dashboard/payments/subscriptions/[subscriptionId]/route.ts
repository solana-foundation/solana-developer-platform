import { z } from "zod";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ subscriptionId: string }> };

const routeParamsSchema = z.object({ subscriptionId: z.string().trim().min(1) });

export async function GET(request: Request, context: RouteContext) {
  const params = routeParamsSchema.safeParse(await context.params);
  if (!params.success) {
    return dashboardJson({ error: { message: "Subscription id is required" } }, { status: 400 });
  }
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscriptions.get",
    path: `/v1/payments/subscriptions/${encodeURIComponent(params.data.subscriptionId)}`,
  });
}
