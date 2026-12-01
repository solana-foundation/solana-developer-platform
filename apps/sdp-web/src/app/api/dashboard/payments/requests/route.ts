import { proxyToSdpApi } from "@/lib/sdp-api";

/** The list query the API reads; nothing else in the browser's query is forwarded. */
const LIST_QUERY_PARAMS = ["page", "pageSize", "status"] as const;

export async function GET(request: Request) {
  const incoming = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  for (const name of LIST_QUERY_PARAMS) {
    const value = incoming.get(name);
    if (value !== null) query.set(name, value);
  }
  const search = query.toString();
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.payment-requests.list",
    path: `/v1/payments/requests${search ? `?${search}` : ""}`,
  });
}

export async function POST(request: Request) {
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.payment-requests.create",
    path: "/v1/payments/requests",
  });
}
