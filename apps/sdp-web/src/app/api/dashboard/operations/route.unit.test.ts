import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyToSdpApi: vi.fn(async () => Response.json({ data: { operations: [], nextCursor: null } })),
}));

vi.mock("@/lib/sdp-api", () => ({
  proxyToSdpApi: mocks.proxyToSdpApi,
}));

import { GET } from "./route";

function list(search: string): Request {
  return new Request(`https://dashboard.example.com/api/dashboard/operations${search}`);
}

beforeEach(() => {
  vi.clearAllMocks();
});

it("forwards a View in Earn link's movement lookup to the operations list", async () => {
  const response = await GET(list("?movementId=movement_1&limit=1"));

  expect(response.status).toBe(200);
  expect(mocks.proxyToSdpApi).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: "/v1/operations?movementId=movement_1&limit=1" })
  );
});

it("refuses a filter the list does not offer, or one sent twice, without proxying", async () => {
  for (const search of ["?resourceId=movement_1", "?movementId=a&movementId=b"]) {
    expect((await GET(list(search))).status).toBe(400);
  }
  expect(mocks.proxyToSdpApi).not.toHaveBeenCalled();
});
