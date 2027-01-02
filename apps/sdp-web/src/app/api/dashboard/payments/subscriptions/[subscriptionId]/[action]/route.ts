import { z } from "zod";
import { SUBSCRIPTION_MERCHANT_ACTIONS } from "@/app/(session)/dashboard/[projectId]/payments/subscriptions/subscription-merchant-actions";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = {
  params: Promise<{ subscriptionId: string; action: string }>;
};

const routeParamsSchema = z.object({ subscriptionId: z.string().trim().min(1) });
const actionParamsSchema = z.object({ action: z.enum(SUBSCRIPTION_MERCHANT_ACTIONS) });

/**
 * The merchant's actions only. The subscriber's builds and submits are signed in the customer's
 * own wallet, so the dashboard never proxies them.
 */
export async function POST(request: Request, context: RouteContext) {
  const routeParams = await context.params;
  const params = routeParamsSchema.safeParse(routeParams);
  if (!params.success) {
    return dashboardJson({ error: { message: "Subscription id is required" } }, { status: 400 });
  }
  const action = actionParamsSchema.safeParse(routeParams);
  if (!action.success) {
    return dashboardJson(
      { error: { message: "Subscription action is not supported" } },
      { status: 404 }
    );
  }

  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscriptions.action",
    path: `/v1/payments/subscriptions/${encodeURIComponent(params.data.subscriptionId)}/${action.data.action}`,
  });
}
