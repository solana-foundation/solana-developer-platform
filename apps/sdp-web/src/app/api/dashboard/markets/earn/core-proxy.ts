import {
  OPERATION_FEATURES_HEADER,
  operationFeatures,
  operationQuoteDetailsSchema,
  splitOperationQuote,
} from "@sdp/types/operations";
import { z } from "zod";
import { dashboardJson } from "@/lib/dashboard-response";
import { proxyToSdpApi } from "@/lib/sdp-api";

// Already-open tabs reject the entire operation on unknown terms. Keep the
// hidden quote fields out of browser responses until the dashboard uses them.
const browserOperation = z.looseObject({
  terms: operationQuoteDetailsSchema.loose().transform((terms) => splitOperationQuote(terms).terms),
});
const browserResponse = z.looseObject({
  data: z.looseObject({
    operation: browserOperation.optional(),
    operations: browserOperation.array().optional(),
  }),
});

/** Preserve typed filters exactly; unknown or repeated filters must never broaden a money read. */
export async function proxyEarnCore(
  request: Request,
  path: string,
  allowed: readonly string[] = []
) {
  const query = new URL(request.url).searchParams;
  const allowedKeys = new Set(allowed);
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!allowedKeys.has(key) || seen.has(key)) {
      return dashboardJson(
        { error: { message: `Invalid or repeated query parameter: ${key}` } },
        { status: 400 }
      );
    }
    seen.add(key);
  }
  const operations = path === "/v1/operations" || path.startsWith("/v1/operations/");
  const returnsOperation =
    operations || path === "/v1/earn/deposit" || path === "/v1/earn/withdraw";
  // Every operation answer negotiates the same optional fields, preparations included.
  const features = returnsOperation
    ? operationFeatures(request.headers.get(OPERATION_FEATURES_HEADER))
    : [];
  const response = await proxyToSdpApi({
    request,
    traceSource: "route.dashboard.earn.core",
    upstreamHeaders: features.length
      ? { [OPERATION_FEATURES_HEADER]: features.join(", ") }
      : undefined,
    path: `${path}${query.size > 0 ? `?${query}` : ""}`,
  });
  if (!returnsOperation || !response.ok || response.body === null) return response;
  const body = browserResponse.parse(await response.json());
  return dashboardJson(body, { status: response.status, headers: response.headers });
}
