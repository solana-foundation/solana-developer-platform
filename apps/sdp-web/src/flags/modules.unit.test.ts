import { afterEach, describe, expect, it, vi } from "vitest";

const open = vi.hoisted(() => vi.fn(async (_module: string) => true));
vi.mock("./organization-preview", () => ({ isModuleOpenToSignedInOrganization: open }));

import { heliusRings, issuance, privateChannels } from "./modules";

describe("module gates", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    open.mockClear();
  });

  it("opens Issuance on the organization's module access alone", async () => {
    expect(await issuance()).toBe(true);
    expect(open).toHaveBeenCalledWith("issuance");
  });

  it.each([
    ["Private Channels", privateChannels, "PRIVATE_CHANNELS_ENABLED"],
    ["Helius Rings", heliusRings, "HELIUS_RINGS_ENABLED"],
  ] as const)(
    "opens %s only when the API's deployment switch is on too",
    async (_, gate, envVar) => {
      vi.stubEnv(envVar, "");
      expect(await gate()).toBe(false);
      vi.stubEnv(envVar, "nope");
      expect(await gate()).toBe(false);
      vi.stubEnv(envVar, " On ");
      expect(await gate()).toBe(true);
      open.mockResolvedValueOnce(false);
      expect(await gate()).toBe(false);
    }
  );
});
