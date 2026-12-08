import { afterEach, describe, expect, it, vi } from "vitest";
import { heliusRings, issuance, privateChannels } from "./modules";

// `beta` and `experimental` deployments have no private preview, so no gate here reads the
// organization's allowlist: the release channel and the deployment switches alone decide.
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

  it.each([
    ["Private Channels", privateChannels, "PRIVATE_CHANNELS_ENABLED"],
    ["Helius Rings", heliusRings, "HELIUS_RINGS_ENABLED"],
  ] as const)(
    "opens %s only when the API's deployment switch is on too",
    async (_, gate, envVar) => {
      vi.stubEnv("SDP_RELEASE_CHANNEL", "experimental");
      vi.stubEnv(envVar, "");
      expect(await gate()).toBe(false);
      vi.stubEnv(envVar, "nope");
      expect(await gate()).toBe(false);
      vi.stubEnv(envVar, " On ");
      expect(await gate()).toBe(true);
      vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
      expect(await gate()).toBe(false);
    }
  );
});
