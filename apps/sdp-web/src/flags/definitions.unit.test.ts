import { RAMP_PROVIDERS, type RampProviderId } from "@sdp/types/provider-access";
import {
  isModuleInReleaseChannel,
  isRampProviderInReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpModule,
  type SdpPreviewableModule,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import type { Adapter } from "flags";
import { describe, expect, it } from "vitest";
import { type DashboardFlagEntities, defineDashboardFlags } from "./definitions";

type DashboardFlags = ReturnType<typeof defineDashboardFlags>;

/** What caps each flag: a module's stage, a ramp provider's own stage, or nothing. */
type FlagCap =
  | { module: Exclude<SdpModule, "ramps"> }
  | { rampProvider: RampProviderId }
  | "uncapped";

const FLAG_CAPS = {
  homepageOpenSignup: "uncapped",
  sandboxOnBeta: "uncapped",
  betaLabel: "uncapped",
  issuance: { module: "issuance" },
  assetProfiles: { module: "issuance" },
  privateChannels: { module: "private_channels" },
  heliusRings: { module: "helius_rings" },
  markets: { module: "markets" },
  dvp: { module: "dvp" },
  earn: { module: "earn" },
  rampProviderMoonpay: { rampProvider: "moonpay" },
  rampProviderStripe: { rampProvider: "stripe" },
} as const satisfies Record<keyof DashboardFlags, FlagCap>;

/** Stands in for Vercel: serves every flag on, so a capped flag is the only way to read false. */
const vercelServesOn: Adapter<boolean, DashboardFlagEntities> = {
  origin: "https://vercel.com/flags",
  decide: () => true,
};

function defineFlags(
  releaseChannel: SdpReleaseChannel,
  rampProviderMaturity: Record<RampProviderId, SdpReleaseChannel> = SDP_RAMP_PROVIDER_MATURITY,
  previewModules: readonly SdpPreviewableModule[] = []
) {
  return defineDashboardFlags({
    releaseChannel: () => releaseChannel,
    rampProviderMaturity,
    vercel: () => vercelServesOn,
    identify: () => ({}),
    previewModules: async () => previewModules,
  });
}

async function decideAll(flags: DashboardFlags): Promise<Record<string, boolean>> {
  const entries = await Promise.all(
    Object.entries(flags).map(async ([name, flag]) => {
      if (!flag.decide) throw new Error(`${name} declares no decide function`);
      // SAFETY: no adapter under test reads headers or cookies; a real store needs a request.
      const value = await flag.decide({ headers: new Headers(), cookies: new Map() as never });
      return [name, value] as const;
    })
  );
  return Object.fromEntries(entries);
}

function inReleaseChannel(releaseChannel: SdpReleaseChannel, cap: FlagCap): boolean {
  if (cap === "uncapped") return true;
  if ("module" in cap) {
    return isModuleInReleaseChannel(releaseChannel, cap.module, SDP_RAMP_PROVIDER_MATURITY);
  }
  return isRampProviderInReleaseChannel(
    releaseChannel,
    cap.rampProvider,
    SDP_RAMP_PROVIDER_MATURITY
  );
}

const EXCLUDED_FROM_STABLE = Object.entries(FLAG_CAPS)
  .filter(([, cap]) => !inReleaseChannel("stable", cap))
  .map(([name]) => name);

const RAMP_PROVIDER_FLAG_NAMES = {
  moonpay: "rampProviderMoonpay",
  stripe: "rampProviderStripe",
} as const satisfies Record<RampProviderId, keyof DashboardFlags>;

describe("defineDashboardFlags", () => {
  it("classifies every flag it declares", () => {
    expect(Object.keys(defineFlags("experimental")).sort()).toEqual(Object.keys(FLAG_CAPS).sort());
  });

  it("delegates every flag to its Vercel decision on experimental", async () => {
    const values = await decideAll(defineFlags("experimental"));
    expect(Object.entries(values).filter(([, value]) => !value)).toEqual([]);
  });

  it.each(EXCLUDED_FROM_STABLE)("serves %s off on stable whatever Vercel says", async (name) => {
    const values = await decideAll(defineFlags("stable"));
    expect(values[name]).toBe(false);
  });

  it("serves a private preview module on stable only to an organization allowlisted for it", async () => {
    const allowlisted = await decideAll(
      defineFlags("stable", SDP_RAMP_PROVIDER_MATURITY, ["earn", "issuance"])
    );
    expect({ earn: allowlisted.earn, markets: allowlisted.markets }).toEqual({
      earn: true,
      markets: true,
    });
    // An experimental module is never a preview, whatever the allowlist names.
    expect(allowlisted.issuance).toBe(false);
    expect(allowlisted.dvp).toBe(false);

    const other = await decideAll(defineFlags("stable", SDP_RAMP_PROVIDER_MATURITY, ["dvp"]));
    expect({ earn: other.earn, markets: other.markets }).toEqual({ earn: false, markets: false });
  });

  it("never asks for the allowlist where nothing is a private preview", async () => {
    let asked = 0;
    const flags = defineDashboardFlags({
      releaseChannel: () => "experimental",
      rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
      vercel: () => vercelServesOn,
      identify: () => ({}),
      previewModules: async () => {
        asked += 1;
        return [];
      },
    });
    await decideAll(flags);
    expect(asked).toBe(0);
  });

  it("keeps uncapped flags on Vercel's decision on stable", async () => {
    const values = await decideAll(defineFlags("stable"));
    const delegated = Object.keys(FLAG_CAPS).filter((name) => !EXCLUDED_FROM_STABLE.includes(name));
    expect(delegated.sort()).toEqual(["betaLabel", "homepageOpenSignup", "sandboxOnBeta"]);
    for (const name of delegated) {
      expect(values[name], name).toBe(true);
    }
  });

  it("caps each ramp provider flag by that provider's own stage, not by Ramps as a whole", async () => {
    const onlyMoonpayStable = {
      ...SDP_RAMP_PROVIDER_MATURITY,
      moonpay: "stable",
    } as const satisfies Record<RampProviderId, SdpReleaseChannel>;
    const values = await decideAll(defineFlags("stable", onlyMoonpayStable));

    for (const provider of RAMP_PROVIDERS) {
      expect(values[RAMP_PROVIDER_FLAG_NAMES[provider]], provider).toBe(provider === "moonpay");
    }
  });
});
