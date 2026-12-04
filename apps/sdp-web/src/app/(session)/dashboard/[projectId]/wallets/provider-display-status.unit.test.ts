import { describe, expect, it } from "vitest";
import { availableCustodyProviders } from "@/lib/provider-availability";
import { SANDBOX_PROJECT } from "@/test/projects";
import { projectProviderAvailability } from "@/test/provider-availability";
import { getCustodyProviderEntry } from "./provider-catalog";
import { resolveCustodyProviderAvailability } from "./provider-display-status";

const CUSTODY_AVAILABILITY = availableCustodyProviders(
  projectProviderAvailability({
    project: SANDBOX_PROJECT,
    custody: [
      { provider: "fireblocks", modes: ["managed"] },
      { provider: "privy", modes: ["managed", "byok"] },
      { provider: "local", modes: ["managed"] },
    ],
    connected: [],
    compliance: [],
    ramps: [],
    earn: [],
    rpc: [],
  })
);

describe("custody provider availability", () => {
  it("lists only the providers with modes, in catalog order, each with its modes", () => {
    expect(resolveCustodyProviderAvailability(CUSTODY_AVAILABILITY)).toEqual([
      { entry: getCustodyProviderEntry("local"), modes: ["managed"] },
      { entry: getCustodyProviderEntry("privy"), modes: ["managed", "byok"] },
      { entry: getCustodyProviderEntry("fireblocks"), modes: ["managed"] },
    ]);
  });

  it("hides a connected provider the project can no longer use", () => {
    expect(
      resolveCustodyProviderAvailability(CUSTODY_AVAILABILITY).map((provider) => provider.entry.id)
    ).toEqual(["local", "privy", "fireblocks"]);
  });

  it("lists nothing when the project can use no custody provider", () => {
    expect(resolveCustodyProviderAvailability([])).toEqual([]);
  });
});
