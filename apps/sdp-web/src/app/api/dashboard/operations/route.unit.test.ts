import { operationTermsSchema } from "@sdp/types/operations";
import { NextResponse } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { POST as deposit } from "@/app/api/dashboard/markets/earn/deposit/route";
import { GET as eligibility } from "@/app/api/dashboard/markets/earn/deposit-eligibility/route";
import { POST as withdraw } from "@/app/api/dashboard/markets/earn/withdraw/route";
import * as sdpApi from "@/lib/sdp-api";
import { POST as cancel } from "./[operationId]/cancel/route";
import { POST as refresh } from "./[operationId]/refresh/route";
import { GET as detail } from "./[operationId]/route";
import { POST as submit } from "./[operationId]/submit/route";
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
  ["custody-deadline-preview", undefined],
  ["other, custody-deadline, custody-deadline", "custody-deadline"],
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

const previousTerms = operationTermsSchema.omit({
  providerFee: true,
  minimumRemainingShares: true,
});
const terms = {
  estimate: { mint: "usdc", value: "6.999001" },
  expiresAt: null,
  minimum: null,
  fees: null,
  options: [],
};
const quoted = {
  ...terms,
  providerFee: { mint: "usdc", value: "0.001" },
  minimumRemainingShares: { mint: "shares", value: "0.001869" },
};
const operation = { id: "operation", terms: quoted, nextAction: { type: "submit" } };

it.each([
  ["/v1/earn/deposit", deposit],
  ["/v1/earn/withdraw", withdraw],
  ["/v1/operations/operation/refresh", refresh],
  ["/v1/operations/operation/submit", submit],
  ["/v1/operations/operation/cancel", cancel],
  ["/v1/operations/operation", detail],
] as const)(
  "keeps %s readable by an open tab without losing replay headers",
  async (path, send) => {
    const status = send === detail ? 200 : 202;
    const proxy = vi.spyOn(sdpApi, "proxyToSdpApi").mockResolvedValue(
      NextResponse.json(
        { data: { operation }, meta: { requestId: "request" } },
        {
          status,
          headers: { "Idempotent-Replayed": "true", "X-SDP-Trace-ID": "trace" },
        }
      )
    );
    const request = new Request(`https://dashboard.example.com${path}`, {
      method: send === detail ? "GET" : "POST",
    });
    const response = await send(request, { params: Promise.resolve({ operationId: "operation" }) });
    expect(proxy.mock.calls[0]?.[0]).toMatchObject({ path, upstreamHeaders: undefined });
    expect(response.status).toBe(status);
    expect(response.headers.get("Idempotent-Replayed")).toBe("true");
    expect(response.headers.get("X-SDP-Trace-ID")).toBe("trace");
    const body = await response.json();
    expect(body).toEqual({
      data: { operation: { ...operation, terms } },
      meta: { requestId: "request" },
    });
    expect(previousTerms.parse(body.data.operation.terms)).toEqual(terms);
  }
);

it("keeps every history row readable by the previous dashboard", async () => {
  expect(previousTerms.safeParse(quoted).success).toBe(false);
  const old = { id: "old", terms };
  vi.spyOn(sdpApi, "proxyToSdpApi").mockResolvedValue(
    NextResponse.json({ data: { operations: [operation, old], nextCursor: "next" } })
  );
  const response = await GET(list(""));
  expect(await response.json()).toEqual({
    data: { operations: [{ ...operation, terms }, old], nextCursor: "next" },
  });
});

it("passes through API errors unchanged", async () => {
  const error = NextResponse.json({ error: { code: "CONFLICT" } }, { status: 409 });
  vi.spyOn(sdpApi, "proxyToSdpApi").mockResolvedValue(error);
  expect(await GET(list(""))).toBe(error);
});

it("keeps operation features off deposit eligibility requests", async () => {
  const proxy = captureOperationProxy();
  const request = new Request(
    "https://dashboard.example.com/api/dashboard/markets/earn/deposit-eligibility",
    {
      headers: { "sdp-operation-features": "custody-deadline" },
    }
  );
  await eligibility(request);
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
