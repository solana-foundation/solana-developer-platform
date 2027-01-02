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

// Model note: the verifier models `SdpPreviewableModule` as `SdpModule` (a superset), so the
// allowlist membership and preview proofs hold for every module id, not just previewable ones.
//@ declare-type SdpPreviewableModule = SdpModule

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
 *
 * The table is pinned to `PREVIEWABLE_MODULE_KEYS` in both directions (see below),
 * so the preview key list cannot drift from the maturity table it mirrors.
 */
export const SDP_MODULE_MATURITY = {
  payments: "stable",
  recurring_payments: "stable",
  subscriptions: "experimental",
  issuance: "experimental",
  earn: "beta",
  dvp: "experimental",
} as const satisfies Record<SdpPreviewableModule, SdpReleaseChannel> &
  Record<Exclude<SdpModule, "custody" | "ramps" | "markets">, SdpReleaseChannel>;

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
  //@ verify
  //@ ensures 0 <= \result && \result < SDP_RELEASE_CHANNEL_NAMES.length
  // The channel's position in `SDP_RELEASE_CHANNEL_NAMES` (least to most mature). Spelled as a
  // match so the verifier can compute it; a test pins the ranking to the array's order.
  return releaseChannel === "experimental" ? 0 : releaseChannel === "beta" ? 1 : 2;
}

function isMaturityInReleaseChannel(level: SdpReleaseChannel, releaseChannel: SdpReleaseChannel) {
  //@ verify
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
 * Whether the release channel serves `module` to every organization, derived from the module
 * and provider maturity tables.
 *
 * Opaque to the verifier (`//@ extern`): the custody and ramp branches walk provider id lists
 * that only exist as string tuples in the model. The gate invariant below is stated relative
 * to this function, so the proof covers exactly the admission the gate adds beyond the
 * channel's own surface; the surface itself is covered by the release-channel leak-scan tests.
 * The `ensures` restates the function's own `markets` branch (it returns the disjunction of
 * its `earn` and `dvp` answers), which the gate's `markets` recursion needs.
 *
 * @param rampProviderMaturity - `SDP_RAMP_PROVIDER_MATURITY`; tests pass their own table.
 */
//@ extern
export function isModuleInReleaseChannel(
  releaseChannel: SdpReleaseChannel,
  module: SdpModule,
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  //@ ensures module === "markets" ==> (\result <==> (isModuleInReleaseChannel(releaseChannel, "earn", rampProviderMaturity) || isModuleInReleaseChannel(releaseChannel, "dvp", rampProviderMaturity)))
  //@ decreases module === "markets" ? 1 : 0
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
  if (module === "ramps") {
    return RAMP_PROVIDERS.some((provider) =>
      isRampProviderInReleaseChannel(releaseChannel, provider, rampProviderMaturity)
    );
  }
  if (module === "markets") {
    return (
      isModuleInReleaseChannel(releaseChannel, "earn", rampProviderMaturity) ||
      isModuleInReleaseChannel(releaseChannel, "dvp", rampProviderMaturity)
    );
  }
  return isMaturityInReleaseChannel(SDP_MODULE_MATURITY[module], releaseChannel);
}

/**
 * Every module with a maturity of its own: the keys of `SDP_MODULE_MATURITY`, spelled out
 * so membership is decidable without reflection (`Object.hasOwn`). `SDP_MODULE_MATURITY`'s
 * `satisfies` clause pins the table to this list in both directions — a module missing from
 * the list or the table fails to compile — so the list cannot drift from the table.
 */
export const PREVIEWABLE_MODULE_KEYS = [
  "payments",
  "recurring_payments",
  "subscriptions",
  "issuance",
  "earn",
  "dvp",
] as const;

/**
 * The modules an organization's private preview may name: those with a maturity of their own.
 * Custody, Ramps and Markets follow their providers or sub-modules, so a preview never names them.
 */
export type SdpPreviewableModule = (typeof PREVIEWABLE_MODULE_KEYS)[number];

/**
 * Reads a module's maturity from `SDP_MODULE_MATURITY`. Named (instead of indexing the table
 * inline) because the verifier's model cannot represent object-literal tables; marked
 * `//@ extern` so the preview proofs treat the maturity reading as an opaque, deterministic
 * lookup. The pin test `apps/sdp-api/src/lib/release-channels-gate.test.ts` proves this
 * function and the table agree.
 */
