import { NextResponse } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { GET } from "./route";

function list(search: string): Request {
  return new Request(`https://dashboard.example.com/api/dashboard/operations${search}`);
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("forwards a View in Earn link's movement lookup to the operations list", async () => {
  const proxy = vi
    .spyOn(sdpApi, "proxyToSdpApi")
    .mockResolvedValue(NextResponse.json({ data: { operations: [], nextCursor: null } }));

  const response = await GET(list("?movementId=movement_1&limit=1"));

  expect(response.status).toBe(200);
  expect(proxy).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: "/v1/operations?movementId=movement_1&limit=1" })
  );
});

it("forwards the Activity tab's strategy filter to the operations list", async () => {
  const proxy = vi
    .spyOn(sdpApi, "proxyToSdpApi")
    .mockResolvedValue(NextResponse.json({ data: { operations: [], nextCursor: null } }));

  await GET(list("?strategyId=strategy_1&status=movement&limit=50"));

  expect(proxy).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      path: "/v1/operations?strategyId=strategy_1&status=movement&limit=50",
    })
  );
});

it("refuses a filter the list does not offer, or one sent twice, without proxying", async () => {
  const proxy = vi.spyOn(sdpApi, "proxyToSdpApi");
  for (const search of ["?resourceId=movement_1", "?movementId=a&movementId=b"]) {
    expect((await GET(list(search))).status).toBe(400);
  }
  expect(proxy).not.toHaveBeenCalled();
});
