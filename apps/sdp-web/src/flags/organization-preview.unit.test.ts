import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(async () => ({ userId: "user_1", orgId: "org_1" })),
  onboardingStatus: vi.fn(async () => ({}) as unknown),
}));

// `dedupe` reads the request's headers; each call here stands for a request of its own.
vi.mock("flags/next", () => ({ dedupe: <T>(fn: T) => fn }));
vi.mock("@/lib/sdp-auth", () => ({ getSdpAuth: mocks.auth }));
vi.mock("@/lib/sdp-api", () => ({ requestOnboardingStatus: mocks.onboardingStatus }));

import { isModuleOpenToSignedInOrganization } from "./organization-preview";

function allowlist(previewModules: string[]) {
  mocks.onboardingStatus.mockResolvedValue({ organization: { settings: { previewModules } } });
}

describe("isModuleOpenToSignedInOrganization", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.onboardingStatus.mockReset();
  });

  it("opens Earn and Markets on stable only to an organization allowlisted for Earn", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");

    allowlist(["earn"]);
    expect(await isModuleOpenToSignedInOrganization("earn")).toBe(true);
    expect(await isModuleOpenToSignedInOrganization("markets")).toBe(true);
    // An experimental module is never a preview, whatever the allowlist names.
    expect(await isModuleOpenToSignedInOrganization("dvp")).toBe(false);

    allowlist(["dvp"]);
    expect(await isModuleOpenToSignedInOrganization("earn")).toBe(false);
    expect(await isModuleOpenToSignedInOrganization("markets")).toBe(false);
  });

  it("keeps a preview module closed when the allowlist cannot be read", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    mocks.onboardingStatus.mockRejectedValue(new Error("timeout"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(await isModuleOpenToSignedInOrganization("earn")).toBe(false);
  });

  it("opens every module the channel runs without asking for the allowlist", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "experimental");

    expect(await isModuleOpenToSignedInOrganization("earn")).toBe(true);
    expect(await isModuleOpenToSignedInOrganization("markets")).toBe(true);
    expect(await isModuleOpenToSignedInOrganization("dvp")).toBe(true);
    expect(mocks.onboardingStatus).not.toHaveBeenCalled();
  });
});