//@ extern
function moduleMaturity(module: SdpPreviewableModule): SdpReleaseChannel {
  return SDP_MODULE_MATURITY[module];
}

export function isSdpPreviewableModule(value: string): value is SdpPreviewableModule {
  //@ verify
  return (PREVIEWABLE_MODULE_KEYS as readonly string[]).includes(value);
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
 * @param releaseChannel - The deployment's release channel.
 * @param module - The module.
 * @returns True when the deployment serves the module to allowlisted organizations only.
 */
export function isModuleInPrivatePreview(
  releaseChannel: SdpReleaseChannel,
  module: SdpModule
): boolean {
  //@ verify
  //@ decreases module === "markets" ? 1 : 0
  //@ ensures \result ==> releaseChannel === "stable"
  if (releaseChannel !== "stable") return false;
  if (module === "markets") {
    return (
      isModuleInPrivatePreview(releaseChannel, "earn") ||
      isModuleInPrivatePreview(releaseChannel, "dvp")
    );
  }
  // Equivalent to `isSdpPreviewableModule(module) && moduleMaturity(module) === "beta"`:
  // the cases are exactly `PREVIEWABLE_MODULE_KEYS` (pinned by the test in
  // `apps/sdp-api/src/lib/release-channels-gate.test.ts`), spelled as a match so the
  // verifier can case on the module.
  switch (module) {
    case "payments":
    case "recurring_payments":
    case "subscriptions":
    case "issuance":
    case "earn":
    case "dvp":
      return moduleMaturity(module) === "beta";
    default:
      return false;
  }
}

/**
 * Whether an organization may use `module` on a deployment: the release channel runs it for
 * everyone, or it is in private preview there and `previewModules` (the organization's
 * allowlist, from authentication) names it. No allowlist grants nothing, so a request no
 * organization authenticated is never admitted to a preview.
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
  //@ verify
  //@ contract Admits an organization to a module only when the release channel serves it to
  //@ contract everyone, or the deployment is stable, the module is in private preview, and the
  //@ contract organization's allowlist names it (for markets: names earn or dvp). An empty or
  //@ contract absent allowlist admits nothing beyond the channel's own surface.
  //@ decreases module === "markets" ? 1 : 0
  //@ ensures \result ==> isModuleInReleaseChannel(releaseChannel, module, rampProviderMaturity) || (previewModules !== undefined && (module === "markets" ? previewModules.includes("earn") || previewModules.includes("dvp") : previewModules.includes(module)))
  //@ ensures (previewModules === undefined || previewModules.length === 0) ==> \result === isModuleInReleaseChannel(releaseChannel, module, rampProviderMaturity)
  //@ ensures \result && !isModuleInReleaseChannel(releaseChannel, module, rampProviderMaturity) ==> releaseChannel === "stable"
  //@ ensures \result && !isModuleInReleaseChannel(releaseChannel, module, rampProviderMaturity) ==> module === "markets" || isModuleInPrivatePreview(releaseChannel, module)
  if (isModuleInReleaseChannel(releaseChannel, module, rampProviderMaturity)) return true;
  if (!previewModules || previewModules.length === 0) return false;
  if (module === "markets") {
    return (
      isModuleOpenToOrganization(releaseChannel, "earn", previewModules, rampProviderMaturity) ||
      isModuleOpenToOrganization(releaseChannel, "dvp", previewModules, rampProviderMaturity)
    );
  }
  // Equivalent to `isModuleInPrivatePreview(releaseChannel, module) && isSdpPreviewableModule(module)
  // && previewModules.includes(module)`: the cases are exactly `PREVIEWABLE_MODULE_KEYS` (pinned
  // by the test in `apps/sdp-api/src/lib/release-channels-gate.test.ts`), and
  // `isModuleInPrivatePreview` is false for every module outside them. Spelled as a match so
  // the verifier can case on the module.
  switch (module) {
    case "payments":
    case "recurring_payments":
    case "subscriptions":
    case "issuance":
    case "earn":
    case "dvp":
      return isModuleInPrivatePreview(releaseChannel, module) && previewModules.includes(module);
    default:
      return false;
  }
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
