import type { RampProviderId } from "@sdp/types/provider-access";
import {
  isRampProviderInReleaseChannel,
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
  /** The Clerk organization the session is in. */
  organization?: {
    id: string;
  };
};

/**
 * What a targeting rule can match for a session. The organization comes from Clerk's own claims,
 * so a rule on it holds for a session whose token carries no `email`.
 *
 * @returns The entities the session resolves to.
 */
export function sessionFlagEntities(session: {
  email: string | null;
  organizationId: string | null;
}): DashboardFlagEntities {
  return {
    ...(session.email ? { user: { email: session.email } } : {}),
    ...(session.organizationId ? { organization: { id: session.organizationId } } : {}),
  };
}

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
}

/**
 * Declares every dashboard flag. Modules have none: the release channel and the organization's
 * private preview allowlist alone decide them (`./modules.ts`). Ramp provider flags are capped by
 * each provider's own stage; the rest are uncapped. `index.ts` calls this once with the real
 * dependencies; tests inject their own.
 */
export function defineDashboardFlags({
  releaseChannel,
  rampProviderMaturity,
  vercel,
  identify,
}: DashboardFlagDependencies) {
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

  const termsAcceptanceGate = flag<boolean, DashboardFlagEntities>({
    key: "terms-acceptance-gate",
    adapter: vercel(),
    identify,
    defaultValue: flagDefault("SDP_FLAG_TERMS_ACCEPTANCE_GATE", false),
    description:
      "Hold the dashboard behind the current Terms of Use until an admin accepts them for the organization. Keep the rule that turns it off for the canary organization (docs/ops/terms-of-use.md).",
    options: [
      { value: false, label: "Not enforced" },
      { value: true, label: "Acceptance required" },
    ],
  });

  const rampProviderMoonpay = rampProviderFlag("moonpay", "MoonPay");
  const rampProviderStripe = rampProviderFlag("stripe", "Stripe");

  return {
    homepageOpenSignup,
    sandboxOnBeta,
    betaLabel,
    termsAcceptanceGate,
    rampProviderMoonpay,
    rampProviderStripe,
  };
}
