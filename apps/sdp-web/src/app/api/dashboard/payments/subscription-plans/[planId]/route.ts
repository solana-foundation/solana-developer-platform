import { z } from "zod";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ planId: string }> };

const routeParamsSchema = z.object({ planId: z.string().trim().min(1) });

function planIdRequired() {
  return dashboardJson({ error: { message: "Subscription plan id is required" } }, { status: 400 });
}

export async function GET(request: Request, context: RouteContext) {
  const params = routeParamsSchema.safeParse(await context.params);
  if (!params.success) return planIdRequired();
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.get",
    path: `/v1/payments/subscription-plans/${encodeURIComponent(params.data.planId)}`,
  });
}

/** A draft's edits, or `{ status: "archived" }`. */
export async function PATCH(request: Request, context: RouteContext) {
  const params = routeParamsSchema.safeParse(await context.params);
  if (!params.success) return planIdRequired();
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.update",
    path: `/v1/payments/subscription-plans/${encodeURIComponent(params.data.planId)}`,
  });
}
