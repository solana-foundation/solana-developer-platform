import { z } from "zod";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ planId: string }> };

const routeParamsSchema = z.object({ planId: z.string().trim().min(1) });

export async function POST(request: Request, context: RouteContext) {
  const params = routeParamsSchema.safeParse(await context.params);
  if (!params.success) {
    return dashboardJson(
      { error: { message: "Subscription plan id is required" } },
      { status: 400 }
    );
  }
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.activate",
    path: `/v1/payments/subscription-plans/${encodeURIComponent(params.data.planId)}/activate`,
  });
}
