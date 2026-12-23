import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type GatedSurface, isComingSoon, servesEarnPage } from "./release-gate";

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
