import { proxyToSdpApi } from "@/lib/sdp-api";

export async function GET(request: Request) {
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.list",
    path: `/v1/payments/subscription-plans${new URL(request.url).search}`,
  });
}

export async function POST(request: Request) {
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscription-plans.create",
    path: "/v1/payments/subscription-plans",
  });
}
