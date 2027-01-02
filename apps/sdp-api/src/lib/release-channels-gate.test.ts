import {
  isModuleInPrivatePreview,
  isModuleOpenToOrganization,
  PREVIEWABLE_MODULE_KEYS,
  SDP_MODULE_MATURITY,
  SDP_MODULES,
  SDP_RAMP_PROVIDER_MATURITY,
  SDP_RELEASE_CHANNEL_NAMES,
  type SdpModule,
  type SdpPreviewableModule,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import { describe, expect, it } from "vitest";

// Pin for the LemmaScript-verified gate in `@sdp/types/release-channels`
// (see docs/verification/release-channel-gate.md). The formal proof covers
// `isModuleOpenToOrganization` and `isModuleInPrivatePreview` against an opaque
// model of the release-channel surface and the maturity reading; these tests
// pin the model's trusted pieces to the real tables, so the proof and the
// runtime cannot drift apart.

/** Channel rank from `SDP_RELEASE_CHANNEL_NAMES`' order — what `maturity()` must compute. */
function channelRank(channel: SdpReleaseChannel): number {
  return SDP_RELEASE_CHANNEL_NAMES.indexOf(channel);
}

describe("verified release-channel gate: model pins", () => {
  it("maturity ranking matches the SDP_RELEASE_CHANNEL_NAMES order", () => {
    // `maturity()` is spelled as a match (the verifier cannot index the names
    // tuple), so pin every channel's rank to the array that other consumers read.
    const ranks: Record<SdpReleaseChannel, number> = {
      experimental: 0,
      beta: 1,
      stable: 2,
    };
    for (const channel of SDP_RELEASE_CHANNEL_NAMES) {
      expect(ranks[channel], channel).toBe(channelRank(channel));
    }
  });

  it("isModuleInReleaseChannel follows the maturity table for modules with their own maturity", () => {
    for (const channel of SDP_RELEASE_CHANNEL_NAMES) {
      for (const [module, level] of Object.entries(SDP_MODULE_MATURITY)) {
        const expected = channelRank(level) >= channelRank(channel);
        expect(
          isModuleOpenToOrganization(channel, module as SdpModule, [], SDP_RAMP_PROVIDER_MATURITY),
          `${module} on ${channel}`
        ).toBe(expected);
      }
    }
  });

  it("preview switches and the maturity bridge match SDP_MODULE_MATURITY", () => {
    // `isModuleInPrivatePreview` spells `PREVIEWABLE_MODULE_KEYS` as a match and reads the
    // table through `moduleMaturity`; both must agree with the table for every module.
    const previewable = new Set<string>(PREVIEWABLE_MODULE_KEYS);
    const maturityOf = (m: SdpPreviewableModule): SdpReleaseChannel => SDP_MODULE_MATURITY[m];
    for (const module of SDP_MODULES) {
      const expected =
        module === "markets"
          ? maturityOf("earn") === "beta" || maturityOf("dvp") === "beta"
          : previewable.has(module) && maturityOf(module as SdpPreviewableModule) === "beta";
      expect(isModuleInPrivatePreview("stable", module), module).toBe(expected);
      expect(isModuleInPrivatePreview("beta", module), module).toBe(false);
      expect(isModuleInPrivatePreview("experimental", module), module).toBe(false);
    }
  });
});

describe("verified release-channel gate: invariant consequences", () => {
  it("an absent or empty allowlist admits exactly the channel's own modules", () => {
    for (const channel of SDP_RELEASE_CHANNEL_NAMES) {
      for (const module of SDP_MODULES) {
        const inChannel = isModuleOpenToOrganization(
          channel,
          module,
          undefined,
          SDP_RAMP_PROVIDER_MATURITY
        );
        expect(
          isModuleOpenToOrganization(channel, module, [], SDP_RAMP_PROVIDER_MATURITY),
          `${module} on ${channel}`
        ).toBe(inChannel);
      }
    }
  });

  it("on stable, an allowlist admits exactly the modules it names that are in private preview", () => {
    // Earn is the only module the current table puts in private preview (beta on
    // a stable deployment); Markets follows it. Every other previewable module is
    // more mature or less mature, and naming it admits nothing.
    const allowlist: readonly SdpPreviewableModule[] = [
      "payments",
      "recurring_payments",
      "subscriptions",
      "issuance",
      "earn",
      "dvp",
    ];
    for (const module of SDP_MODULES) {
      const expected =
        module === "markets" ||
        module === "earn" ||
        isModuleOpenToOrganization("stable", module, undefined, SDP_RAMP_PROVIDER_MATURITY);
      expect(
        isModuleOpenToOrganization("stable", module, allowlist, SDP_RAMP_PROVIDER_MATURITY),
        module
      ).toBe(expected);
    }
  });

  it("on beta and experimental deployments, an allowlist never admits anything", () => {
    // A beta deployment already runs every beta module for everyone; a preview
    // never applies there, so naming a module must not change any answer.
    for (const channel of ["beta", "experimental"] as const) {
      for (const module of SDP_MODULES) {
        const withoutAllowlist = isModuleOpenToOrganization(
          channel,
          module,
          undefined,
          SDP_RAMP_PROVIDER_MATURITY
        );
        expect(
          isModuleOpenToOrganization(
            channel,
            module,
            [...PREVIEWABLE_MODULE_KEYS],
            SDP_RAMP_PROVIDER_MATURITY
          ),
          `${module} on ${channel}`
        ).toBe(withoutAllowlist);
      }
    }
  });
});
