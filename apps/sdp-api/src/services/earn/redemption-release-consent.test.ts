import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/test/helpers/env";
import { matchesReviewedRedemption } from "./redemption-release-consent";

const mocks = vi.hoisted(() => ({ read: vi.fn(), cycle: vi.fn() }));
vi.mock("./execution-registry", () => ({
  resolveVaultParRedemptionClient: () => ({ readParRedemptionRequest: mocks.read }),
}));
vi.mock("./runtime", () => ({ earnRuntime: () => ({}) }));
vi.mock("./vault-queued-withdrawal-reconciliation.service", () => ({
  currentRedemptionCycle: mocks.cycle,
}));
const built = { provider: "hastra", owner_address: "owner", vault_address: "vault" };
const release = {
  request_address: "request",
  release_creation_signature: "first",
  release_created_at: "2026-12-01T00:00:00.000Z",
  release_amount: "9",
  intermediate_mint: "mint",
  share_decimals: 6,
  asset_decimals: 6,
};
const request = {
  requestAddress: "request",
  providerReference: "vault",
  owner: "owner",
  intermediateMint: "mint",
  intermediateAmount: "9",
};
const cycle = {
  signature: "first",
  createdAt: release.release_created_at,
  mint: "mint",
  amount: "9",
};
describe("release consent before signing or broadcast", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.read.mockResolvedValue({ requestAddress: "request", request });
    mocks.cycle.mockResolvedValue(cycle);
  });
  it("accepts the exact reviewed cycle", async () => {
    expect(await matchesReviewedRedemption(env, "sandbox", built, release)).toBe(true);
  });
  it.each([{ signature: "second" }, { createdAt: "2026-12-02T00:00:00.000Z" }, { mint: "other" }])(
    "refuses a replacement with the same amount %j",
    async (change) => {
      mocks.cycle.mockResolvedValue({ ...cycle, ...change });
      expect(await matchesReviewedRedemption(env, "sandbox", built, release)).toBe(false);
    }
  );
  it("refuses a changed amount before reading history", async () => {
    mocks.read.mockResolvedValue({
      requestAddress: "request",
      request: { ...request, intermediateAmount: "8" },
    });
    expect(await matchesReviewedRedemption(env, "sandbox", built, release)).toBe(false);
    expect(mocks.cycle).not.toHaveBeenCalled();
  });
  it("requires a fresh review for a legacy unsigned build", async () => {
    expect(
      await matchesReviewedRedemption(env, "sandbox", built, {
        ...release,
        release_creation_signature: null,
      })
    ).toBe(false);
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
