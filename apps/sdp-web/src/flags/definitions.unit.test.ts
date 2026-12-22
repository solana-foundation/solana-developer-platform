import { RAMP_PROVIDERS, type RampProviderId } from "@sdp/types/provider-access";
import {
  isRampProviderInReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import type { Adapter } from "flags";
import { describe, expect, it } from "vitest";
import {
  type DashboardFlagEntities,
  defineDashboardFlags,
  sessionFlagEntities,
} from "./definitions";

type DashboardFlags = ReturnType<typeof defineDashboardFlags>;

/** What caps each flag: a ramp provider's own stage, or nothing. */
type FlagCap = { rampProvider: RampProviderId } | "uncapped";

const FLAG_CAPS = {
  homepageOpenSignup: "uncapped",
  sandboxOnBeta: "uncapped",
  betaLabel: "uncapped",
  termsAcceptanceGate: "uncapped",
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
  rampProviderMaturity: Record<RampProviderId, SdpReleaseChannel>
) {
  return defineDashboardFlags({
    releaseChannel: () => releaseChannel,
    rampProviderMaturity,
    vercel: () => vercelServesOn,
    identify: () => ({}),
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
    expect(Object.keys(defineFlags("experimental", SDP_RAMP_PROVIDER_MATURITY)).sort()).toEqual(
      Object.keys(FLAG_CAPS).sort()
    );
  });

  it("delegates every flag to its Vercel decision on experimental", async () => {
    const values = await decideAll(defineFlags("experimental", SDP_RAMP_PROVIDER_MATURITY));
    expect(Object.entries(values).filter(([, value]) => !value)).toEqual([]);
  });

  it.each(EXCLUDED_FROM_STABLE)("serves %s off on stable whatever Vercel says", async (name) => {
    const values = await decideAll(defineFlags("stable", SDP_RAMP_PROVIDER_MATURITY));
    expect(values[name]).toBe(false);
  });

  it("keeps uncapped flags on Vercel's decision on stable", async () => {
    const values = await decideAll(defineFlags("stable", SDP_RAMP_PROVIDER_MATURITY));
    const delegated = Object.keys(FLAG_CAPS).filter((name) => !EXCLUDED_FROM_STABLE.includes(name));
    expect(delegated.sort()).toEqual([
      "betaLabel",
      "homepageOpenSignup",
      "sandboxOnBeta",
      "termsAcceptanceGate",
    ]);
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

describe("sessionFlagEntities", () => {
  const organizationId = "org_canary";

  it("resolves the user and the organization", () => {
    expect(sessionFlagEntities({ email: "ada@example.com", organizationId })).toEqual({
      user: { email: "ada@example.com" },
      organization: { id: organizationId },
    });
  });

  it("resolves the organization for a token without an email, so its rules still match", () => {
    expect(sessionFlagEntities({ email: null, organizationId })).toEqual({
      organization: { id: organizationId },
    });
  });

  it("resolves only the user outside an organization", () => {
    expect(sessionFlagEntities({ email: "ada@example.com", organizationId: null })).toEqual({
      user: { email: "ada@example.com" },
    });
  });
});
