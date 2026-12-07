import type { SdpPreviewableModule } from "@sdp/types/release-channels";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isModuleOpenToSignedInOrganization } from "./organization-preview";

function allowlist(modules: readonly SdpPreviewableModule[]) {
  return vi.fn(async () => modules);
}

describe("isModuleOpenToSignedInOrganization", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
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
