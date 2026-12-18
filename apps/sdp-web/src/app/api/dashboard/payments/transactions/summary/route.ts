import { proxyToSdpApi } from "@/lib/sdp-api";

export async function GET(request: Request) {
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.payments.transactions.summary",
    path: `/v1/transactions/summary${new URL(request.url).search}`,
  });
}
