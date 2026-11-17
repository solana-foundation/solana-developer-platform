import { z } from "zod";
import { SUBSCRIPTION_MERCHANT_ACTIONS } from "@/app/(session)/dashboard/[projectId]/payments/subscriptions/subscription-merchant-actions";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = {
  params: Promise<{ subscriptionId: string; action: string }>;
};

/**
 * The merchant's actions only. The subscriber's builds and submits are signed in the customer's
 * own wallet, so the dashboard never proxies them.
 */
export async function POST(request: Request, context: RouteContext) {
  const { subscriptionId, action } = await context.params;
  const parsedAction = z.enum(SUBSCRIPTION_MERCHANT_ACTIONS).safeParse(action);
  if (!parsedAction.success) {
    return dashboardJson(
      { error: { message: "Subscription action is not supported" } },
      { status: 404 }
    );
  }

  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscriptions.action",
    path: `/v1/payments/subscriptions/${encodeURIComponent(subscriptionId)}/${parsedAction.data}`,
  });
}
