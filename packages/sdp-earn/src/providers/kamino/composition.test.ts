import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { SdpEarnError } from "#/errors";
import { readKaminoComposition } from "./composition";

const vault = "GWw7wWzQEPEe7Wo9G7Tq5wQYruRSXm77j7Gf87v2JhSL";
const snapshot = {
  asOf: "2026-01-01T00:00:00.000Z",
  allocations: [
    { reserve: "reserve-a", marketName: "Main market", actualPct: "90", targetWeightPct: "50" },
    { reserve: "reserve-b", marketName: "Other market", actualPct: "7", targetWeightPct: "50" },
  ],
  unallocated: { pct: "3" },
};

afterEach(() => mock.restoreAll());

describe("Kamino composition", () => {
  it("reads actual percentages and idle capital in one HTTP request, stripping target weights", async () => {
    const fetch = mock.method(globalThis, "fetch", async () => Response.json(snapshot));
    const result = await readKaminoComposition(vault);
    assert.equal(result.allocations[0].actualPct, "90");
    assert.equal(result.unallocated.pct, "3");
    assert.equal(result.asOf, snapshot.asOf);
    assert.equal("targetWeightPct" in result.allocations[0], false);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(
      String(fetch.mock.calls[0].arguments[0]),
      `https://api.kamino.finance/kvaults/vaults/${vault}/allocations`
    );
    assert.ok(fetch.mock.calls[0].arguments[1]?.signal);
  });

  for (const invalid of [
    {},
    { ...snapshot, asOf: undefined },
    { ...snapshot, asOf: "2099-01-01T00:00:00.000Z" },
    { ...snapshot, unallocated: {} },
    ...["NaN", "-1", "101", "Infinity", ""].map((pct) => ({ ...snapshot, unallocated: { pct } })),
  ]) {
    it(`rejects an invalid snapshot ${JSON.stringify(invalid)}`, async () => {
      mock.method(globalThis, "fetch", async () => Response.json(invalid));
      await assert.rejects(
        () => readKaminoComposition(vault),
        (error: Error) => error instanceof SdpEarnError && error.code === "PROVIDER_UNAVAILABLE"
      );
    });
  }

  it("preserves upstream failure taxonomy and does not retry in the request", async () => {
    const fetch = mock.method(globalThis, "fetch", async () =>
      Response.json({ message: "Unavailable" }, { status: 503 })
    );
    await assert.rejects(
      () => readKaminoComposition(vault),
      (error: Error) => error instanceof SdpEarnError && error.code === "PROVIDER_UNAVAILABLE"
    );
    assert.equal(fetch.mock.callCount(), 1);
  });

  it("refuses malformed vault addresses before provider I/O", async () => {
    const fetch = mock.method(globalThis, "fetch", async () => Response.json(snapshot));
    await assert.rejects(() => readKaminoComposition("../metrics?all=true"));
    assert.equal(fetch.mock.callCount(), 0);
  });
});
