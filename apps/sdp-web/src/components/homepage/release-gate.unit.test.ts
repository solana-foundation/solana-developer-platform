import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type GatedSurface,
  isComingSoon,
  marketsLink,
  productionServesEarnPage,
  servesEarnPage,
} from "./release-gate";

const cases: {
  channel: SdpReleaseChannel;
  earnPage: boolean;
  comingSoon: Record<GatedSurface, boolean>;
}[] = [
  {
    channel: "stable",
    earnPage: false,
    comingSoon: {
      issuance: true,
      markets: true,
      ramps: true,
      subscriptions: true,
    },
  },
  {
    channel: "beta",
    earnPage: true,
    comingSoon: {
      issuance: true,
      markets: false,
      ramps: true,
      subscriptions: true,
    },
  },
  {
    channel: "experimental",
    earnPage: true,
    comingSoon: {
      issuance: false,
      markets: false,
      ramps: false,
      subscriptions: false,
    },
  },
];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isComingSoon", () => {
  it.each(cases)(
    "holds back the surfaces outside the $channel channel",
    ({ channel, comingSoon }) => {
      vi.stubEnv("SDP_RELEASE_CHANNEL", channel);
      expect({
        issuance: isComingSoon("issuance"),
        markets: isComingSoon("markets"),
        ramps: isComingSoon("ramps"),
        subscriptions: isComingSoon("subscriptions"),
      } satisfies Record<GatedSurface, boolean>).toEqual(comingSoon);
    }
  );
});

describe("servesEarnPage", () => {
  it.each(cases)("answers $earnPage on the $channel channel", ({ channel, earnPage }) => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", channel);
    expect(servesEarnPage()).toBe(earnPage);
  });
});

describe("productionServesEarnPage", () => {
  it.each(cases)("answers for the stable channel when asked on $channel", ({ channel }) => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", channel);
    const stable = cases.find((each) => each.channel === "stable");
    expect(productionServesEarnPage()).toBe(stable?.earnPage);
  });
});

describe("marketsLink", () => {
  it("leads to the Earn page where the deployment serves it, and says when it stands there", () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    expect(marketsLink("home")).toEqual({ module: "earn", href: "/earn", current: false });
    expect(marketsLink("earn")).toEqual({ module: "earn", href: "/earn", current: true });
  });

  it("leads to the homepage's Markets section elsewhere", () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    expect(marketsLink("home")).toEqual({ module: "markets", href: "#markets", current: false });
  });
});
