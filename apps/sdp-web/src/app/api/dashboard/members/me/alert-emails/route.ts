import { proxyToSdpApi } from "@/lib/sdp-api";

export async function PUT(request: Request) {
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.members.alert-emails",
    path: "/v1/members/me/alert-emails",
  });
}
