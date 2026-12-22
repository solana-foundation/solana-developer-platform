import { NextResponse } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { GET } from "./route";

function totals(query: string): Request {
  return new Request(`https://dashboard.test/api/dashboard/markets/earn/customer-totals${query}`);
}

function captureProxy() {
  return vi.spyOn(sdpApi, "proxyToSdpApi").mockResolvedValue(NextResponse.json({ data: {} }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["", "?from=2026-12-01", "?from=2026-12-01&to=2026-12-22"])(
  "forwards the period as asked: %s",
  async (query) => {
    const proxy = captureProxy();
    const request = totals(query);
    expect((await GET(request)).status).toBe(200);
    expect(proxy).toHaveBeenCalledExactlyOnceWith({
      request,
      path: `/v1/earn/customer-totals${query}`,
      traceSource: "route.dashboard.earn.core",
    });
  }
);

it.each(["?ownerAddress=other", "?from=2026-12-01&from=2026-12-02"])(
  "never widens the period for an unsupported or repeated filter: %s",
  async (query) => {
    const proxy = captureProxy();
    expect((await GET(totals(query))).status).toBe(400);
    expect(proxy).not.toHaveBeenCalled();
  }
);
