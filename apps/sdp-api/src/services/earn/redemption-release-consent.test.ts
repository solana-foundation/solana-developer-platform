import { HastraVaultDirectClient } from "@sdp/hastra/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { matchesReviewedRedemption } from "./redemption-release-consent";
import * as history from "./vault-queued-withdrawal-reconciliation.service";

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
function matches(reviewed: Parameters<typeof matchesReviewedRedemption>[3] = release) {
  return inSandboxScope(() => matchesReviewedRedemption(env, "sandbox", built, reviewed));
}

describe("release consent before signing or broadcast", () => {
  beforeEach(() => {
    vi.spyOn(HastraVaultDirectClient.prototype, "readParRedemptionRequest").mockResolvedValue({
      status: "pending",
      requestAddress: "request",
      request,
    });
    vi.spyOn(history, "currentRedemptionCycle").mockResolvedValue(cycle);
  });
  afterEach(() => vi.restoreAllMocks());
  it("accepts the exact reviewed cycle", async () => {
    expect(await matches()).toBe(true);
  });
  it.each([{ signature: "second" }, { createdAt: "2026-12-02T00:00:00.000Z" }, { mint: "other" }])(
    "refuses a replacement with the same amount %j",
    async (change) => {
      vi.mocked(history.currentRedemptionCycle).mockResolvedValue({ ...cycle, ...change });
      expect(await matches()).toBe(false);
    }
  );
  it("refuses a changed amount before reading history", async () => {
    vi.mocked(HastraVaultDirectClient.prototype.readParRedemptionRequest).mockResolvedValue({
      status: "pending",
      requestAddress: "request",
      request: { ...request, intermediateAmount: "8" },
    });
    expect(await matches()).toBe(false);
    expect(history.currentRedemptionCycle).not.toHaveBeenCalled();
  });
  it("requires a fresh review for a legacy unsigned build", async () => {
    expect(
      await matches({
        ...release,
        release_creation_signature: null,
      })
    ).toBe(false);
    expect(HastraVaultDirectClient.prototype.readParRedemptionRequest).not.toHaveBeenCalled();
  });
});
