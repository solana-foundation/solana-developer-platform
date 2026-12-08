import { beforeEach, describe, expect, it, vi } from "vitest";
import EarnPage from "./page";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("@/lib/sdp-api", () => ({
  createSdpApiClient: async () => ({ fetch: mocks.fetch }),
}));
vi.mock("./earn-provider-access.server", () => ({ loadEarnProviderAccess: async () => null }));
vi.mock("./earn-workspace", () => ({ EarnWorkspace: () => null }));

const activeKey = { status: "active", expiresAt: null, rotationDeadline: null };

beforeEach(() => {
  mocks.fetch.mockReset();
});

describe("Earn page API key notice", () => {
  it.each([
    { grants: ["earn.execute"], expected: true },
    { grants: ["earn.read", "earn.execute"], expected: true },
    { grants: ["payments.execute"], expected: false },
    { grants: ["earn.read"], expected: false },
  ])("detects an active key with grants $grants", async ({ grants, expected }) => {
    mocks.fetch.mockResolvedValue({ apiKeys: [{ ...activeKey, grants }] });

    expect((await EarnPage()).props.hasEarnApiKey).toBe(expected);
  });

  it("ignores expired or rotated-out keys that still have Earn access", async () => {
    const key = { ...activeKey, grants: ["earn.execute"] };
    const past = "2021-01-01T00:00:00Z";
    mocks.fetch.mockResolvedValue({
      apiKeys: [
        { ...key, status: "expired" },
        { ...key, expiresAt: past },
        { ...key, rotationDeadline: past },
      ],
    });

    expect((await EarnPage()).props.hasEarnApiKey).toBe(false);
  });

  it("leaves key availability unknown after a failed read", async () => {
    mocks.fetch.mockRejectedValue(new Error("unavailable"));

    expect((await EarnPage()).props.hasEarnApiKey).toBeNull();
  });
});
