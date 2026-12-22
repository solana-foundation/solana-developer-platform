import { beforeEach, expect, it, vi } from "vitest";

const upstream = vi.hoisted(() => vi.fn());
vi.mock("@/lib/sdp-api", () => ({ proxyToSdpApi: upstream }));

import { GET } from "./route";

function totals(query: string): Request {
  return new Request(`https://dashboard.test/api/dashboard/markets/earn/customer-totals${query}`);
}

beforeEach(() => {
  vi.resetAllMocks();
  upstream.mockResolvedValue(Response.json({ data: {} }));
});

it.each(["", "?from=2026-12-01", "?from=2026-12-01&to=2026-12-22"])(
  "forwards the period as asked: %s",
  async (query) => {
    const request = totals(query);
    expect((await GET(request)).status).toBe(200);
    expect(upstream).toHaveBeenCalledExactlyOnceWith({
      request,
      path: `/v1/earn/customer-totals${query}`,
      traceSource: "route.dashboard.earn.core",
    });
  }
);

it.each(["?ownerAddress=other", "?from=2026-12-01&from=2026-12-02"])(
  "never widens the period for an unsupported or repeated filter: %s",
  async (query) => {
    expect((await GET(totals(query))).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  }
);
