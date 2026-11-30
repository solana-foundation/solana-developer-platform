import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sdpApi from "@/lib/sdp-api";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth: mocks.auth }));
vi.mock("next/headers", () => import("@/test/next-headers"));

const vault = "GWw7wWzQEPEe7Wo9G7Tq5wQYruRSXm77j7Gf87v2JhSL";
const composition = {
  asOf: "2026-01-01T00:00:00.000Z",
  fetchedAt: "2026-01-01T00:00:01.000Z",
  allocations: [{ reserve: "reserve-a", marketName: "Main market", actualPct: "90" }],
  unallocated: { pct: "10" },
};
const strategy = {
  provider: "kamino",
  providerReference: vault,
  hostCluster: "mainnet-beta",
  composition,
};
const catalogue = vi.fn();
const network = vi.fn();
function request(query = `vaults=${vault}&cluster=mainnet-beta`) {
  return GET(
    new Request(`https://dashboard.test/api/dashboard/markets/earn/kamino-allocations?${query}`)
  );
}
beforeEach(() => {
  mocks.auth.mockResolvedValue({ userId: "user-1" });
  catalogue.mockResolvedValue({ strategies: [strategy], total: 1 });
  vi.spyOn(sdpApi, "createSdpApiClient").mockResolvedValue({ fetch: catalogue, request: vi.fn() });
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("database-cached Kamino allocations", () => {
  it("returns SDP's snapshot without any public provider calls", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ vaults: { [vault]: composition } });
    expect(network).not.toHaveBeenCalled();
    expect(catalogue).toHaveBeenCalledWith(
      "/v1/earn/discovery?cluster=mainnet-beta&page=1&pageSize=100"
    );
  });
  it("resolves discovery under each request rather than sharing a cached allowlist", async () => {
    await request();
    catalogue.mockResolvedValueOnce({ strategies: [], total: 0 });
    expect(await (await request()).json()).toEqual({ vaults: {} });
    expect(catalogue).toHaveBeenCalledTimes(2);
  });
  it("omits missing snapshots and other providers or clusters", async () => {
    for (const row of [
      { ...strategy, composition: undefined },
      { ...strategy, provider: "veda" },
      { ...strategy, hostCluster: "devnet" },
    ]) {
      catalogue.mockResolvedValueOnce({ strategies: [row], total: 1 });
      expect(await (await request()).json()).toEqual({ vaults: {} });
    }
    expect(network).not.toHaveBeenCalled();
  });
  it("refuses malformed and unsupported requests before discovery", async () => {
    for (const query of [
      `vaults=${vault}&cluster=devnet`,
      "vaults=../metrics&cluster=mainnet-beta",
      "cluster=mainnet-beta",
    ]) {
      expect((await request(query)).status).toBe(400);
    }
    expect(catalogue).not.toHaveBeenCalled();
  });
  it("requires authentication", async () => {
    mocks.auth.mockResolvedValueOnce({ userId: null });
    expect((await request()).status).toBe(401);
    expect(catalogue).not.toHaveBeenCalled();
  });
  it("reports discovery failure without fabricating an empty success", async () => {
    catalogue.mockRejectedValueOnce(new Error("Database unavailable"));
    expect((await request()).status).toBe(502);
  });
  it("refuses partial pagination", async () => {
    catalogue.mockResolvedValueOnce({ strategies: [strategy], total: 101 });
    expect((await request()).status).toBe(502);
  });
  it("pages all cached vaults", async () => {
    catalogue.mockResolvedValueOnce({
      strategies: Array.from({ length: 100 }, () => ({ ...strategy, provider: "veda" })),
      total: 101,
    });
    catalogue.mockResolvedValueOnce({ strategies: [strategy], total: 101 });
    expect(await (await request()).json()).toEqual({ vaults: { [vault]: composition } });
    expect(catalogue).toHaveBeenCalledTimes(2);
  });
});
