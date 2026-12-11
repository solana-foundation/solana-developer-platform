import { proxyToSdpApi } from "@/lib/sdp-api";

type RouteContext = { params: Promise<{ keyId: string }> };

export async function GET(request: Request, context: RouteContext) {
  const { keyId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.api-keys.detail",
    path: `/v1/api-keys/${encodeURIComponent(keyId)}`,
  });
}

export async function PATCH(request: Request, context: RouteContext) {
  const { keyId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.api-keys.update",
    path: `/v1/api-keys/${encodeURIComponent(keyId)}`,
  });
}

export async function DELETE(request: Request, context: RouteContext) {
  const { keyId } = await context.params;
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.api-keys.revoke",
    path: `/v1/api-keys/${encodeURIComponent(keyId)}`,
  });
}
