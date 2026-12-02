import type { RampProviderId } from "@sdp/types/provider-access";
import {
  isModuleInPrivatePreview,
  isModuleInReleaseChannel,
  isModuleOpenToOrganization,
  isRampProviderInReleaseChannel,
  type SdpModule,
  type SdpPreviewableModule,
  type SdpRampProviderMaturity,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import type { Adapter, Identify } from "flags";
import { flag } from "flags/next";
import { capAdapterToReleaseChannel } from "./release-channel";

export type DashboardFlagEntities = {
  user?: {
    email: string;
  };
};

/** Reads a flag's non-Vercel default from an optional env var override; the dashboard wins on Vercel deploys. Mirrors sdp-api's isTruthyFlag vocabulary so shared vars parse identically on both sides. */
function flagDefault(envVar: string, fallback: boolean): boolean {
  const value = process.env[envVar]?.trim().toLowerCase();
  if (value === undefined || value === "") {
    return fallback;
  }
  if (["1", "true", "yes", "on"].includes(value)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(value)) {
    return false;
  }
  throw new Error(`${envVar} must be a boolean value like "true" or "false", got "${value}"`);
}

export interface DashboardFlagDependencies {
  /** Reads the deployment's release channel, which caps every module and ramp provider flag. Called per decision. */
  releaseChannel: () => SdpReleaseChannel;
  /** Each ramp provider's stage (`SDP_RAMP_PROVIDER_MATURITY` in the app). */
  rampProviderMaturity: SdpRampProviderMaturity;
  /** Creates the adapter that decides a flag inside the release channel (Vercel in the app). */
  vercel: () => Adapter<boolean, DashboardFlagEntities>;
  /** Resolves the entities targeting rules match against. */
  identify: Identify<DashboardFlagEntities>;
  /**
   * The signed-in organization's private preview allowlist, as the API reports it (ADR 0005).
   * Read only for a module that is a private preview on this deployment; empty when unknown.
   */
  previewModules: () => Promise<readonly SdpPreviewableModule[]>;
}

/**
 * Declares every dashboard flag. Module flags are capped at the release channel by their
 * module's stage, ramp provider flags by each provider's own stage; the rest are uncapped.
 * `index.ts` calls this once with the real dependencies; tests inject their own.
 */
export function defineDashboardFlags({
  releaseChannel,
  rampProviderMaturity,
  vercel,
  identify,
  previewModules,
}: DashboardFlagDependencies) {
  /**
   * The module's release channel cap: in channel for everyone; a private preview only for an
   * organization whose allowlist names it, asked of the API just for that case.
   */
  async function isModuleOpen(module: Exclude<SdpModule, "ramps">): Promise<boolean> {
    const channel = releaseChannel();
    if (isModuleInReleaseChannel(channel, module, rampProviderMaturity)) return true;
    if (!isModuleInPrivatePreview(channel, module)) return false;
    return isModuleOpenToOrganization(
      channel,
      module,
      await previewModules(),
      rampProviderMaturity
    );
  }

  function moduleAdapter(module: Exclude<SdpModule, "ramps">) {
    return capAdapterToReleaseChannel(() => isModuleOpen(module), vercel());
  }

  function rampProviderAdapter(provider: RampProviderId) {
    return capAdapterToReleaseChannel(
      () => isRampProviderInReleaseChannel(releaseChannel(), provider, rampProviderMaturity),
      vercel()
    );
  }

  /**
   * Creates a Vercel flag for one ramp provider.
   *
   * @param provider - The ramp provider identifier.
   * @param title - The provider's display title.
   * @returns The provider feature flag definition.
   */
  function rampProviderFlag(provider: RampProviderId, title: string) {
    return flag<boolean, DashboardFlagEntities>({
      key: `ramp-provider-${provider}`,
      adapter: rampProviderAdapter(provider),
      identify,
      defaultValue: flagDefault(`RAMP_PROVIDER_${provider.toUpperCase()}_ENABLED`, true),
      description: `Show ${title} as a selectable provider in the onramp and offramp wizards.`,
      options: [
        { value: false, label: "Hidden" },
        { value: true, label: "Enabled" },
      ],
    });
  }

  const homepageOpenSignup = flag<boolean, DashboardFlagEntities>({
    key: "homepage-open-signup",
    adapter: vercel(),
    identify,
    defaultValue: flagDefault(
      "SDP_FLAG_HOMEPAGE_OPEN_SIGNUP",
      process.env.VERCEL_ENV !== "production"
    ),
    description: "Show self-serve signup and contact CTAs instead of the homepage waitlist CTA.",
    options: [
      { value: false, label: "Waitlist" },
      { value: true, label: "Open signup" },
    ],
  });

  const sandboxOnBeta = flag<boolean, DashboardFlagEntities>({
    key: "sandbox-on-beta",
    adapter: vercel(),
    identify,
    defaultValue: flagDefault("SDP_FLAG_SANDBOX_ON_BETA", false),
    description:
      "Link to the hosted sandbox (platform-devnet) from the homepage, sign-in, the workspace switcher and the mainnet request page. Turn on where the deployment serves mainnet only.",
    options: [
      { value: false, label: "No sandbox link" },
      { value: true, label: "Link to the sandbox" },
    ],
  });

  const betaLabel = flag<boolean, DashboardFlagEntities>({
    key: "beta-label",
    adapter: vercel(),
    identify,
    defaultValue: flagDefault("SDP_FLAG_BETA_LABEL", false),
    description:
      "Show a Devnet badge beside the product name on the homepage and the sign-in, sign-up, terms and mainnet request pages. Turn on for the hosted Devnet sandbox (platform-devnet).",
    options: [
      { value: false, label: "No badge" },
      { value: true, label: "Devnet badge" },
    ],
  });

  const issuance = flag<boolean, DashboardFlagEntities>({
    key: "issuance",
    adapter: moduleAdapter("issuance"),
    identify,
    defaultValue: flagDefault("ISSUANCE_ENABLED", false),
    description:
      "Show the Issuance module. Off hides every Issuance surface at once, whatever the Asset Profiles flag says.",
    options: [
      { value: false, label: "Hidden" },
      { value: true, label: "Enabled" },
    ],
  });

  const assetProfiles = flag<boolean, DashboardFlagEntities>({
    key: "asset-profiles",
    adapter: moduleAdapter("issuance"),
    identify,
    defaultValue: flagDefault("SDP_FLAG_ASSET_PROFILES", true),
    description:
      "Show the Asset Profiles issuance wizard and per-token asset management workspace. Requires the Issuance module flag.",
    options: [
      { value: false, label: "Legacy issuance" },
      { value: true, label: "Asset Profiles" },
    ],
  });

  const privateChannels = flag<boolean, DashboardFlagEntities>({
    key: "private-channels",
    adapter: moduleAdapter("private_channels"),
    identify,
    defaultValue: flagDefault("PRIVATE_CHANNELS_ENABLED", false),
    description:
      "Show the Private Channels payments workspace (instance, channels, members, deposits, transfers, withdrawals).",
    options: [
      { value: false, label: "Hidden" },
      { value: true, label: "Enabled" },
    ],
  });

  const heliusRings = flag<boolean, DashboardFlagEntities>({
    key: "helius-rings",
    adapter: moduleAdapter("helius_rings"),
    identify,
    defaultValue: flagDefault("HELIUS_RINGS_ENABLED", false),
    description:
      "Show the Helius Rings devnet workspace (shielded wallets, private transfers, zones, timelocks).",
    options: [
      { value: false, label: "Hidden" },
      { value: true, label: "Enabled" },
    ],
  });

  const markets = flag<boolean, DashboardFlagEntities>({
    key: "markets",
    adapter: moduleAdapter("markets"),
    identify,
    defaultValue: true,
    description:
      "Show the Markets module — Earn today, further market workspaces later. Off hides every Markets surface at once, whatever the sub-module flags say.",
    options: [
      { value: false, label: "Hidden" },
      { value: true, label: "Enabled" },
    ],
  });

  const dvp = flag<boolean, DashboardFlagEntities>({
    key: "dvp",
    adapter: moduleAdapter("dvp"),
    identify,
    defaultValue: true,
    description:
      "Show the DvP workspace (atomic delivery-versus-payment trades). A sub-module of Markets, so it also requires the markets flag. The swap program is deployed on devnet only, so the API answers 403 everywhere else regardless of this flag.",
    options: [
      { value: false, label: "Hidden" },
      { value: true, label: "Enabled" },
    ],
  });

  const earn = flag<boolean, DashboardFlagEntities>({
    key: "earn",
    adapter: moduleAdapter("earn"),
    identify,
    defaultValue: true,
    description:
      "Show the Earn workspace (strategy catalogue, deposits, withdrawals). A sub-module of Markets, so it also requires the markets flag.",
    options: [
      { value: false, label: "Hidden" },
      { value: true, label: "Enabled" },
    ],
  });

  const rampProviderMoonpay = rampProviderFlag("moonpay", "MoonPay");
  const rampProviderStripe = rampProviderFlag("stripe", "Stripe");

  return {
    homepageOpenSignup,
    sandboxOnBeta,
    betaLabel,
    issuance,
    assetProfiles,
    privateChannels,
    heliusRings,
    markets,
    dvp,
    earn,
    rampProviderMoonpay,
    rampProviderStripe,
  };
}
