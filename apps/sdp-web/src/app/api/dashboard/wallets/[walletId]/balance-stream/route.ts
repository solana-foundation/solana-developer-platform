import { createTimedTrace } from "@/lib/request-tracing";
import { createSdpApiClient } from "@/lib/sdp-api";

/**
 * The wallet page's live balances: relays the API's Server-Sent Events stream as it arrives.
 * The browser reads it through `dashboardRequest` (fetch, not `EventSource`) so the request
 * carries the Project header. The API ends each stream after about four and a half minutes and
 * the page reconnects; closing the tab aborts the upstream read.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request, { params }: { params: Promise<{ walletId: string }> }) {
  const { walletId } = await params;
  const trace = createTimedTrace("dashboard.wallet.balance-stream", request);
  const { request: apiRequest } = await createSdpApiClient(trace.childContext("api"));
  const upstream = await apiRequest(
    `/internal/dashboard/wallets/${encodeURIComponent(walletId)}/balance-stream`,
    { method: "GET", headers: { Accept: "text/event-stream" }, signal: request.signal }
  );
  if (!upstream.ok || upstream.body === null) {
    return new Response(await upstream.text().catch(() => ""), {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" },
    });
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
