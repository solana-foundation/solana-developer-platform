import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ keyId: string }> };

export async function POST(request: Request, context: RouteContext) {
  const { keyId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.api-keys.rotate",
    path: `/v1/api-keys/${encodeURIComponent(keyId)}/rotate`,
  });
}
