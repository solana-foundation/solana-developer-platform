import { NextResponse } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { POST as deposit } from "@/app/api/dashboard/markets/earn/deposit/route";
import { GET as eligibility } from "@/app/api/dashboard/markets/earn/deposit-eligibility/route";
import { POST as withdraw } from "@/app/api/dashboard/markets/earn/withdraw/route";
import * as sdpApi from "@/lib/sdp-api";
import { POST as refresh } from "./[operationId]/refresh/route";
import { GET } from "./route";

function list(search: string): Request {
  return new Request(`https://dashboard.example.com/api/dashboard/operations${search}`);
}

function captureOperationProxy() {
  return vi.spyOn(sdpApi, "proxyToSdpApi").mockResolvedValue(NextResponse.json({ data: {} }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  [null, undefined],
  ["other", undefined],
  ["custody-deadline", "custody-deadline"],
  ["quote-details", "quote-details"],
  ["quote-details, other, custody-deadline, quote-details", "custody-deadline, quote-details"],
])("forwards only operation features the tab requests (%s)", async (feature, expected) => {
  const proxy = captureOperationProxy();
  const request = list("");
  if (feature) request.headers.set("sdp-operation-features", feature);
  await GET(request);
  expect(proxy).toHaveBeenCalledOnce();
  expect(proxy.mock.calls[0]?.[0].upstreamHeaders).toEqual(
    expected ? { "sdp-operation-features": expected } : undefined
  );
});

it.each([
  ["/v1/earn/deposit", deposit],
  ["/v1/earn/withdraw", withdraw],
  ["/v1/operations/operation/refresh", refresh],
] as const)("forwards only the requested quote feature when writing %s", async (path, send) => {
  const proxy = captureOperationProxy();
  const request = new Request(`https://dashboard.example.com${path}`, {
    method: "POST",
    headers: { "sdp-operation-features": "other, quote-details, custody-deadline" },
  });
  await send(request, { params: Promise.resolve({ operationId: "operation" }) });
  expect(proxy.mock.calls[0]?.[0]).toMatchObject({
    path,
    upstreamHeaders: { "sdp-operation-features": "quote-details" },
  });
});

it("keeps operation features off deposit eligibility requests", async () => {
  const proxy = captureOperationProxy();
  const request = new Request(
    "https://dashboard.example.com/api/dashboard/markets/earn/deposit-eligibility",
    {
      headers: { "sdp-operation-features": "custody-deadline, quote-details" },
    }
  );
  await eligibility(request);
  expect(proxy).toHaveBeenCalledOnce();
  expect(proxy.mock.calls[0]?.[0].upstreamHeaders).toBeUndefined();
});

it("keeps a legacy tab's deposit response compatible without an opt-in", async () => {
  const proxy = captureOperationProxy();
  await deposit(
    new Request("https://dashboard.example.com/api/dashboard/markets/earn/deposit", {
      method: "POST",
    })
  );
  expect(proxy).toHaveBeenCalledOnce();
  expect(proxy.mock.calls[0]?.[0].upstreamHeaders).toBeUndefined();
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
