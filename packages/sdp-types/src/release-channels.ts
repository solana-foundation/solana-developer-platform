/**
 * SDP release channels: which product modules a deployment can run at all.
 *
 * A release channel is a ceiling, not a rollout. A module outside the deployment's
 * release channel is off everywhere (API, background jobs, dashboard) whatever its
 * feature flag says; a module inside it behaves exactly as its flags decide.
 * Bringing a module back is a reviewed change to this file, never an env var.
 *
 * `SDP_RELEASE_CHANNEL` selects the release channel. It is required: a missing value
 * fails at boot rather than running every module.
 */

import { z } from "zod";
import {
  BYOK_CUSTODY_PROVIDERS,
  type ByokCustodyProvider,
  CUSTODY_PROVIDERS,
  type CustodyMode,
  type CustodyProvider,
  type CustodyWalletPurpose,
  isByokCustodyProvider,
} from "./custody";
import { RAMP_PROVIDERS, type RampProviderId } from "./provider-access";
import {
  isModuleInPrivatePreviewGate,
  isModuleInReleaseChannelGate,
  isModuleOpenToOrganizationGate,
} from "./release-channel-gate";

export const SDP_MODULES = [
  "custody",
  "payments",
  "recurring_payments",
  "subscriptions",
  "ramps",
  "issuance",
  "markets",
  "earn",
  "dvp",
] as const;

export type SdpModule = (typeof SDP_MODULES)[number];

/** Ordered from least to most mature. */
export const SDP_RELEASE_CHANNEL_NAMES = ["experimental", "beta", "stable"] as const;

export type SdpReleaseChannel = (typeof SDP_RELEASE_CHANNEL_NAMES)[number];

/**
 * Each module's maturity. A release channel runs every module at or above its
 * own level, so each channel contains the more mature ones by construction.
 * Promoting a module is a one-line change here.
 *
 * Three modules have no maturity of their own:
 * - Custody is in a release channel when at least one (provider, custody mode)
 *   pair is (`SDP_MANAGED_CUSTODY_PROVIDER_MATURITY`, `SDP_BYOK_CUSTODY_PROVIDER_MATURITY`),
 *   so pairs launch one at a time.
 * - Ramps is in a release channel when at least one ramp provider is
 *   (`SDP_RAMP_PROVIDER_MATURITY`), so providers launch one at a time.
 * - Markets is in a release channel when Earn or DvP is, so promoting one
 *   sub-module always takes effect.
 */
export const SDP_MODULE_MATURITY = {
  payments: "stable",
  recurring_payments: "stable",
  subscriptions: "experimental",
  issuance: "experimental",
  earn: "beta",
  dvp: "experimental",
} as const satisfies Record<Exclude<SdpModule, "custody" | "ramps" | "markets">, SdpReleaseChannel>;

/**
 * Each custody provider's maturity, per custody mode. Promoting a (provider, mode)
 * pair is a one-line change here.
 */
export const SDP_MANAGED_CUSTODY_PROVIDER_MATURITY = {
  local: "beta",
  fireblocks: "beta",
  privy: "stable",
  coinbase_cdp: "beta",
  para: "beta",
  turnkey: "beta",
  dfns: "beta",
  ibm_haven: "beta",
  utila: "beta",
} as const satisfies Record<CustodyProvider, SdpReleaseChannel>;

export const SDP_BYOK_CUSTODY_PROVIDER_MATURITY = {
  privy: "stable",
  fireblocks: "beta",
} as const satisfies Record<ByokCustodyProvider, SdpReleaseChannel>;

export type SdpRampProviderMaturity = Record<RampProviderId, SdpReleaseChannel>;

/** Each ramp provider's maturity. Promoting a provider is a one-line change here. */
export const SDP_RAMP_PROVIDER_MATURITY = {
  moonpay: "experimental",
  stripe: "experimental",
} as const satisfies SdpRampProviderMaturity;

const sdpReleaseChannelSchema = z.enum(SDP_RELEASE_CHANNEL_NAMES);

/**
 * Resolves `SDP_RELEASE_CHANNEL`. Throws when it is missing or unknown, so a forgotten
 * variable or a typo fails at boot instead of silently running every module.
 */
export function resolveSdpReleaseChannel(value: string | undefined): SdpReleaseChannel {
  const name = value?.trim();
  if (!name) {
    throw new Error(
      `SDP_RELEASE_CHANNEL is required (one of ${SDP_RELEASE_CHANNEL_NAMES.join(", ")})`
    );
  }
  const parsed = sdpReleaseChannelSchema.safeParse(name);
  if (!parsed.success) {
    throw new Error(
      `SDP_RELEASE_CHANNEL must be one of ${SDP_RELEASE_CHANNEL_NAMES.join(", ")}; got "${name}"`
    );
  }
  return parsed.data;
}

