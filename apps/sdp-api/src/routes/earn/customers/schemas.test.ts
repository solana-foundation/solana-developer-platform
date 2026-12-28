import { describe, expect, it } from "vitest";
import { encodeKeysetCursor } from "@/lib/keyset-cursor";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { earnCustomersQuerySchema } from "./schemas";

describe("earnCustomersQuerySchema", () => {
  it("opens on the first 25 active wallets", () => {
    expect(earnCustomersQuerySchema.parse({})).toEqual({ view: "active", limit: 25 });
  });

  it("accepts a whole strategy filter and the largest page", () => {
    const strategy = { provider: "veda", providerReference: TEST_SOLANA_ADDRESSES.wallet1 };
    expect(earnCustomersQuerySchema.parse({ ...strategy, view: "all", limit: "100" })).toEqual({
      ...strategy,
      view: "all",
      limit: 100,
    });
  });

  it.each([
    {
      rule: "a provider without its reference",
      query: { provider: "veda" },
      path: "providerReference",
    },
    {
      rule: "a reference without its provider",
      query: { providerReference: TEST_SOLANA_ADDRESSES.wallet1 },
      path: "provider",
    },
    {
      rule: "a search on one named wallet",
      query: { search: "acme", ownerAddress: TEST_SOLANA_ADDRESSES.wallet1 },
      path: "search",
    },
    { rule: "a page above 100 wallets", query: { limit: "101" }, path: "limit" },
    { rule: "an empty page", query: { limit: "0" }, path: "limit" },
    {
      rule: "a cursor without a time",
      query: { cursor: encodeKeysetCursor("acme", TEST_SOLANA_ADDRESSES.wallet1) },
      path: "cursor",
    },
    {
      rule: "a cursor without a wallet",
      query: { cursor: encodeKeysetCursor("2026-02-01T00:00:00.000000Z", "acme") },
      path: "cursor",
    },
  ])("rejects $rule", ({ query, path }) => {
    const result = earnCustomersQuerySchema.safeParse(query);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([[path]]);
  });

  it("rejects an unknown parameter", () => {
    expect(earnCustomersQuerySchema.safeParse({ owner: "acme" }).success).toBe(false);
  });
});
