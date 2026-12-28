import { NextResponse } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { GET } from "./route";

const URL_PATH = "https://dashboard.test/api/dashboard/markets/earn/customers";

afterEach(() => {
  vi.restoreAllMocks();
});

it("forwards every customer filter exactly as sent", async () => {
  const proxy = vi
    .spyOn(sdpApi, "proxyToSdpApi")
    .mockResolvedValue(NextResponse.json({ data: { customers: [] } }));
  const query =
    "view=all&provider=kamino&providerReference=core&search=tide%26co&ownerAddress=owner&cursor=next%3D%3D&limit=50";
  const request = new Request(`${URL_PATH}?${query}`);

  expect((await GET(request)).status).toBe(200);
  expect(proxy).toHaveBeenCalledExactlyOnceWith({
    request,
    path: `/v1/earn/customers?${query}`,
    traceSource: "route.dashboard.earn.core",
  });
});

it.each(["view=active&walletId=wallet", "view=active&view=all"])(
  "refuses an unknown or repeated parameter: %s",
  async (query) => {
    const proxy = vi.spyOn(sdpApi, "proxyToSdpApi");

    expect((await GET(new Request(`${URL_PATH}?${query}`))).status).toBe(400);
    expect(proxy).not.toHaveBeenCalled();
  }
);
