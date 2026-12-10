import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ByokCustodyProvider, CustodyProvider } from "@sdp/types/custody";
import {
  isCustodyProviderInReleaseChannel,
  SDP_BYOK_CUSTODY_PROVIDER_MATURITY,
  SDP_MANAGED_CUSTODY_PROVIDER_MATURITY,
  SDP_RELEASE_CHANNEL_NAMES,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";

export const EVERY_PROVIDER_CHANNEL: SdpReleaseChannel = SDP_RELEASE_CHANNEL_NAMES[0];

export function channelOfferingOne() {
  for (const [offered, refused] of [
    ["fireblocks", "privy"],
    ["privy", "fireblocks"],
  ] as const) {
    const releaseChannel = SDP_RELEASE_CHANNEL_NAMES.find(
      (name) =>
        isCustodyProviderInReleaseChannel(name, offered, "managed") &&
        !isCustodyProviderInReleaseChannel(name, refused, "managed")
    );
    if (releaseChannel !== undefined) return { releaseChannel, offered, refused };
  }
  assert.fail("no release channel offers one provider without the other");
}

export function offerOnlyManaged(t: TestContext, provider: SafeProxyProvider): SdpReleaseChannel {
  const managed: Record<CustodyProvider, SdpReleaseChannel> = SDP_MANAGED_CUSTODY_PROVIDER_MATURITY;
  const byok: Record<ByokCustodyProvider, SdpReleaseChannel> = SDP_BYOK_CUSTODY_PROVIDER_MATURITY;
  t.mock.property(managed, provider, "stable");
  t.mock.property(byok, provider, "beta");
  return "stable";
}
