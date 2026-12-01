import { NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { GET } from "./route";

describe("GET /api/dashboard/payments/requests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards only the page, its size and the status to the API's list", async () => {
    const proxy = vi
      .spyOn(sdpApi, "proxyToSdpApi")
      .mockResolvedValue(NextResponse.json({ data: {} }));
    const request = new Request(
      "https://dashboard.example.test/api/dashboard/payments/requests?search=jane&page=2&pageSize=50&status=paid&walletId=wallet_1"
    );

    await GET(request);

    expect(proxy).toHaveBeenCalledWith({
      request,
      traceSource: "route.dashboard.payment-requests.list",
      path: "/v1/payments/requests?page=2&pageSize=50&status=paid",
    });
  });
});
