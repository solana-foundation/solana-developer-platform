import { proxyToSdpApi } from "@/lib/sdp-api";

export async function GET(request: Request) {
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.subscriptions.list",
    path: `/v1/payments/subscriptions${new URL(request.url).search}`,
  });
}