function maturity(releaseChannel: SdpReleaseChannel): number {
  return SDP_RELEASE_CHANNEL_NAMES.indexOf(releaseChannel);
}

function isMaturityInReleaseChannel(level: SdpReleaseChannel, releaseChannel: SdpReleaseChannel) {
  return maturity(level) >= maturity(releaseChannel);
}

/**
 * @param rampProviderMaturity - `SDP_RAMP_PROVIDER_MATURITY`; tests pass their own table.
 */
export function isRampProviderInReleaseChannel(
  releaseChannel: SdpReleaseChannel,
  provider: RampProviderId,
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  return isMaturityInReleaseChannel(rampProviderMaturity[provider], releaseChannel);
}

/**
 * Whether the release channel offers custody `provider` in `mode`, from
 * `SDP_MANAGED_CUSTODY_PROVIDER_MATURITY` and `SDP_BYOK_CUSTODY_PROVIDER_MATURITY`.
 * A `byok` pair whose provider has no BYOK runtime is in no channel.
 *
 * @param releaseChannel - The deployment's release channel.
 * @param provider - The custody provider.
 * @param mode - The custody mode the provider is used in.
 * @returns True when the pair's maturity is at or above the release channel.
 */
export function isCustodyProviderInReleaseChannel(
  releaseChannel: SdpReleaseChannel,
  provider: CustodyProvider,
  mode: CustodyMode
): boolean {
  switch (mode) {
    case "managed":
      return isMaturityInReleaseChannel(
        SDP_MANAGED_CUSTODY_PROVIDER_MATURITY[provider],
        releaseChannel
      );
    case "byok":
      return (
        isByokCustodyProvider(provider) &&
        isMaturityInReleaseChannel(SDP_BYOK_CUSTODY_PROVIDER_MATURITY[provider], releaseChannel)
      );
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unknown custody mode: ${String(exhaustive)}`);
    }
  }
}

/**
 * Custody providers no public surface names. Local signing runs only in a
 * local deployment (the API refuses it in every managed one), and the
 * public OpenAPI document, docs and playground describe the managed API.
 */
const UNPUBLISHED_CUSTODY_PROVIDERS: ReadonlySet<CustodyProvider> = new Set(["local"]);

/**
 * Whether a release channel's public surfaces (OpenAPI document, docs,
 * playground) may name custody `provider`: the channel offers it in either
 * custody mode, and it is not unpublished.
 *
 * @param releaseChannel - The surface's release channel.
 * @param provider - The custody provider.
 * @returns True when the channel offers the provider and it is publishable.
 */
export function isCustodyProviderPublished(
  releaseChannel: SdpReleaseChannel,
  provider: CustodyProvider
): boolean {
  if (UNPUBLISHED_CUSTODY_PROVIDERS.has(provider)) return false;
  return (
    isCustodyProviderInReleaseChannel(releaseChannel, provider, "managed") ||
    isCustodyProviderInReleaseChannel(releaseChannel, provider, "byok")
  );
}

/**
 * Whether the custody/Ramps provider aggregation puts the aggregate module in a
 * release channel: a module with no maturity of its own runs when at least one
 * of its providers does. The verified core in `./release-channel-gate` routes
 * `"custody"` and `"ramps"` here.
 */
function isAggregateModuleInReleaseChannel(
  releaseChannel: SdpReleaseChannel,
  module: "custody" | "ramps",
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  if (module === "custody") {
    return (
      CUSTODY_PROVIDERS.some((provider) =>
        isCustodyProviderInReleaseChannel(releaseChannel, provider, "managed")
      ) ||
      BYOK_CUSTODY_PROVIDERS.some((provider) =>
        isCustodyProviderInReleaseChannel(releaseChannel, provider, "byok")
      )
    );
  }
  return RAMP_PROVIDERS.some((provider) =>
    isRampProviderInReleaseChannel(releaseChannel, provider, rampProviderMaturity)
  );
}

/** The provider aggregation the verified gate core consults for `"custody"` and `"ramps"`. */
function aggregateInChannel(
  releaseChannel: SdpReleaseChannel,
  rampProviderMaturity: SdpRampProviderMaturity
): (module: string) => boolean {
  return (module: string) =>
    isAggregateModuleInReleaseChannel(
      releaseChannel,
      module as "custody" | "ramps",
      rampProviderMaturity
    );
}

/**
 * @param rampProviderMaturity - `SDP_RAMP_PROVIDER_MATURITY`; tests pass their own table.
 *
 * The verified implementation lives in `./release-channel-gate`
 * (`isModuleInReleaseChannelGate`); this passes it the real tables.
 */
export function isModuleInReleaseChannel(
  releaseChannel: SdpReleaseChannel,
  module: SdpModule,
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  return isModuleInReleaseChannelGate(
    SDP_MODULE_MATURITY,
    SDP_RELEASE_CHANNEL_NAMES,
    aggregateInChannel(releaseChannel, rampProviderMaturity),
    releaseChannel,
    module
  );
}

/**
 * The modules an organization's private preview may name: those with a maturity of their own.
 * Custody, Ramps and Markets follow their providers or sub-modules, so a preview never names them.
 */
export type SdpPreviewableModule = keyof typeof SDP_MODULE_MATURITY;

export function isSdpPreviewableModule(value: string): value is SdpPreviewableModule {
  return Object.hasOwn(SDP_MODULE_MATURITY, value);
}

export const SDP_PREVIEWABLE_MODULES: readonly SdpPreviewableModule[] =
  SDP_MODULES.filter(isSdpPreviewableModule);

/**
 * Whether `releaseChannel` serves `module` as a private preview: a `beta` module on a `stable`
 * deployment, open only to organizations an operator allowlisted (ADR 0005, "Private preview").
 * A preview never reaches an `experimental` module, and never applies on a `beta` or
 * `experimental` deployment, where the module already runs for everyone. Markets is in preview
 * when Earn or DvP is.
 *
 * The verified implementation lives in `./release-channel-gate`
 * (`isModuleInPrivatePreviewGate`); this passes it the real table.
 *
 * @param releaseChannel - The deployment's release channel.
 * @param module - The module.
 * @returns True when the deployment serves the module to allowlisted organizations only.
 */
export function isModuleInPrivatePreview(
  releaseChannel: SdpReleaseChannel,
  module: SdpModule
): boolean {
  return isModuleInPrivatePreviewGate(SDP_MODULE_MATURITY, releaseChannel, module);
}

/**
 * Whether an organization may use `module` on a deployment: the release channel runs it for
 * everyone, or it is in private preview there and `previewModules` (the organization's
 * allowlist, from authentication) names it. No allowlist grants nothing, so a request no
 * organization authenticated is never admitted to a preview.
 *
 * The verified implementation lives in `./release-channel-gate`
 * (`isModuleOpenToOrganizationGate`); this passes it the real tables.
 *
 * @param releaseChannel - The deployment's release channel.
 * @param module - The module.
 * @param previewModules - The organization's private preview allowlist, or undefined.
 * @param rampProviderMaturity - `SDP_RAMP_PROVIDER_MATURITY`; tests pass their own table.
 * @returns True when the organization may use the module.
 */
export function isModuleOpenToOrganization(
  releaseChannel: SdpReleaseChannel,
  module: SdpModule,
  previewModules: readonly SdpPreviewableModule[] | undefined,
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  return isModuleOpenToOrganizationGate(
    SDP_MODULE_MATURITY,
    SDP_RELEASE_CHANNEL_NAMES,
    aggregateInChannel(releaseChannel, rampProviderMaturity),
    releaseChannel,
    module,
    previewModules
  );
}

function modulesInReleaseChannel(releaseChannel: SdpReleaseChannel): readonly SdpModule[] {
  return SDP_MODULES.filter((module) =>
    isModuleInReleaseChannel(releaseChannel, module, SDP_RAMP_PROVIDER_MATURITY)
  );
}

/** Each release channel's modules, derived from the module and provider maturity. */
export const SDP_RELEASE_CHANNELS = {
  experimental: modulesInReleaseChannel("experimental"),
  beta: modulesInReleaseChannel("beta"),
  stable: modulesInReleaseChannel("stable"),
} as const satisfies Record<SdpReleaseChannel, readonly SdpModule[]>;

/**
 * The module each wallet purpose serves. A `core` purpose runs in every release channel; any
 * other runs only where its module does, so elsewhere the public OpenAPI document drops it and
 * the dashboard does not offer it. The `Record` type makes a new purpose fail to compile until
 * it is classified here.
 */
export const WALLET_PURPOSE_OWNERS = {
  root: "core",
  mint_authority: "issuance",
  freeze_authority: "issuance",
  fee_payer: "core",
  transfer: "core",
  dvp_settlement_authority: "dvp",
} as const satisfies Record<CustodyWalletPurpose, SdpModule | "core">;
