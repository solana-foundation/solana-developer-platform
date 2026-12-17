import { afterEach, describe, expect, it, vi } from "vitest";
import { issuance } from "./modules";

// `beta` and `experimental` deployments have no private preview, so no gate here reads the
// organization's allowlist: the release channel alone decides.
describe("module gates", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opens Issuance where the release channel runs it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "experimental");
    expect(await issuance()).toBe(true);
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    expect(await issuance()).toBe(false);
  });
});
