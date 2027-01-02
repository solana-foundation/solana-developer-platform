import type { SdpPreviewableModule } from "@sdp/types/release-channels";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isModuleOpenToSignedInOrganization } from "./organization-preview";

/** An allowlist reader that counts its reads, standing in for the API's onboarding status. */
function allowlist(modules: readonly SdpPreviewableModule[]) {
  const read = vi.fn<() => Promise<readonly SdpPreviewableModule[]>>(async () => modules);
  return read;
}

describe("isModuleOpenToSignedInOrganization", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opens Earn and Markets on stable only to an organization allowlisted for Earn", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");

    const earn = allowlist(["earn"]);
    expect(await isModuleOpenToSignedInOrganization("earn", earn)).toBe(true);
    expect(await isModuleOpenToSignedInOrganization("markets", earn)).toBe(true);
    // An experimental module is never a preview, whatever the allowlist names.
    expect(await isModuleOpenToSignedInOrganization("dvp", allowlist(["earn", "dvp"]))).toBe(false);

    const none = allowlist([]);
    expect(await isModuleOpenToSignedInOrganization("earn", none)).toBe(false);
    expect(await isModuleOpenToSignedInOrganization("markets", none)).toBe(false);
  });

  it("reads the allowlist on stable only for a module in private preview", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    const read = allowlist(["earn"]);

    expect(await isModuleOpenToSignedInOrganization("issuance", read)).toBe(false);
    expect(await isModuleOpenToSignedInOrganization("payments", read)).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it("opens every module the channel runs without asking for the allowlist", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "experimental");
    const read = allowlist([]);

    for (const module of ["earn", "markets", "dvp", "issuance"] as const) {
      expect(await isModuleOpenToSignedInOrganization(module, read), module).toBe(true);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("opens a beta module on the beta channel without reading the allowlist", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    const read = allowlist([]);

    await expect(isModuleOpenToSignedInOrganization("subscriptions", read)).resolves.toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it("opens a beta module on stable for an organization whose preview names it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");

    await expect(
      isModuleOpenToSignedInOrganization("subscriptions", allowlist(["subscriptions"]))
    ).resolves.toBe(true);
  });

  it("keeps a beta module closed on stable for an organization whose preview does not name it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");

    await expect(
      isModuleOpenToSignedInOrganization("subscriptions", allowlist(["earn"]))
    ).resolves.toBe(false);
  });

  it("keeps a beta module closed on stable for an organization with no preview", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");

    await expect(isModuleOpenToSignedInOrganization("subscriptions", allowlist([]))).resolves.toBe(
      false
    );
  });
});
