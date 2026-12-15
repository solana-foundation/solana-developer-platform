import {
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  operationFeatures,
} from "@sdp/types/operations";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

/** Only the calling tab knows which optional operation fields its reader accepts. */
function operationHeaders(request: Request, path: string) {
  const operations = path === "/v1/operations" || path.startsWith("/v1/operations/");
  if (!operations && path !== "/v1/earn/deposit" && path !== "/v1/earn/withdraw") return undefined;
  const features = operationFeatures(request.headers.get(OPERATION_FEATURES_HEADER)).filter(
    (feature) => request.method === "GET" || feature === OPERATION_FEATURES.quoteDetails
  );
  return features.length ? { [OPERATION_FEATURES_HEADER]: features.join(", ") } : undefined;
}

/** Preserve typed filters exactly; unknown or repeated filters must never broaden a money read. */
export function proxyEarnCore(request: Request, path: string, allowed: readonly string[] = []) {
  const query = new URL(request.url).searchParams;
  const allowedKeys = new Set(allowed);
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!allowedKeys.has(key) || seen.has(key)) {
      return Promise.resolve(
        dashboardJson(
          { error: { message: `Invalid or repeated query parameter: ${key}` } },
          { status: 400 }
        )
      );
    }
    seen.add(key);
  }
  return proxyToSdpApi({
    request,
    traceSource: "route.dashboard.earn.core",
    upstreamHeaders: operationHeaders(request, path),
    path: `${path}${query.size > 0 ? `?${query}` : ""}`,
  });
}
