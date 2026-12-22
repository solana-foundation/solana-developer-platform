import { afterEach, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { GET } from "./route";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["includeOwnerAddresses", "includePositions"])(
  "refuses %s, so the summary never carries a wallet's details to the browser",
  async (parameter) => {
    const proxy = vi.spyOn(sdpApi, "proxyToSdpApi");
    const response = await GET(
      new Request(
        `https://dashboard.test/api/dashboard/markets/earn/positions?includeSummary=true&${parameter}=true`
      )
    );

    expect(response.status).toBe(400);
    expect(proxy).not.toHaveBeenCalled();
  }
);
