import {
  isModuleInPrivatePreview,
  SDP_MODULES,
  SDP_RAMP_PROVIDER_MATURITY,
  SDP_RELEASE_CHANNEL_NAMES,
  SDP_RELEASE_CHANNELS,
  type SdpModule,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import { describe, expect, it } from "vitest";
import { createApp } from "@/app";
import { routeOwnerOf } from "@/routes/route-modules";
import { env as baseEnv } from "@/test/helpers/env";

// One request per module, into a route that module owns. A module joins a
// release channel's exclusions only once its probe is refused here.
const MODULE_PROBES = {
  custody: [["GET", "/v1/wallets"]],
  payments: [["GET", "/v1/payments/transfers"]],
  recurring_payments: [["GET", "/v1/payments/recurring-payments"]],
  subscriptions: [
    ["GET", "/v1/payments/subscription-plans"],
    ["POST", "/v1/payments/subscriptions"],
  ],
  ramps: [
    ["GET", "/v1/payments/ramps/onramp/supported-pairs"],
    ["POST", "/webhooks/payments/ramps/sandbox/moonpay"],
    ["GET", "/v1/counterparties/cp_1/ramp-requirements"],
    ["POST", "/v1/counterparties/cp_1/ramp-requirements/check"],
    ["GET", "/v1/counterparties/cp_1/provider-accounts"],
  ],
  compliance: [["POST", "/v1/compliance/address-screenings"]],
  issuance: [
    ["GET", "/v1/issuance/templates"],
    ["GET", "/v1/issuance/asset-profiles"],
  ],
  // Markets has no route of its own: it is the parent of Earn and DvP, and
  // leaving it out refuses both.
  markets: [
    ["GET", "/v1/earn/discovery"],
    ["GET", "/v1/dvp/trades"],
  ],
  earn: [["GET", "/v1/earn/discovery"]],
  dvp: [["GET", "/v1/dvp/trades"]],
  private_channels: [["GET", "/v1/private-channels/instance-connection/check-gateway-health"]],
  helius_rings: [
    ["GET", "/v1/helius-rings/health"],
    ["GET", "/internal/dashboard/helius-rings/connections"],
  ],
} as const satisfies Record<SdpModule, readonly (readonly [string, string])[]>;

// Every module flag on, so only the release channel can refuse a request.
const ALL_FLAGS_ON = {
  PRIVATE_CHANNELS_ENABLED: "true",
  HELIUS_RINGS_ENABLED: "true",
  SDP_FLAG_ASSET_PROFILES: "true",
};

// Each probe is a distinct client, so the per-address anonymous rate limit
// never answers in place of the route under test.
let clientAddress = 0;
function nextClientHeaders() {
  clientAddress += 1;
  return { "x-forwarded-for": `10.0.${Math.floor(clientAddress / 256)}.${clientAddress % 256}` };
}

async function probe(releaseChannel: SdpReleaseChannel, module: SdpModule) {
  const app = createApp({
    rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
  });
  const env = {
    ...baseEnv,
    ...ALL_FLAGS_ON,
    SDP_RELEASE_CHANNEL: releaseChannel,
    TRUST_PROXY_HEADERS: "true",
  };
  return Promise.all(
    MODULE_PROBES[module].map(([method, path]) =>
      app.request(path, { method, headers: nextClientHeaders() }, env)
    )
  );
}

describe("release channels at the API", () => {
  for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
    const included = SDP_RELEASE_CHANNELS[releaseChannel];
    const excluded = SDP_MODULES.filter((module) => !included.includes(module));

    it.each(excluded)(`${releaseChannel}: refuses every %s route`, async (module) => {
      // A private preview is decided by authentication, so an anonymous probe gets its 401
      // before any handler (earn.private-preview.test.ts covers organizations).
      const responses = await probe(releaseChannel, module);
      MODULE_PROBES[module].forEach(([method, path], index) => {
        const owner = routeOwnerOf(path);
        const preview =
          owner !== undefined &&
          owner !== "core" &&
          isModuleInPrivatePreview(releaseChannel, owner);
        expect(responses[index]?.status, `${method} ${path}`).toBe(preview ? 401 : 403);
      });
    });
  }

  it("stable: serves wallet balances", async () => {
    const app = createApp({
      rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
    });
    const response = await app.request(
      "/v1/payments/wallets/wallet_1/balances",
      { headers: nextClientHeaders() },
      { ...baseEnv, SDP_RELEASE_CHANNEL: "stable", TRUST_PROXY_HEADERS: "true" }
    );
    expect([403, 429]).not.toContain(response.status);
  });

  it("stable: serves recurring payments and their collection attempts", async () => {
    const app = createApp({
      rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
    });
    const stableEnv = { ...baseEnv, SDP_RELEASE_CHANNEL: "stable", TRUST_PROXY_HEADERS: "true" };
    for (const path of [
      "/v1/payments/recurring-payments",
      "/v1/payments/recurring-payments/prp_1/collection-attempts",
    ]) {
      const response = await app.request(path, { headers: nextClientHeaders() }, stableEnv);
      expect([403, 429]).not.toContain(response.status);
    }
  });

  it.each(SDP_MODULES)(
    "experimental: does not refuse %s routes once its flags are on",
    async (module) => {
      for (const response of await probe("experimental", module)) {
        // Past every gate: auth, validation or the provider answers instead. A
        // 429 would mean the rate limiter answered first and the probe proved nothing.
        expect([403, 429]).not.toContain(response.status);
      }
    }
  );
});

// Background jobs assert their own release channel gates against seeded rows.
