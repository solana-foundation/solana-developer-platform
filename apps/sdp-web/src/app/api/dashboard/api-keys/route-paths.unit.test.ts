import { NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { POST as rotateKey } from "./[keyId]/rotate/route";
import { GET as readKey, DELETE as revokeKey, PATCH as updateKey } from "./[keyId]/route";
import { POST as createKey, GET as listKeys } from "./route";

const keyParams = { params: Promise.resolve({ keyId: "key_test/1" }) };

afterEach(() => vi.restoreAllMocks());

describe("API keys dashboard routes", () => {
  it.each<[string, (request: Request) => Promise<Response>, string]>([
    ["api-keys", listKeys, "/v1/api-keys"],
    ["api-keys.create", createKey, "/v1/api-keys"],
    ["api-keys.detail", (request) => readKey(request, keyParams), "/v1/api-keys/key_test%2F1"],
    ["api-keys.update", (request) => updateKey(request, keyParams), "/v1/api-keys/key_test%2F1"],
    ["api-keys.revoke", (request) => revokeKey(request, keyParams), "/v1/api-keys/key_test%2F1"],
    [
      "api-keys.rotate",
      (request) => rotateKey(request, keyParams),
      "/v1/api-keys/key_test%2F1/rotate",
    ],
  ])("%s proxies to its sdp-api path, the id encoded", async (source, handle, path) => {
    const proxy = vi
      .spyOn(sdpApi, "proxyToSdpApi")
      .mockResolvedValue(NextResponse.json({ data: {} }));
    const request = new Request("https://dashboard.example.com/api/dashboard/api-keys");

    await handle(request);

    expect(proxy).toHaveBeenCalledExactlyOnceWith({
      request,
      traceSource: `route.dashboard.${source}`,
      path,
    });
  });
});
