import {
  BYOK_CUSTODY_PROVIDERS,
  CUSTODY_PROVIDERS,
  isByokCustodyProvider,
} from "@sdp/types/custody";
import {
  isCustodyProviderInReleaseChannel,
  isModuleInReleaseChannel,
  isRampProviderInReleaseChannel,
  resolveSdpReleaseChannel,
  SDP_BYOK_CUSTODY_PROVIDER_MATURITY,
  SDP_MANAGED_CUSTODY_PROVIDER_MATURITY,
  SDP_RAMP_PROVIDER_MATURITY,
  SDP_RELEASE_CHANNEL_NAMES,
  SDP_RELEASE_CHANNELS,
  type SdpRampProviderMaturity,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import { describe, expect, it } from "vitest";
import {
  assertSdpReleaseChannelConfigured,
  isCustodyProviderAvailable,
  isEarnEnabled,
  isEarnHastraDexExitConfigured,
  isEarnHastraDexExitEnabled,
  isEarnPayoutSwapConfigured,
  isEarnVaultSponsorshipEnabled,
} from "./feature-flags";

describe("isCustodyProviderAvailable", () => {
  const nonByokCustodyProviders = CUSTODY_PROVIDERS.filter(
    (provider) => !isByokCustodyProvider(provider)
  );
  const nonPrivyCustodyProviders = CUSTODY_PROVIDERS.filter((provider) => provider !== "privy");
  const releaseChannelsBelowStable = SDP_RELEASE_CHANNEL_NAMES.filter(
    (releaseChannel) => releaseChannel !== "stable"
  );

  describe.each(releaseChannelsBelowStable)("on the %s release channel", (releaseChannel) => {
    it.each(nonPrivyCustodyProviders)("offers Managed %s", (provider) => {
      expect(
        isCustodyProviderAvailable({ SDP_RELEASE_CHANNEL: releaseChannel }, provider, "managed")
      ).toBe(true);
    });
  });

  it.each(nonPrivyCustodyProviders)(
    "refuses Managed %s on the stable release channel",
    (provider) => {
      expect(
        isCustodyProviderAvailable({ SDP_RELEASE_CHANNEL: "stable" }, provider, "managed")
      ).toBe(false);
    }
  );

  describe.each(SDP_RELEASE_CHANNEL_NAMES)("on the %s release channel", (releaseChannel) => {
    it("offers Managed privy", () => {
      expect(
        isCustodyProviderAvailable({ SDP_RELEASE_CHANNEL: releaseChannel }, "privy", "managed")
      ).toBe(true);
    });

    it.each(BYOK_CUSTODY_PROVIDERS)("offers BYOK %s only within its channel", (provider) => {
      expect(
        isCustodyProviderAvailable({ SDP_RELEASE_CHANNEL: releaseChannel }, provider, "byok")
      ).toBe(provider !== "fireblocks" || releaseChannel !== "stable");
    });

    it.each(nonByokCustodyProviders)("never offers BYOK %s", (provider) => {
      expect(
        isCustodyProviderAvailable({ SDP_RELEASE_CHANNEL: releaseChannel }, provider, "byok")
      ).toBe(false);
    });
  });
});

describe("isEarnEnabled", () => {
  it.each([
    { channel: "experimental", earn: true },
    { channel: "beta", earn: true },
    { channel: "stable", earn: false },
  ] as const satisfies readonly { channel: SdpReleaseChannel; earn: boolean }[])(
    "follows the $channel release channel alone",
    ({ channel, earn }) => {
      expect(isEarnEnabled({ SDP_RELEASE_CHANNEL: channel })).toBe(earn);
    }
  );
});

describe("isEarnHastraDexExitEnabled", () => {
  it.each([undefined, "", "false", "0", "off"])("is disabled when the flag is %s", (flag) => {
    expect(isEarnHastraDexExitEnabled({ EARN_HASTRA_DEX_EXIT_ENABLED: flag })).toBe(false);
  });

  it.each(["1", "true", " TRUE ", "yes", "on"])("honors the opt-in value %s", (flag) => {
    expect(isEarnHastraDexExitEnabled({ EARN_HASTRA_DEX_EXIT_ENABLED: flag })).toBe(true);
  });

  it("requires both the rollout flag and the Jupiter runtime key to be configured", () => {
    expect(
      isEarnHastraDexExitConfigured({
        EARN_HASTRA_DEX_EXIT_ENABLED: "true",
        JUPITER_SWAP_API_KEY: undefined,
      })
    ).toBe(false);
    expect(
      isEarnHastraDexExitConfigured({
        EARN_HASTRA_DEX_EXIT_ENABLED: undefined,
        JUPITER_SWAP_API_KEY: "jup_test_key",
      })
    ).toBe(false);
    expect(
      isEarnHastraDexExitConfigured({
        EARN_HASTRA_DEX_EXIT_ENABLED: "true",
        JUPITER_SWAP_API_KEY: " jup_test_key ",
      })
    ).toBe(true);
  });
});

describe("isEarnVaultSponsorshipEnabled", () => {
  const env = {
    EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
    KORA_DEVNET_URL: "https://kora-devnet.mock.invalid",
    KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
  };
  const mainnet = {
    cluster: "mainnet-beta",
    provider: "kamino",
    movement: "earn.deposit",
  } as const;

  it.each([undefined, "false"])("keeps mainnet sponsorship off when the flag is %o", (flag) => {
    const disabled = { ...env, EARN_VAULT_FEE_SPONSORSHIP_ENABLED: flag };
    expect(isEarnVaultSponsorshipEnabled(disabled, mainnet)).toBe(false);
  });

  it("requires Kora for the movement's cluster", () => {
    const noMainnetKora = { ...env, KORA_MAINNET_URL: undefined };
    expect(isEarnVaultSponsorshipEnabled(noMainnetKora, mainnet)).toBe(false);
  });

  it("limits mainnet sponsorship to direct Kamino movements by default", () => {
    expect(isEarnVaultSponsorshipEnabled(env, mainnet)).toBe(true);
    expect(isEarnVaultSponsorshipEnabled(env, { ...mainnet, movement: "earn.withdraw" })).toBe(
      true
    );
    expect(
      isEarnVaultSponsorshipEnabled(env, { ...mainnet, movement: "earn.queued_withdraw_cancel" })
    ).toBe(false);
    expect(isEarnVaultSponsorshipEnabled(env, { ...mainnet, provider: "veda" })).toBe(false);
    expect(isEarnVaultSponsorshipEnabled(env, { ...mainnet, provider: undefined })).toBe(false);
    expect(isEarnVaultSponsorshipEnabled(env, { ...mainnet, swapLeg: true })).toBe(false);
  });

  it.each([
    [false, false, false],
    [false, false, true],
    [false, true, false],
    [false, true, true],
    [true, false, false],
    [true, false, true],
    [true, true, false],
    [true, true, true],
  ])(
    "checks Jupiter Lend (%s), Jupiter Lend swaps (%s) and Kamino swaps (%s) independently",
    (lend, lendSwap, kaminoSwap) => {
      const flags = {
        ...env,
        EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: String(lend),
        EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: String(lendSwap),
        EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: String(kaminoSwap),
      };
      const jupiter = { ...mainnet, provider: "jupiter_lend" } as const;
      expect(isEarnVaultSponsorshipEnabled(flags, jupiter)).toBe(lend);
      expect(isEarnVaultSponsorshipEnabled(flags, { ...jupiter, movement: "earn.withdraw" })).toBe(
        lend
      );
      expect(isEarnVaultSponsorshipEnabled(flags, { ...mainnet, swapLeg: true })).toBe(kaminoSwap);
      expect(isEarnVaultSponsorshipEnabled(flags, { ...jupiter, swapLeg: true })).toBe(
        lend && lendSwap
      );
    }
  );

  it.each([
    [
      "hastra",
      "EARN_HASTRA_SPONSORSHIP_ENABLED",
      ["earn.deposit", "earn.queued_withdraw_request", "earn.queued_withdraw_cancel"],
    ],
    ["plume", "EARN_PLUME_SPONSORSHIP_ENABLED", ["earn.deposit", "earn.withdraw"]],
    [
      "veda",
      "EARN_VEDA_SPONSORSHIP_ENABLED",
      [
        "earn.deposit",
        "earn.withdraw",
        "earn.queued_withdraw_request",
        "earn.queued_withdraw_cancel",
      ],
    ],
  ] as const)("sponsors %s on mainnet only behind %s", (provider, flag, movements) => {
    const all = [
      "earn.deposit",
      "earn.withdraw",
      "earn.queued_withdraw_request",
      "earn.queued_withdraw_cancel",
    ] as const;
    const scope = { ...mainnet, provider } as const;
    for (const movement of all) {
      expect(isEarnVaultSponsorshipEnabled(env, { ...scope, movement })).toBe(false);
      expect(
        isEarnVaultSponsorshipEnabled({ ...env, [flag]: "true" }, { ...scope, movement })
      ).toBe(new Set<string>(movements).has(movement));
    }
    expect(
      isEarnVaultSponsorshipEnabled({ ...env, [flag]: "true" }, { ...scope, swapLeg: true })
    ).toBe(false);
  });

  it("keeps the cluster, provider, movement and master limits with all opt-ins", () => {
    const flags = {
      ...env,
      EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: "true",
      EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: "true",
      EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: "true",
    };
    const swap = { ...mainnet, provider: "jupiter_lend", swapLeg: true } as const;
    expect(
      isEarnVaultSponsorshipEnabled({ ...flags, EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "false" }, swap)
    ).toBe(false);
    expect(isEarnVaultSponsorshipEnabled({ ...flags, KORA_MAINNET_URL: "" }, swap)).toBe(false);
    expect(isEarnVaultSponsorshipEnabled(flags, { ...swap, cluster: "devnet" })).toBe(false);
    expect(isEarnVaultSponsorshipEnabled(flags, { ...swap, provider: "veda" })).toBe(false);
    expect(isEarnVaultSponsorshipEnabled(flags, { ...swap, movement: "earn.withdraw" })).toBe(true);
    expect(
      isEarnVaultSponsorshipEnabled(flags, { ...swap, movement: "earn.queued_withdraw_request" })
    ).toBe(false);
  });

  it("uses the devnet flag and endpoint independently of the mainnet window", () => {
    const devnet = {
      ...mainnet,
      cluster: "devnet",
      provider: "veda",
    } as const;
    expect(isEarnVaultSponsorshipEnabled(env, devnet)).toBe(true);
    expect(isEarnVaultSponsorshipEnabled(env, { ...devnet, swapLeg: true })).toBe(false);
    expect(isEarnVaultSponsorshipEnabled({ ...env, KORA_DEVNET_URL: undefined }, devnet)).toBe(
      false
    );
  });
});

describe("release channels", () => {
  it.each([undefined, "", "  "])("refuses a missing SDP_RELEASE_CHANNEL (%j)", (value) => {
    expect(() => resolveSdpReleaseChannel(value)).toThrow(/SDP_RELEASE_CHANNEL is required/);
  });

  it("refuses an unknown release channel instead of running every module", () => {
    expect(() => resolveSdpReleaseChannel("mainnet")).toThrow(/SDP_RELEASE_CHANNEL must be one of/);
  });

  it("requires a release channel at boot whatever ENVIRONMENT says", () => {
    expect(() => assertSdpReleaseChannelConfigured({})).toThrow(/SDP_RELEASE_CHANNEL is required/);
    expect(() =>
      assertSdpReleaseChannelConfigured({ SDP_RELEASE_CHANNEL: "stable" })
    ).not.toThrow();
  });

  // Pinned on purpose: changing what a release channel ships must show up in review
  // as an edit to this table, not only to the manifest.
  it("pins each release channel's modules", () => {
    expect(SDP_RELEASE_CHANNELS).toEqual({
      experimental: [
        "custody",
        "payments",
        "recurring_payments",
        "subscriptions",
        "ramps",
        "issuance",
        "markets",
        "earn",
        "dvp",
      ],
      beta: ["custody", "payments", "recurring_payments", "subscriptions", "markets", "earn"],
      stable: ["custody", "payments", "recurring_payments"],
    });
  });

  it("pins each custody (provider, mode) pair's stage", () => {
    expect(SDP_MANAGED_CUSTODY_PROVIDER_MATURITY).toEqual({
      local: "beta",
      fireblocks: "beta",
      privy: "stable",
      coinbase_cdp: "beta",
      para: "beta",
      turnkey: "beta",
      dfns: "beta",
      ibm_haven: "beta",
      utila: "beta",
    });
    expect(SDP_BYOK_CUSTODY_PROVIDER_MATURITY).toEqual({
      privy: "stable",
      fireblocks: "beta",
    });
  });

  it.each(SDP_RELEASE_CHANNEL_NAMES)("gates Fireblocks custody modes on %s", (channel) => {
    expect(isCustodyProviderInReleaseChannel(channel, "fireblocks", "byok")).toBe(
      channel !== "stable"
    );
    expect(isCustodyProviderInReleaseChannel(channel, "fireblocks", "managed")).toBe(
      channel !== "stable"
    );
  });

  it.each(SDP_RELEASE_CHANNEL_NAMES)(
    "runs custody on %s because a custody provider is staged there",
    (releaseChannel) => {
      expect(isModuleInReleaseChannel(releaseChannel, "custody", SDP_RAMP_PROVIDER_MATURITY)).toBe(
        true
      );
    }
  );

  it("runs ramps only where at least one ramp provider is in the release channel", () => {
    const stripeInBeta: SdpRampProviderMaturity = {
      moonpay: "experimental",
      stripe: "beta",
    };
    expect(isModuleInReleaseChannel("beta", "ramps", stripeInBeta)).toBe(true);
    expect(isModuleInReleaseChannel("stable", "ramps", stripeInBeta)).toBe(false);
    expect(isRampProviderInReleaseChannel("beta", "stripe", stripeInBeta)).toBe(true);
    expect(isRampProviderInReleaseChannel("beta", "moonpay", stripeInBeta)).toBe(false);
  });
});

describe("isEarnPayoutSwapConfigured", () => {
  it("needs both the rollout switch and the Jupiter key", () => {
    expect(isEarnPayoutSwapConfigured({})).toBe(false);
    expect(isEarnPayoutSwapConfigured({ EARN_PAYOUT_SWAP_ENABLED: "true" })).toBe(false);
    expect(isEarnPayoutSwapConfigured({ JUPITER_SWAP_API_KEY: "key" })).toBe(false);
    expect(
      isEarnPayoutSwapConfigured({ EARN_PAYOUT_SWAP_ENABLED: "true", JUPITER_SWAP_API_KEY: " " })
    ).toBe(false);
    expect(
      isEarnPayoutSwapConfigured({ EARN_PAYOUT_SWAP_ENABLED: "true", JUPITER_SWAP_API_KEY: "key" })
    ).toBe(true);
  });
});
