import { isEarnProviderId } from "@sdp/earn";
import { RAMP_PROVIDER_CLIENTS } from "@sdp/payments/ramps";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  CUSTODY_MODES,
  CUSTODY_PROVIDERS,
  type CustodyMode,
  type CustodyProvider,
  type CustodySetupRefusalReason,
  isCustodyModeAllowedInEnvironment,
} from "@sdp/types/custody";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import {
  type EarnJurisdictionOverride,
  earnJurisdictionOverrideSchema,
} from "@sdp/types/organization-entitlements";
import {
  normalizeOrganizationTier,
  type OrganizationSettings,
  type OrganizationTier,
} from "@sdp/types/organizations";
import {
  EARN_PROVIDERS,
  type EarnProviderId,
  isRampProviderSurfaced,
  ORGANIZATION_PROVIDER_FAMILIES,
  type OrganizationProviderAvailabilityResponse,
  type OrganizationProviderFamily,
  type OrganizationProviderOverrides,
  PROVIDER_FAMILY_DEFAULT_ENTITLEMENT,
  type ProjectProviderAvailability,
  type ProjectProviderAvailabilityEntry,
  type ProjectProviderRefusalReason,
  type ProviderAvailabilityEntry,
  RAMP_PROVIDERS,
  type RampProviderId,
  resolveOrganizationProviderEntitlements,
} from "@sdp/types/provider-access";
import {
  isModuleOpenToOrganization,
  resolveSdpReleaseChannel,
  SDP_PREVIEWABLE_MODULES,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpPreviewableModule,
  type SdpRampProviderMaturity,
} from "@sdp/types/release-channels";
import type { Context } from "hono";
import { z } from "zod";
import { type DatabaseExecutor, getDb } from "@/db/client";
import { parsePostgresJson } from "@/db/postgres-utils";
import { getAuth, requireProjectId } from "@/lib/auth";
import { AppError, forbidden } from "@/lib/errors";
import {
  isCustodyProviderAvailable,
  isCustodyProviderOffered,
  isRampProviderAvailable,
} from "@/lib/feature-flags";
import { logEvent } from "@/runtime/money-path-events";
import { localCustodyAllowed } from "@/services/adapters/signing/index";
import { isManagedRampConfigured } from "@/services/ramps/runtime";
import type { Env } from "@/types/env";

type OrganizationProviderRow = {
  tier: string;
  settings: string | null;
};

type ClerkOrganizationWithMetadata = {
  id: string;
  private_metadata?: unknown;
  updated_at?: number;
};

type ProviderAvailabilityDefinition = {
  label: string;
  isConfigured: (env: Env, testMode?: boolean) => boolean;
  /**
   * Provider credential keys, including optional catalogue credentials.
   *
   * Declared so the drift guard can assert over the keys that are really read
   * rather than re-deriving them from a naming convention — which would demand
   * a credential for a provider that has none. Absent means the provider needs
   * no configuration (a public API).
   */
  credentialEnvKeys?: readonly (keyof Env)[];
};

type ProviderAvailabilityDefinitions = {
  custody: Record<CustodyProvider, ProviderAvailabilityDefinition>;
  ramps: Record<RampProviderId, ProviderAvailabilityDefinition>;
  earn: Record<EarnProviderId, ProviderAvailabilityDefinition>;
};

type ProviderIdByFamily = {
  custody: CustodyProvider;
  ramps: RampProviderId;
  earn: EarnProviderId;
};

function hasEnv(env: Env, key: keyof Env): boolean {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0;
}

function hasAllEnv(env: Env, keys: readonly (keyof Env)[]): boolean {
  return keys.every((key) => hasEnv(env, key));
}

function isLocalCustodyConfigured(env: Env): boolean {
  return localCustodyAllowed(env) && hasEnv(env, "CUSTODY_PRIVATE_KEY");
}

/**
 * A ramp provider on SDP's managed keys: configured exactly when every key it
 * declares serves the mode, so availability never disagrees with a call or a
 * webhook.
 *
 * @param provider - The ramp provider.
 * @returns Its availability definition.
 */
function managedRampDefinition(provider: RampProviderId): ProviderAvailabilityDefinition {
  return {
    label: RAMP_PROVIDER_CLIENTS[provider].label,
    isConfigured: (env, testMode) =>
      isManagedRampConfigured(env, provider, testMode === false ? "production" : "sandbox"),
  };
}

/**
 * Earn providers SDP reaches with a credential, which is most but not all of
 * them — see `publicApiDefinition` below. Excluding the keyless ones here is
 * what stops `keyPairCredentialDefinition` from requiring Kamino or Veda API
 * keys on `Env`: the template literal below must resolve to a `keyof Env` for
 * every member of this union, so widening it silently demands a credential.
 */
type KeyPairedEarnProviderId = Exclude<
  EarnProviderId,
  "kamino" | "veda" | "jupiter_lend" | "ondo" | "hastra" | "plume"
>;

/**
 * Credentialed earn providers share one shape: `<PREFIX>_API_KEY` for
 * production and `<PREFIX>_SANDBOX_API_KEY` for sandbox. Binding the derived
 * keys to `keyof Env` makes a provider whose keys are missing from env.d.ts a
 * compile error; provider-availability.drift.test.ts guards the projections
 * (turbo.json globalEnv, scripts/secret-keys.mjs) the type system cannot see.
 */
function keyPairCredentialDefinition(
  label: string,
  envPrefix: Uppercase<KeyPairedEarnProviderId>,
  additionalCredentialEnvKeys: readonly (keyof Env)[] = []
): ProviderAvailabilityDefinition {
  const prodKey: keyof Env = `${envPrefix}_API_KEY`;
  const sandboxKey: keyof Env = `${envPrefix}_SANDBOX_API_KEY`;
  return {
    label,
    credentialEnvKeys: [prodKey, sandboxKey, ...additionalCredentialEnvKeys],
    isConfigured: (env, testMode) => {
      const prod = hasEnv(env, prodKey);
      const sandbox = hasEnv(env, sandboxKey);
      if (testMode === true) return sandbox;
      if (testMode === false) return prod;
      return prod || sandbox;
    },
  };
}

/**
 * A provider reached over a PUBLIC API, with nothing to configure.
 *
 * Kamino's public API and Veda's on-chain reads take no credential, so "is it
 * configured" has no meaningful negative answer. They report configured
 * everywhere; cluster-specific deployment registries separately decide whether
 * a real instrument can be catalogued or executed.
 *
 * Deliberately NOT given placeholder provider keys. scripts/secret-keys.mjs is
 * "every env key the SDP API reads" and
 * projects into the local and Docker env files; a declared secret nothing reads
 * is a standing question for whoever next provisions this service.
 *
 * Earn has no per-organization gate either: once the release channel offers
 * Earn and a provider is on the Earn shelf, every organization may deposit with it.
 */
function publicApiDefinition(label: string): ProviderAvailabilityDefinition {
  return { label, isConfigured: () => true };
}

const PROVIDER_AVAILABILITY_DEFINITIONS = {
  custody: {
    local: {
      label: "Local",
      isConfigured: isLocalCustodyConfigured,
    },
    // Safe Proxy holds the deployment's Fireblocks and Privy credentials, and refuses to start
    // without one for a provider the release channel serves.
    fireblocks: {
      label: "Fireblocks",
      isConfigured: () => true,
    },
    privy: {
      label: "Privy",
      isConfigured: () => true,
    },
    coinbase_cdp: {
      label: "Coinbase CDP",
      isConfigured: (env) =>
        hasAllEnv(env, [
          "COINBASE_CDP_API_KEY_ID",
          "COINBASE_CDP_API_KEY_SECRET",
          "COINBASE_CDP_WALLET_SECRET",
        ]),
    },
    para: {
      label: "Para",
      isConfigured: (env) => hasEnv(env, "PARA_API_KEY"),
    },
    turnkey: {
      label: "Turnkey",
      isConfigured: (env) =>
        hasAllEnv(env, [
          "TURNKEY_API_PUBLIC_KEY",
          "TURNKEY_API_PRIVATE_KEY",
          "TURNKEY_ORGANIZATION_ID",
        ]),
    },
    dfns: {
      label: "DFNS",
      isConfigured: (env) =>
        hasAllEnv(env, ["DFNS_AUTH_TOKEN", "DFNS_CREDENTIAL_ID", "DFNS_PRIVATE_KEY"]),
    },
    ibm_haven: {
      label: "IBM Digital Asset Haven",
      isConfigured: (env) =>
        hasAllEnv(env, [
          "IBM_HAVEN_AUTH_TOKEN",
          "IBM_HAVEN_CREDENTIAL_ID",
          "IBM_HAVEN_PRIVATE_KEY",
        ]),
    },
    utila: {
      label: "Utila",
      isConfigured: (env) =>
        hasAllEnv(env, [
          "UTILA_SERVICE_ACCOUNT_EMAIL",
          "UTILA_SERVICE_ACCOUNT_PRIVATE_KEY",
          "UTILA_VAULT_ID",
        ]),
    },
  },
  ramps: {
    moonpay: managedRampDefinition("moonpay"),
    stripe: managedRampDefinition("stripe"),
  },
  earn: {
    // Veda's vaults are read and written on-chain through `@sdp/veda`, so the
    // gate always passes: a vault absent from the selected cluster fails in the
    // SDK call rather than here. `VEDA_API_KEY` is declared but not required;
    // it adds Veda's published mainnet TVL to the catalogue.
    veda: {
      label: "Veda",
      credentialEnvKeys: ["VEDA_API_KEY"],
      isConfigured: () => true,
    },
    upshift: keyPairCredentialDefinition("Upshift", "UPSHIFT"),
    perena: keyPairCredentialDefinition("Perena", "PERENA"),
    kamino: publicApiDefinition("Kamino"),
    jupiter_lend: publicApiDefinition("Jupiter Lend"),
    // No Ondo credential: the catalogue reads the chain and the execution half
    // swaps on the open market. What that execution DOES need is the platform
    // Jupiter swap key (shared with swap-funded deposits), so readiness gates
    // on it here rather than reporting `configured: true` and failing at build
    // time — an entitled organization must not be offered a deposit action the
    // provider cannot honour. One key for both modes: Jupiter has no sandbox
    // tenant, and USDY exists on mainnet only anyway.
    ondo: {
      label: "Ondo",
      credentialEnvKeys: ["JUPITER_SWAP_API_KEY"],
      isConfigured: (env) => hasEnv(env, "JUPITER_SWAP_API_KEY"),
    },
    // Hastra's PRIME mint/stake legs and operator-redemption request are
    // permissionless on-chain, so the provider remains configured without a
    // Jupiter credential. Its optional market exit is admitted separately by
    // EARN_HASTRA_DEX_EXIT_ENABLED plus JUPITER_SWAP_API_KEY; neither may gate
    // deposits or the default par-redemption escape hatch.
    hastra: publicApiDefinition("Hastra / Figure"),
    plume: publicApiDefinition("Plume"),
    // One packed JSON credential per environment (OAuth2 password-grant quad —
    // clientId/clientSecret/username/password); format documented on
    // `EarnRuntimeEnvironment` in @sdp/earn. Configured means "the key is set",
    // not "the JSON parses" — the provider client validates the shape and
    // fails closed with PROVIDER_NOT_CONFIGURED on malformed content.
    wisdomtree: keyPairCredentialDefinition("WisdomTree", "WISDOMTREE", [
      "WISDOMTREE_DATASPAN_API_KEY",
    ]),
  },
} as const satisfies ProviderAvailabilityDefinitions;

/**
 * The credential env keys each Earn provider declares, per provider
 * — the drift guard's source of truth (provider-availability.drift.test.ts).
 *
 * Keyed by provider so the guard can tell "declares no credential" (a keyless
 * provider, named on purpose) from "declares one that does not follow the
 * `<ID>_API_KEY` convention" (Ondo, which gates on the platform Jupiter key).
 * A prefix match would misread the second as the first.
 */
export const EARN_CREDENTIAL_ENV_KEYS_BY_PROVIDER: Readonly<
  Record<EarnProviderId, readonly string[]>
> = Object.fromEntries(
  Object.entries(PROVIDER_AVAILABILITY_DEFINITIONS.earn).map(([provider, definition]) => [
    provider,
    (definition as ProviderAvailabilityDefinition).credentialEnvKeys ?? [],
  ])
) as Record<EarnProviderId, readonly string[]>;

/**
 * Every credential env key an Earn provider declares, flattened —
 * checked against turbo.json globalEnv and scripts/secret-keys.mjs.
 *
 * Derived from the definitions rather than from `EARN_PROVIDERS` by naming
 * convention, so it stays correct for a provider that needs no credential and
 * for any future one whose credential is not a key pair.
 */
export const EARN_CREDENTIAL_ENV_KEYS: readonly string[] = [
  ...new Set(Object.values(EARN_CREDENTIAL_ENV_KEYS_BY_PROVIDER).flat()),
];

/**
 * Reuse the deployment configuration checks without exposing credential values.
 * Setup/status surfaces use this for side-effect-free checks; provider runtimes
 * continue to enforce availability through getProviderAvailability.
 */
export function isProviderConfigured<Family extends OrganizationProviderFamily>(
  env: Env,
  family: Family,
  providerId: ProviderIdByFamily[Family],
  testMode?: boolean
): boolean {
  const definitions = PROVIDER_AVAILABILITY_DEFINITIONS[family] as Record<
    string,
    ProviderAvailabilityDefinition
  >;
  return definitions[providerId]?.isConfigured(env, testMode) ?? false;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  return value as Record<string, unknown>;
}

function parseOrganizationSettings(raw: string | null): OrganizationSettings | null {
  if (!raw) {
    return null;
  }

  try {
    return parsePostgresJson<OrganizationSettings>(raw);
  } catch {
    throw new AppError("INTERNAL_ERROR", "Organization settings are invalid JSON");
  }
}

function toStoredOrganizationSettings(settings: OrganizationSettings | null): string | null {
  if (!settings) {
    return null;
  }

  return JSON.stringify(settings);
}

function hasOwnEntries(value: Record<string, unknown>): boolean {
  return Object.keys(value).length > 0;
}

function parseBooleanOverrides<T extends string>(
  source: unknown,
  allowedValues: readonly T[]
): Partial<Record<T, boolean>> | undefined {
  const record = asRecord(source);
  if (!record) {
    return undefined;
  }

  const next: Partial<Record<T, boolean>> = {};
  const allowed = new Set<string>(allowedValues);

  for (const [key, value] of Object.entries(record)) {
    if (!allowed.has(key) || typeof value !== "boolean") {
      continue;
    }

    next[key as T] = value;
  }

  return hasOwnEntries(next as Record<string, unknown>) ? next : undefined;
}

export function parseProviderOverridesFromClerkMetadata(
  source: unknown
): OrganizationProviderOverrides | undefined {
  const record = asRecord(source);
  if (!record) {
    return undefined;
  }

  const next: OrganizationProviderOverrides = {};

  const custody = parseBooleanOverrides(record.custody, CUSTODY_PROVIDERS);
  if (custody) {
    next.custody = custody;
  }

  const ramps = parseBooleanOverrides(record.ramps, RAMP_PROVIDERS);
  if (ramps) {
    next.ramps = ramps;
  }

  return hasOwnEntries(next as Record<string, unknown>) ? next : undefined;
}

/**
 * The Earn jurisdiction overrides an operator set in Clerk
 * (`private_metadata.sdp.earnJurisdictionOverrides`): a list of provider ids
 * and `provider:providerReference` routes. An entry that is not a string, or
 * names no registered Earn provider, is dropped (and logged) rather than
 * stored, so a typo grants nothing.
 */
export function parseEarnJurisdictionOverridesFromClerkMetadata(
  source: unknown
): EarnJurisdictionOverride[] | undefined {
  if (source === undefined) return undefined;
  const entries = Array.isArray(source) ? source : [];
  const parsed: EarnJurisdictionOverride[] = [];
  let dropped = !Array.isArray(source);
  for (const entry of entries) {
    const result = earnJurisdictionOverrideSchema.safeParse(entry);
    if (!result.success) {
      dropped = true;
      continue;
    }
    const [provider, ...rest] = result.data.split(":");
    const reference = rest.length > 0 ? rest.join(":") : null;
    if (provider === undefined || !isEarnProviderId(provider) || reference === "") {
      dropped = true;
      continue;
    }
    parsed.push(result.data);
  }
  if (dropped) {
    logEvent("warn", { event: "sdp_api_earn_jurisdiction_override_invalid" });
  }
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * The private preview allowlist an operator set in Clerk
 * (`private_metadata.sdp.previewModules`): module names a `stable` deployment
 * serves this organization while they are `beta`. An entry that is not a
 * module with a maturity of its own is dropped (and logged) rather than stored,
 * so a typo grants nothing. Duplicates collapse; the order is canonical.
 */
export function parsePreviewModulesFromClerkMetadata(
  source: unknown,
  organizationId?: string
): SdpPreviewableModule[] | undefined {
  if (source === undefined) return undefined;
  const entries = clerkPreviewModulesSchema.safeParse(source);
  const named = new Set<SdpPreviewableModule>();
  let dropped = !entries.success;
  for (const entry of entries.success ? entries.data : []) {
    const module = previewableModuleSchema.safeParse(entry);
    if (module.success) {
      named.add(module.data);
    } else {
      dropped = true;
    }
  }
  if (dropped) {
    logEvent("warn", {
      event: "sdp_api_preview_modules_invalid",
      clerk_organization_id: organizationId,
    });
  }
  const parsed = SDP_PREVIEWABLE_MODULES.filter((module) => named.has(module));
  return parsed.length > 0 ? parsed : undefined;
}

/** The Clerk value is a list; each entry is checked on its own, so one typo drops only itself. */
const clerkPreviewModulesSchema = z.array(z.unknown());
const previewableModuleSchema = z.enum(SDP_PREVIEWABLE_MODULES);

export function parseClerkOrganizationTierMetadata(organization: ClerkOrganizationWithMetadata): {
  tier: OrganizationTier;
  providerOverrides?: OrganizationProviderOverrides;
  enableProductionProject: boolean;
  earnJurisdictionOverrides?: EarnJurisdictionOverride[];
  earnApiJurisdictionExempt: boolean;
  termsAcceptanceExempt: boolean;
  previewModules?: SdpPreviewableModule[];
} {
  const privateMetadata = asRecord(organization.private_metadata);
  const sdp = asRecord(privateMetadata?.sdp);

  return {
    tier: normalizeOrganizationTier(typeof sdp?.tier === "string" ? sdp.tier : undefined),
    providerOverrides: parseProviderOverridesFromClerkMetadata(sdp?.providerOverrides),
    enableProductionProject: sdp?.enableProductionProject === true,
    earnJurisdictionOverrides: parseEarnJurisdictionOverridesFromClerkMetadata(
      sdp?.earnJurisdictionOverrides
    ),
    // Only a literal `true` grants it, as with `enableProductionProject`.
    earnApiJurisdictionExempt: sdp?.earnApiJurisdictionExempt === true,
    termsAcceptanceExempt: sdp?.termsAcceptanceExempt === true,
    previewModules: parsePreviewModulesFromClerkMetadata(sdp?.previewModules, organization.id),
  };
}

export async function getOrganizationTierState(
  db: DatabaseExecutor,
  organizationId: string
): Promise<{ tier: OrganizationTier; settings: OrganizationSettings | null }> {
  const row = await db
    .prepare(
      `SELECT tier, settings
       FROM organizations
       WHERE id = ?`
    )
    .bind(organizationId)
    .first<OrganizationProviderRow>();

  if (!row) {
    throw new AppError("NOT_FOUND", "Organization not found");
  }

  return {
    tier: normalizeOrganizationTier(row.tier),
    settings: parseOrganizationSettings(row.settings),
  };
}

function buildConfiguredProviderEntries<T extends string>(
  definitions: Record<T, ProviderAvailabilityDefinition>,
  env: Env
): Record<T, boolean> {
  return Object.fromEntries(
    Object.entries(definitions).map(([providerId, definition]) => [
      providerId,
      (definition as ProviderAvailabilityDefinition).isConfigured(env),
    ])
  ) as Record<T, boolean>;
}

function getConfiguredProviders(env: Env) {
  return {
    custody: buildConfiguredProviderEntries(PROVIDER_AVAILABILITY_DEFINITIONS.custody, env),
    ramps: buildConfiguredProviderEntries(PROVIDER_AVAILABILITY_DEFINITIONS.ramps, env),
    earn: buildConfiguredProviderEntries(PROVIDER_AVAILABILITY_DEFINITIONS.earn, env),
  };
}

/**
 * `inReleaseChannel` caps `enabled`: a provider the deployment's release channel
 * leaves out is never reported as usable, whatever the organization is entitled to.
 */
function buildAvailabilityEntries<T extends string>(
  entitled: Record<T, boolean>,
  configured: Record<T, boolean>,
  inReleaseChannel: (provider: T) => boolean
): Record<T, ProviderAvailabilityEntry> {
  return Object.fromEntries(
    Object.keys(entitled).map((key) => {
      const isEntitled = entitled[key as T] ?? false;
      const isConfigured = configured[key as T] ?? false;

      return [
        key,
        {
          entitled: isEntitled,
          configured: isConfigured,
          enabled: isEntitled && isConfigured && inReleaseChannel(key as T),
        },
      ];
    })
  ) as Record<T, ProviderAvailabilityEntry>;
}

function getProviderLabel(family: OrganizationProviderFamily, providerId: string): string {
  const familyDefinitions = PROVIDER_AVAILABILITY_DEFINITIONS[family] as Record<
    string,
    ProviderAvailabilityDefinition
  >;
  return familyDefinitions[providerId]?.label ?? providerId;
}

/** The ramp provider stages to evaluate: the request's `rampProviderMaturity`, else `SDP_RAMP_PROVIDER_MATURITY`. */
export interface ProviderAvailabilityOptions {
  rampProviderMaturity: SdpRampProviderMaturity;
}

/**
 * For callers that never read a ramp entry (custody and Earn checks).
 * Ramp provider stages only change the ramps entries, so the manifest is exact here.
 */
const MANIFEST_RAMP_MATURITY: ProviderAvailabilityOptions = {
  rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
};

export async function getProviderAvailability(
  env: Env,
  db: DatabaseExecutor,
  organizationId: string,
  options: ProviderAvailabilityOptions
): Promise<OrganizationProviderAvailabilityResponse> {
  return buildProviderAvailability(
    env,
    await getOrganizationTierState(db, organizationId),
    options
  );
}

/**
 * Whether Earn is open to the organization on this deployment: the release channel runs it, or
 * it is a private preview the organization's allowlist names (ADR 0005).
 */
function isEarnOpenToOrganization(env: Env, settings: OrganizationSettings | null): boolean {
  return isModuleOpenToOrganization(
    resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL),
    "earn",
    settings?.previewModules,
    SDP_RAMP_PROVIDER_MATURITY
  );
}

function buildProviderAvailability(
  env: Env,
  organization: { tier: OrganizationTier; settings: OrganizationSettings | null },
  options: ProviderAvailabilityOptions
): OrganizationProviderAvailabilityResponse {
  return resolveProviderAvailability(env, organization, options).availability;
}

/** The organization's provider access, and whether Earn is open to it (decided once). */
function resolveProviderAvailability(
  env: Env,
  organization: { tier: OrganizationTier; settings: OrganizationSettings | null },
  options: ProviderAvailabilityOptions
): { availability: OrganizationProviderAvailabilityResponse; earnOpen: boolean } {
  const earnOpen = isEarnOpenToOrganization(env, organization.settings);
  const entitlements = resolveOrganizationProviderEntitlements(
    organization.settings?.providerOverrides
  );
  const configured = getConfiguredProviders(env);

  const availability: OrganizationProviderAvailabilityResponse = {
    tier: organization.tier,
    providers: {
      custody: buildAvailabilityEntries(entitlements.custody, configured.custody, (provider) =>
        isCustodyProviderOffered(env, provider)
      ),
      ramps: buildAvailabilityEntries(entitlements.ramps, configured.ramps, (provider) =>
        isRampProviderAvailable(env, provider, options.rampProviderMaturity)
      ),
      earn: buildAvailabilityEntries(entitlements.earn, configured.earn, () => earnOpen),
    },
  };
  return { availability, earnOpen };
}

export function isCustodyProviderEntitled(
  availability: OrganizationProviderAvailabilityResponse,
  provider: CustodyProvider
): boolean {
  return availability.providers.custody[provider]?.entitled === true;
}

/**
 * Runtime admission for persisted custody owners depends on organization
 * entitlement, not on legacy environment credentials. Stored Connection
 * credentials remain usable when the matching runtime-env credential is absent.
 */
export async function assertCustodyProviderEntitled(
  env: Env,
  db: DatabaseExecutor,
  organizationId: string,
  provider: CustodyProvider
): Promise<void> {
  const availability = await getProviderAvailability(
    env,
    db,
    organizationId,
    MANIFEST_RAMP_MATURITY
  );
  const entry = availability.providers.custody[provider];
  if (!isCustodyProviderEntitled(availability, provider)) {
    logEvent("warn", {
      event: "sdp_api_custody_entitlement_denied",
      organization_id: organizationId,
      provider,
      reason: "provider_not_entitled",
    });
    throw forbidden(getAvailabilityMessage("custody", provider, entry), {
      reason: "provider_not_entitled",
    });
  }
}

/**
 * A 403 from the custody setup rule. Its `details.reason` names the failed
 * check, typed so a refusal's reason is read from the error itself.
 */
export class CustodySetupRefusedError extends AppError {
  declare readonly details: { reason: CustodySetupRefusalReason };

  /**
   * Builds the 403 for one failed custody setup check.
   *
   * @param message - What the failed check found.
   * @param reason - The failed check.
   */
  constructor(message: string, reason: CustodySetupRefusalReason) {
    super("FORBIDDEN", message, { reason });
  }
}

/**
 * The refusal for a (custody provider, mode) pair the deployment's release channel leaves out.
 *
 * @param provider - The custody provider.
 * @param mode - The custody mode the provider is used in.
 * @returns A 403 naming the pair, the same shape as the module and ramp provider gates.
 */
export function custodyProviderNotInReleaseChannel(
  provider: CustodyProvider,
  mode: CustodyMode
): CustodySetupRefusedError {
  return new CustodySetupRefusedError(
    `The ${provider} custody provider is not available in this release channel for ${mode} custody.`,
    "custody_provider_not_in_release_channel"
  );
}

/**
 * Refuses a (custody provider, mode) pair the deployment's release channel leaves out.
 *
 * @param env - Process environment naming the release channel.
 * @param provider - The custody provider.
 * @param mode - The custody mode the provider is used in.
 */
export function assertCustodyProviderAvailable(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  provider: CustodyProvider,
  mode: CustodyMode
): void {
  if (!isCustodyProviderAvailable(env, provider, mode)) {
    throw custodyProviderNotInReleaseChannel(provider, mode);
  }
}

/** The project a provider availability decision is made for. */
export interface ProjectProviderScope {
  organizationId: string;
  projectId: string;
}

/** A (custody provider, mode) pair a project is setting up. */
export interface CustodySetupRequest extends ProjectProviderScope {
  provider: CustodyProvider;
  mode: CustodyMode;
}

/**
 * A provider a project is about to use; custody names the mode it is used in.
 * Earn has two arms: the plain one opens a NEW position (create, deposit and
 * the availability read), and `program: "existing"` points a program that
 * already exists at a provider (re-target). The existing-program arm skips
 * only the Earn shelf, so removing a provider can never trap a position (ADR 0002); every
 * other check still applies because it points money at the provider.
 */
export type ProjectProviderRequest =
  | { family: "custody"; provider: CustodyProvider; mode: CustodyMode }
  | { family: "ramps"; provider: RampProviderId }
  | { family: "earn"; provider: EarnProviderId }
  | { family: "earn"; provider: EarnProviderId; program: "existing" };

/**
 * The custody setup rule's refusal of one pair: the 403 and the request and
 * project environment it was decided for, so whoever refuses the request can
 * log it.
 */
export interface CustodySetupRefusal {
  admitted: false;
  request: CustodySetupRequest;
  environment: SdpEnvironment;
  error: CustodySetupRefusedError;
}

/** The custody setup rule's verdict on one (provider, mode) pair for a project. */
export type CustodySetupAdmission = { admitted: true } | CustodySetupRefusal;

/**
 * The project provider rule's refusal of one provider: its error and the
 * project, environment and request it was decided for, so whoever refuses the
 * request can log it.
 */
export interface ProjectProviderRefusal {
  admitted: false;
  scope: ProjectProviderScope;
  environment: SdpEnvironment;
  request: ProjectProviderRequest;
  reason: ProjectProviderRefusalReason;
  error: AppError;
}

/** The project provider rule's verdict on one provider for a project. */
export type ProjectProviderDecision = { admitted: true } | ProjectProviderRefusal;

interface ProjectProviderFacts {
  scope: ProjectProviderScope;
  environment: SdpEnvironment;
  availability: OrganizationProviderAvailabilityResponse;
  /** Whether Earn is open to the organization: in channel, or an allowlisted private preview. */
  earnOpen: boolean;
}

const CUSTODY_MODE_LABELS = {
  managed: "Managed",
  byok: "BYOK",
} as const satisfies Record<CustodyMode, string>;

/**
 * The project's environment, read from its active `projects` row: never from
 * the API key, its cache or request state.
 *
 * @param db - Database client for the project row.
 * @param project - The project being decided for.
 * @param project.organizationId - The organization that owns the project.
 * @param project.projectId - The project whose environment is read.
 * @returns The project's environment.
 * @throws 404 when the project is not an active project of the organization.
 */
async function loadActiveProjectEnvironment(
  db: DatabaseExecutor,
  project: ProjectProviderScope
): Promise<SdpEnvironment> {
  const row = await db
    .prepare(
      "SELECT environment FROM projects WHERE id = ? AND organization_id = ? AND status = 'active'"
    )
    .bind(project.projectId, project.organizationId)
    .first<{ environment: SdpEnvironment }>();
  if (!row) {
    throw new AppError("NOT_FOUND", "Project not found");
  }
  return row.environment;
}

/**
 * The refusal for a custody mode the project's environment does not allow.
 *
 * @param provider - The custody provider.
 * @param mode - The custody mode the provider is used in.
 * @param environment - The project's environment.
 * @returns A 403 with `details.reason` `custody_mode_not_allowed`.
 */
function custodyModeNotAllowed(
  provider: CustodyProvider,
  mode: CustodyMode,
  environment: SdpEnvironment
): CustodySetupRefusedError {
  return new CustodySetupRefusedError(
    `${getProviderLabel("custody", provider)} ${CUSTODY_MODE_LABELS[mode]} custody is not allowed in a ${environment} project.`,
    "custody_mode_not_allowed"
  );
}

/**
 * Reads what the project provider rule decides from: the project's environment
 * from its active `projects` row (never from the API key, its cache or request
 * state) and the organization's provider access.
 *
 * @param env - Process environment the provider access is evaluated against.
 * @param db - Database client for the project and organization rows.
 * @param scope - The project being decided for.
 * @param scope.organizationId - The organization that owns the project.
 * @param scope.projectId - The project the decision is for.
 * @returns The project, its environment and its organization's provider access.
 * @throws 404 when the project is not an active project of the organization.
 */
async function loadProjectProviderFacts(
  env: Env,
  db: DatabaseExecutor,
  scope: ProjectProviderScope
): Promise<ProjectProviderFacts> {
  const environment = await loadActiveProjectEnvironment(db, scope);
  const organization = await getOrganizationTierState(db, scope.organizationId);
  return {
    scope: { organizationId: scope.organizationId, projectId: scope.projectId },
    environment,
    ...resolveProviderAvailability(env, organization, MANIFEST_RAMP_MATURITY),
  };
}

/**
 * The custody setup rule (ADR 0006). A (provider, mode) pair is admitted for a
 * project when, in order: the deployment's release channel offers it; the
 * project's environment allows the mode (Production = BYOK only); and the
 * organization is entitled to the provider. The channel alone decides which
 * pairs are offered, the same for Sandbox and Production. Managed custody also needs the deployment to
 * hold the provider's credentials, which the project provider rule checks
 * after this one as it does for every family; BYOK needs self-service
 * credential setup, which the channel check already implies (the catalog types
 * every `BYOK_CUSTODY_PROVIDERS` entry as self-service).
 *
 * @param env - Process environment naming the release channel.
 * @param facts - The project's environment and its organization's provider access.
 * @param request - The pair being set up and the project it is for.
 * @param request.organizationId - The organization that owns the project.
 * @param request.projectId - The project setting up custody.
 * @param request.provider - The custody provider being set up.
 * @param request.mode - The custody mode being set up.
 * @returns Admitted, or the refusal carrying the first failed check's 403.
 */
function decideCustodySetup(
  env: Env,
  facts: ProjectProviderFacts,
  request: CustodySetupRequest
): CustodySetupAdmission {
  const { provider, mode } = request;
  const refuse = (error: CustodySetupRefusedError): CustodySetupRefusal => ({
    admitted: false,
    request,
    environment: facts.environment,
    error,
  });
  if (!isCustodyProviderAvailable(env, provider, mode)) {
    return refuse(custodyProviderNotInReleaseChannel(provider, mode));
  }
  if (!isCustodyModeAllowedInEnvironment(facts.environment, mode)) {
    return refuse(custodyModeNotAllowed(provider, mode, facts.environment));
  }
  const entry = facts.availability.providers.custody[provider];
  if (!entry.entitled) {
    return refuse(
      new CustodySetupRefusedError(
        getAvailabilityMessage("custody", provider, entry),
        "provider_not_entitled"
      )
    );
  }
  return { admitted: true };
}

/**
 * Builds the project provider rule's refusal of `request` for the facts' project.
 *
 * @param facts - The project, its environment and its organization's provider access.
 * @param request - The provider being refused.
 * @param reason - The failed check.
 * @param error - The error the refused request is answered with.
 * @returns The refusal.
 */
function projectProviderRefusal(
  facts: ProjectProviderFacts,
  request: ProjectProviderRequest,
  reason: ProjectProviderRefusalReason,
  error: AppError
): ProjectProviderRefusal {
  return {
    admitted: false,
    scope: facts.scope,
    environment: facts.environment,
    request,
    reason,
    error,
  };
}

/**
 * Whether the deployment holds `provider`'s credentials for the project's
 * environment: the same definitions the organization read's `configured` and
 * the runtime 503 credential checks use, in the project's mode (sandbox
 * project = sandbox credentials).
 *
 * @param env - Process environment holding the provider credentials.
 * @param facts - The project's environment and its organization's provider access.
 * @param family - The provider's family.
 * @param provider - The provider being used.
 * @returns Whether the deployment can operate the provider for this project.
 */
function isProviderConfiguredForProject<Family extends OrganizationProviderFamily>(
  env: Env,
  facts: ProjectProviderFacts,
  family: Family,
  provider: ProviderIdByFamily[Family]
): boolean {
  return isProviderConfigured(env, family, provider, facts.environment === "sandbox");
}

/**
 * The refusal for a provider the deployment holds no credentials for: a 503
 * `PROVIDER_NOT_CONFIGURED`, the status the runtime credential checks return,
 * since the caller can fix nothing about it.
 *
 * @param facts - The project, its environment and its organization's provider access.
 * @param request - The provider being used.
 * @returns The `provider_not_configured` refusal.
 */
function providerNotConfiguredForProject(
  facts: ProjectProviderFacts,
  request: ProjectProviderRequest
): ProjectProviderRefusal {
  return projectProviderRefusal(
    facts,
    request,
    "provider_not_configured",
    new AppError(
      "PROVIDER_NOT_CONFIGURED",
      `${getProviderLabel(request.family, request.provider)} is not configured for ${facts.environment} projects in this deployment.`,
      { reason: "provider_not_configured" }
    )
  );
}

/**
 * The 403 for a provider SDP does not offer.
 *
 * @param label - The provider's display label.
 * @returns The `provider_not_offered` error.
 */
function providerNotOffered(label: string): AppError {
  return forbidden(`${label} is not currently offered.`, { reason: "provider_not_offered" });
}

/**
 * Whether SDP offers an Earn request's provider: a new position needs it on the
 * Earn shelf, while an existing program ignores the shelf (ADR 0002 exit safety).
 *
 * @param request - The Earn provider being used.
 * @returns Whether the provider is offered for the request.
 */
function isEarnRequestOffered(
  request: Extract<ProjectProviderRequest, { family: "earn" }>
): boolean {
  return "program" in request || isEarnProviderOnShelf(request.provider);
}

/**
 * The staged-provider rule for ramps and Earn. A provider is
 * admitted for a project when, in order: the deployment's release channel
 * includes it; SDP offers it (ramp surfacing or the Earn shelf, checked nowhere else for an
 * authenticated caller); the organization is entitled to it;
 * and the deployment holds its credentials for the project's environment. The
 * channel alone decides which providers are offered, the same for Sandbox and
 * Production.
 *
 * @param facts - The project's environment and its organization's provider access.
 * @param request - The provider being used.
 * @param checks - The provider's verdicts from its family's stage table, surfacing, access entry and credentials.
 * @param checks.inReleaseChannel - Whether the deployment's release channel includes it.
 * @param checks.offered - Whether SDP surfaces it for the project's environment (always true for an existing Earn program).
 * @param checks.entry - The organization's access entry for the provider.
 * @param checks.configured - Whether the deployment holds its credentials for the project's environment.
 * @returns Admitted, or the first failed check with its 403 (503 when not configured).
 */
function decideStagedProvider(
  facts: ProjectProviderFacts,
  request: Exclude<ProjectProviderRequest, { family: "custody" }>,
  checks: {
    inReleaseChannel: boolean;
    offered: boolean;
    entry: ProviderAvailabilityEntry;
    configured: boolean;
  }
): ProjectProviderDecision {
  const label = getProviderLabel(request.family, request.provider);
  if (!checks.inReleaseChannel) {
    return projectProviderRefusal(
      facts,
      request,
      "provider_not_in_release_channel",
      forbidden(`${label} is not available in this release channel.`, {
        reason: "provider_not_in_release_channel",
      })
    );
  }
  if (!checks.offered) {
    return projectProviderRefusal(
      facts,
      request,
      "provider_not_offered",
      providerNotOffered(label)
    );
  }
  if (!checks.entry.entitled) {
    return projectProviderRefusal(
      facts,
      request,
      "provider_not_entitled",
      forbidden(getAvailabilityMessage(request.family, request.provider, checks.entry), {
        reason: "provider_not_entitled",
      })
    );
  }
  if (!checks.configured) {
    return providerNotConfiguredForProject(facts, request);
  }
  return { admitted: true };
}

/**
 * The project provider rule, the one place it lives: every family's admission
 * for a project. The availability read and every entry-point gate decide from
 * this, so they cannot disagree. Custody follows the custody setup rule; ramps
 * are staged per provider; Earn by its module stage; ramps and
 * Earn must also be offered (ramp surfacing, the Earn shelf), as their entry
 * points require, except an Earn request for an existing program, which skips
 * the shelf alone. Stages
 * come from the `@sdp/types` manifests, as the custody stages do, so tests
 * override them by mocking that module. Every family that runs on deployment
 * credentials (all but BYOK custody) also needs the deployment to hold them
 * for the project's environment. Evaluating is not refusing, so nothing is logged here: reads and replays
 * evaluate too.
 *
 * @param env - Process environment naming the release channel and holding the provider credentials.
 * @param facts - The project, its environment and its organization's provider access.
 * @param request - The provider being used (and, for custody, its mode).
 * @returns Admitted, or the refusal carrying the first failed check's 403 (503 when not configured).
 */
function decideProjectProvider(
  env: Env,
  facts: ProjectProviderFacts,
  request: ProjectProviderRequest,
  rampProviderMaturity: SdpRampProviderMaturity = SDP_RAMP_PROVIDER_MATURITY
): ProjectProviderDecision {
  switch (request.family) {
    case "custody": {
      const admission = decideCustodySetup(env, facts, {
        ...facts.scope,
        provider: request.provider,
        mode: request.mode,
      });
      if (!admission.admitted) {
        return projectProviderRefusal(
          facts,
          request,
          admission.error.details.reason,
          admission.error
        );
      }
      if (
        request.mode === "managed" &&
        !isProviderConfiguredForProject(env, facts, request.family, request.provider)
      ) {
        return providerNotConfiguredForProject(facts, request);
      }
      return admission;
    }
    case "ramps":
      return decideStagedProvider(facts, request, {
        inReleaseChannel: isRampProviderAvailable(env, request.provider, rampProviderMaturity),
        offered: isRampProviderSurfaced(request.provider, facts.environment),
        entry: facts.availability.providers.ramps[request.provider],
        configured: isProviderConfiguredForProject(env, facts, request.family, request.provider),
      });
    case "earn":
      return decideStagedProvider(facts, request, {
        inReleaseChannel: facts.earnOpen,
        offered: isEarnRequestOffered(request),
        entry: facts.availability.providers.earn[request.provider],
        configured: isProviderConfiguredForProject(env, facts, request.family, request.provider),
      });
    default: {
      const exhaustive: never = request;
      throw new Error(`Unknown provider family: ${String(exhaustive)}`);
    }
  }
}

/**
 * Logs a project provider refusal a request is being refused with.
 *
 * @param refusal - What was refused, for which project, and why.
 * @param refusal.scope - The project the provider was refused for.
 * @param refusal.environment - The project's environment.
 * @param refusal.request - The refused provider (and, for custody, its mode).
 * @param refusal.reason - The failed check.
 */
function logProjectProviderRefusal(refusal: {
  scope: ProjectProviderScope;
  environment: SdpEnvironment;
  request: ProjectProviderRequest;
  reason: ProjectProviderRefusalReason;
}): void {
  logEvent("warn", {
    event: "sdp_api_project_provider_refused",
    organization_id: refusal.scope.organizationId,
    project_id: refusal.scope.projectId,
    environment: refusal.environment,
    ...refusal.request,
    reason: refusal.reason,
  });
}

/**
 * Logs a project provider refusal a request is being refused with. Call it
 * only where the request is refused, never where a decision is merely
 * evaluated.
 *
 * @param refusal - The project provider rule's refusal.
 * @returns The refusal's error, to throw.
 */
export function refuseProjectProvider(refusal: ProjectProviderRefusal): AppError {
  logProjectProviderRefusal(refusal);
  return refusal.error;
}

/**
 * Logs a custody setup refusal a request is being refused with. Call it only
 * where the request is refused, never where an admission is merely evaluated.
 *
 * @param refusal - The custody setup rule's refusal.
 * @returns The refusal's 403, to throw.
 */
export function refuseCustodySetup(refusal: CustodySetupRefusal): CustodySetupRefusedError {
  const { organizationId, projectId, provider, mode } = refusal.request;
  logProjectProviderRefusal({
    scope: { organizationId, projectId },
    environment: refusal.environment,
    request: { family: "custody", provider, mode },
    reason: refusal.error.details.reason,
  });
  return refusal.error;
}

/**
 * A custody provider's entry for a project: the modes the project provider rule
 * admits, and the first failed check for each mode it refuses.
 *
 * @param env - Process environment naming the release channel.
 * @param facts - The project's environment and its organization's provider access.
 * @param provider - The custody provider.
 * @returns The provider's custody entry.
 */
function custodyProviderEntry(
  env: Env,
  facts: ProjectProviderFacts,
  provider: CustodyProvider
): ProjectProviderAvailabilityEntry {
  const decisions = CUSTODY_MODES.map((mode) => ({
    mode,
    decision: decideProjectProvider(env, facts, { family: "custody", provider, mode }),
  }));
  return {
    family: "custody",
    provider,
    modes: decisions.filter(({ decision }) => decision.admitted).map(({ mode }) => mode),
    unavailableModes: decisions.flatMap(({ mode, decision }) =>
      decision.admitted ? [] : [{ mode, reason: decision.reason }]
    ),
  };
}

/**
 * A ramps or Earn provider's entry for a project: available, or
 * unavailable with the project provider rule's first failed check.
 *
 * @param env - Process environment naming the release channel.
 * @param facts - The project's environment and its organization's provider access.
 * @param request - The provider.
 * @returns The provider's entry.
 */
function stagedProviderEntry(
  env: Env,
  facts: ProjectProviderFacts,
  request: Exclude<ProjectProviderRequest, { family: "custody" }>
): ProjectProviderAvailabilityEntry {
  const decision = decideProjectProvider(env, facts, request);
  return decision.admitted
    ? { ...request, available: true }
    : { ...request, available: false, reason: decision.reason };
}

/**
 * Every family's entries for a project, in each family's provider tuple order.
 * Earn lists only the providers on the Earn shelf: SDP does not offer the
 * others, so they are left out rather than listed as unavailable. The gates
 * never read this list, so a position in a provider the shelf dropped still
 * exits (ADR 0002).
 *
 * @param env - Process environment naming the release channel.
 * @param facts - The project's environment and its organization's provider access.
 * @param family - The provider family.
 * @returns One entry per provider the deployment knows in `family` (for Earn, per provider it offers).
 */
function projectProviderEntries(
  env: Env,
  facts: ProjectProviderFacts,
  family: OrganizationProviderFamily
): ProjectProviderAvailabilityEntry[] {
  switch (family) {
    case "custody":
      return CUSTODY_PROVIDERS.map((provider) => custodyProviderEntry(env, facts, provider));
    case "ramps":
      return RAMP_PROVIDERS.map((provider) =>
        stagedProviderEntry(env, facts, { family, provider })
      );
    case "earn":
      return EARN_PROVIDERS.filter(isEarnProviderOnShelf).map((provider) =>
        stagedProviderEntry(env, facts, { family, provider })
      );
    default: {
      const exhaustive: never = family;
      throw new Error(`Unknown provider family: ${String(exhaustive)}`);
    }
  }
}

/**
 * Which providers a project can use, and how: every provider the deployment
 * knows (for Earn, every provider on the Earn shelf), decided by the same rule
 * every entry-point gate applies. Reads the project's environment and its
 * organization's entitlements itself.
 *
 * @param env - Process environment naming the release channel.
 * @param db - Database client for the project and organization rows.
 * @param scope - The project the read is for.
 * @param scope.organizationId - The organization that owns the project.
 * @param scope.projectId - The project the read is for.
 * @returns The project's environment and one entry per provider, in
 *   `ORGANIZATION_PROVIDER_FAMILIES` order.
 * @throws 404 when the project is not an active project of the organization.
 */
export async function getProjectProviderAvailability(
  env: Env,
  db: DatabaseExecutor,
  scope: ProjectProviderScope
): Promise<ProjectProviderAvailability> {
  const facts = await loadProjectProviderFacts(env, db, scope);
  return {
    projectId: scope.projectId,
    environment: facts.environment,
    providers: ORGANIZATION_PROVIDER_FAMILIES.flatMap((family) =>
      projectProviderEntries(env, facts, family)
    ),
  };
}

/**
 * Refuses a project using a provider unless the project provider rule admits
 * it, logging the refusal. Entry points that start provider work call this
 * before any provider call, row write or audit intent.
 *
 * @param env - Process environment naming the release channel.
 * @param db - Database client for the project and organization rows.
 * @param scope - The project the provider is for.
 * @param scope.organizationId - The organization that owns the project.
 * @param scope.projectId - The project using the provider.
 * @param request - The provider being used (and, for custody, its mode).
 * @throws 403 `FORBIDDEN` whose `details.reason` names the failed check. Custody:
 *   `CUSTODY_SETUP_REFUSAL_REASONS`. Ramps and Earn:
 *   `provider_not_in_release_channel`, `provider_not_offered` or
 *   `provider_not_entitled`. 503 `PROVIDER_NOT_CONFIGURED` with
 *   `details.reason` `provider_not_configured` when the deployment lacks the
 *   provider's credentials for the project's environment (any family; custody
 *   Managed only). 404 when the project is not an active project of the
 *   organization.
 */
export async function assertProjectProviderAdmitted(
  env: Env,
  db: DatabaseExecutor,
  scope: ProjectProviderScope,
  request: ProjectProviderRequest
): Promise<void> {
  const facts = await loadProjectProviderFacts(env, db, scope);
  const decision = decideProjectProvider(env, facts, request);
  if (!decision.admitted) {
    throw refuseProjectProvider(decision);
  }
}

/**
 * Refuses setting up a (custody provider, mode) pair for a project unless the
 * project provider rule admits it, logging the refusal. Managed setup calls
 * this before any provider call, row write or audit intent.
 *
 * @param env - Process environment naming the release channel.
 * @param db - Database client for the project and organization rows.
 * @param request - The pair being set up and the project it is for.
 * @param request.organizationId - The organization that owns the project.
 * @param request.projectId - The project setting up custody.
 * @param request.provider - The custody provider being set up.
 * @param request.mode - The custody mode being set up.
 * @throws 403 `CustodySetupRefusedError` whose `details.reason` names the failed
 *   check (`CUSTODY_SETUP_REFUSAL_REASONS`); 503 `PROVIDER_NOT_CONFIGURED`
 *   (`details.reason` `provider_not_configured`) when Managed custody lacks
 *   deployment credentials; 404 when the project is not an active project of
 *   the organization.
 */
export async function assertCustodySetupAdmitted(
  env: Env,
  db: DatabaseExecutor,
  request: CustodySetupRequest
): Promise<void> {
  await assertProjectProviderAdmitted(env, db, request, {
    family: "custody",
    provider: request.provider,
    mode: request.mode,
  });
}

/**
 * Whether SDP provides `provider` to the project as Managed custody
 * (Integration State Provided): the project provider rule admits its Managed
 * mode, the same decision the availability read reports in `modes`.
 *
 * @param env - Process environment naming the release channel and holding the provider credentials.
 * @param db - Database client for the project and organization rows.
 * @param scope - The project the provider is for.
 * @param provider - The custody provider.
 * @returns The project's environment and whether the provider is provided as Managed custody.
 * @throws 404 when the project is not an active project of the organization.
 */
export async function decideManagedCustodyProvided(
  env: Env,
  db: DatabaseExecutor,
  scope: ProjectProviderScope,
  provider: CustodyProvider
): Promise<{ environment: SdpEnvironment; provided: boolean }> {
  const facts = await loadProjectProviderFacts(env, db, scope);
  const decision = decideProjectProvider(env, facts, {
    family: "custody",
    provider,
    mode: "managed",
  });
  return { environment: facts.environment, provided: decision.admitted };
}

/**
 * The BYOK form of the custody setup gate, for submission and installation,
 * which serve an idempotent replay before refusing: whether the project may set
 * up a BYOK connection for `provider`, under the custody setup rule the project
 * provider rule applies to custody. A caller that refuses the request throws
 * `refuseCustodySetup(admission)`.
 *
 * @param env - Process environment naming the release channel.
 * @param db - Database client for the project and organization rows.
 * @param scope - The project the connection is for.
 * @param scope.organizationId - The organization that owns the project.
 * @param scope.projectId - The project setting up the connection.
 * @param provider - The custody provider the connection names.
 * @returns Admitted, or the refusal `assertCustodySetupAdmitted` would throw.
 * @throws 404 when the project is not an active project of the organization.
 */
export async function admitByokCustodySetup(
  env: Env,
  db: DatabaseExecutor,
  scope: ProjectProviderScope,
  provider: CustodyProvider
): Promise<CustodySetupAdmission> {
  const facts = await loadProjectProviderFacts(env, db, scope);
  return decideCustodySetup(env, facts, { ...facts.scope, provider, mode: "byok" });
}

/**
 * Decides whether the project's environment allows using Managed custody
 * (Production is BYOK only), from the project's active row. The use gate and
 * every wallet read model decide from this one rule, so a wallet listed as
 * runtime-executable is never refused by the gate for its environment.
 *
 * @param db - Database client for the project row.
 * @param project - The project whose Managed custody use is decided.
 * @param project.organizationId - The organization that owns the project.
 * @param project.projectId - The project whose environment is read.
 * @returns The project's environment and whether it allows Managed custody use.
 * @throws 404 when the project is not an active project of the organization.
 */
async function decideManagedCustodyUse(
  db: DatabaseExecutor,
  project: ProjectProviderScope
): Promise<{ environment: SdpEnvironment; allowed: boolean }> {
  const environment = await loadActiveProjectEnvironment(db, project);
  return { environment, allowed: isCustodyModeAllowedInEnvironment(environment, "managed") };
}

/**
 * The non-throwing form of `assertManagedCustodyUseAllowed`, for read models
 * that report whether a Managed wallet can execute.
 *
 * @param db - Database client for the project row.
 * @param project - The project whose Managed custody use is decided.
 * @param project.organizationId - The organization that owns the project.
 * @param project.projectId - The project whose environment is read.
 * @returns Whether the project's environment allows Managed custody use.
 * @throws 404 when the project is not an active project of the organization.
 */
export async function isManagedCustodyUseAllowed(
  db: DatabaseExecutor,
  project: ProjectProviderScope
): Promise<boolean> {
  return (await decideManagedCustodyUse(db, project)).allowed;
}

/**
 * Refuses using an existing Managed custody config whose project's environment
 * does not allow Managed custody (Production is BYOK only). Setup is refused by
 * the custody setup rule, but a config created before that rule existed would
 * still create wallets and sign, so every Managed use is refused here, before
 * any decrypt, adapter build or provider call. The environment is read from the
 * config's project row, the same read the setup rule makes.
 *
 * @param db - Database client for the project row.
 * @param config - The Managed config about to be used.
 * @param config.organizationId - The organization that owns the config's project.
 * @param config.projectId - The config's project.
 * @param config.provider - The config's custody provider.
 * @throws 403 `CustodySetupRefusedError` with `details.reason`
 *   `custody_mode_not_allowed`; 404 when the project is not an active project
 *   of the organization.
 */
export async function assertManagedCustodyUseAllowed(
  db: DatabaseExecutor,
  config: ProjectProviderScope & { provider: CustodyProvider }
): Promise<void> {
  const { environment, allowed } = await decideManagedCustodyUse(db, config);
  if (allowed) {
    return;
  }
  const error = custodyModeNotAllowed(config.provider, "managed", environment);
  logEvent("warn", {
    event: "sdp_api_custody_use_refused",
    organization_id: config.organizationId,
    project_id: config.projectId,
    environment,
    provider: config.provider,
    mode: "managed",
    reason: error.details.reason,
  });
  throw error;
}

function getAvailabilityMessage(
  family: OrganizationProviderFamily,
  providerId: string,
  entry: ProviderAvailabilityEntry
): string {
  const label = getProviderLabel(family, providerId);

  if (!entry.entitled) {
    // A family that is on by default is only unentitled when an override turned it off.
    return PROVIDER_FAMILY_DEFAULT_ENTITLEMENT[family]
      ? `${label} is turned off for this organization.`
      : `${label} requires manual activation for this organization.`;
  }

  if (!entry.configured) {
    return `${label} is not configured in this environment.`;
  }

  return `${label} is unavailable for this organization.`;
}

/**
 * Refuses an organization using a custody provider it does not have enabled:
 * entitled by its tier or overrides, and configured in this deployment. An
 * organization-level check for the signing runtime, which has no project in
 * scope; custody's release-channel and Production BYOK-only rules live in the custody setup gate.
 *
 * @param env - Process environment the provider access is evaluated against.
 * @param db - Database client for the organization row.
 * @param organizationId - The organization whose custody config is about to be used.
 * @param provider - The custody provider.
 * @throws 403 `FORBIDDEN` naming the missing entitlement or configuration.
 */
export async function assertCustodyProviderEnabled(
  env: Env,
  db: DatabaseExecutor,
  organizationId: string,
  provider: CustodyProvider
): Promise<void> {
  const access = await getProviderAvailability(env, db, organizationId, MANIFEST_RAMP_MATURITY);
  const entry = access.providers.custody[provider];
  if (!entry.enabled) {
    throw forbidden(getAvailabilityMessage("custody", provider, entry));
  }
}

/** A ramps or Earn provider a project is about to start provider work with. */
export type StagedProviderGateRequest = Extract<
  ProjectProviderRequest,
  { family: "ramps" | "earn" }
>;

/**
 * The project provider rule for one request's project: `decide` evaluates any
 * provider without logging, and `availability` is the organization provider
 * access it decides from, so a caller needing the organization's enabled set
 * reads it here instead of loading it again.
 */
export interface ProjectProviderVerdict {
  decide: (request: ProjectProviderRequest) => ProjectProviderDecision;
  availability: OrganizationProviderAvailabilityResponse;
}

/**
 * Loads the request's project facts once (its active project row and its
 * organization's provider access) and returns the project provider rule over
 * them, against the request's release-channel stages, with the access it read,
 * so a request deciding several providers reads the database once. Evaluating
 * is not refusing: a caller that refuses the request with a refusal throws
 * `refuseProjectProvider(decision)`.
 *
 * @param c - Request context carrying the authenticated project scope.
 * @returns The rule's non-logging `decide` for any provider of the project and
 *   the organization provider access it decides from.
 * @throws 404 when the project is not an active project of the organization.
 */
export async function loadProjectProviderVerdict(
  c: Context<{ Bindings: Env }>
): Promise<ProjectProviderVerdict> {
  const facts = await loadProjectProviderFacts(c.env, getDb(c.env), {
    organizationId: getAuth(c).organizationId,
    projectId: requireProjectId(c),
  });
  return {
    decide: (request) =>
      decideProjectProvider(c.env, facts, request, c.get("rampProviderMaturity")),
    availability: facts.availability,
  };
}

/**
 * The provider gate for ramps and Earn money-in: every path that starts
 * provider work for a project calls this before any provider call, claim or
 * row write. Reads the project from the request's authenticated scope and
 * applies the project provider rule (release channel, ramp surfacing or the Earn shelf, the
 * organization's entitlement for ramps, and the deployment's credentials for
 * the project's environment) through the same core the availability read
 * uses, logging a refusal. Re-targeting an existing Earn program passes
 * `program: "existing"`, which skips the shelf alone. Webhooks, reconcilers
 * and Earn exits (ADR 0002) never call it, and neither do reads, except a ramp
 * read that goes on to call the provider (`admitRamp`'s `read` need).
 *
 * @param c - Request context carrying the authenticated project scope.
 * @param request - The ramps or Earn provider being used (Earn: a new position, or `program: "existing"`).
 * @throws 403 `FORBIDDEN` whose `details.reason` is `provider_not_in_release_channel`,
 *   `provider_not_offered` or, for ramps only, `provider_not_entitled` (Earn has
 *   no organization gate, ADR 0002); 503 `PROVIDER_NOT_CONFIGURED` when the deployment
 *   lacks the provider's credentials for the project's environment; 404 when
 *   the project is not an active project of the organization.
 */
export async function assertProviderAvailable(
  c: Context<{ Bindings: Env }>,
  request: StagedProviderGateRequest
): Promise<void> {
  const verdict = await loadProjectProviderVerdict(c);
  const decision = verdict.decide(request);
  if (!decision.admitted) {
    throw refuseProjectProvider(decision);
  }
}

/**
 * Exit-safety gate for Earn withdrawals: money OUT must keep working when a
 * provider stops taking deposits (off the Earn shelf, or its strategy paused), so
 * funds can never be trapped behind a product decision. Only the
 * credential/mode check applies here; deposits use the full
 * assertProviderAvailable gate.
 */
export function assertEarnProviderConfigured(
  env: Env,
  providerId: EarnProviderId,
  testMode: boolean
): void {
  const def = PROVIDER_AVAILABILITY_DEFINITIONS.earn[providerId];
  if (!def?.isConfigured(env, testMode)) {
    const mode = testMode ? "sandbox" : "production";
    throw new AppError(
      "PROVIDER_NOT_CONFIGURED",
      `${def?.label ?? providerId} is not configured for ${mode} mode.`
    );
  }
}

export async function syncProviderAccessFromClerk(
  db: DatabaseClient,
  params: {
    organizationId: string;
    clerkOrganization: ClerkOrganizationWithMetadata;
    /** False on a deployment that admits no production project: the entitlement is never stored. */
    productionProjectsAllowed: boolean;
  }
): Promise<{
  tier: OrganizationTier;
  settings: OrganizationSettings | null;
  /** Whether this sync turned mainnet on or off; the caller audits the change. */
  productionEntitlementChanged: boolean;
  /** The preview allowlist before and after, when this sync changed it; the caller audits it. */
  previewModulesChange: { from: SdpPreviewableModule[]; to: SdpPreviewableModule[] } | null;
  /** The Earn API jurisdiction exemption after this sync, when it changed; the caller audits it. */
  earnApiJurisdictionExemptChangedTo: boolean | null;
  /** The Terms of Use exemption after this sync, when it changed; the caller audits it. */
  termsAcceptanceExemptChangedTo: boolean | null;
}> {
  const clerkMetadata = parseClerkOrganizationTierMetadata(params.clerkOrganization);
  const enableProductionProject =
    params.productionProjectsAllowed && clerkMetadata.enableProductionProject;

  // Settings are one JSON column patched by read-merge-write; the row lock keeps
  // this sync from clobbering a concurrent dashboard settings update (and vice
  // versa), matching the updateOrganization handler.
  const snapshotAt = params.clerkOrganization.updated_at;
  const outcome = await db.transaction(async (tx) => {
    const row = await tx
      .prepare("SELECT tier, settings FROM organizations WHERE id = ? FOR UPDATE")
      .bind(params.organizationId)
      .first<{ tier: string; settings: string | null }>();

    if (!row) {
      throw new AppError("NOT_FOUND", "Organization not found");
    }

    const existing = parseOrganizationSettings(row.settings);
    // Two syncs can read Clerk in one order and take this lock in the other.
    // The row remembers the snapshot it holds, so the older read loses instead
    // of restoring what a newer edit revoked.
    const storedAt = existing?.clerkSyncedAt;
    if (snapshotAt !== undefined && storedAt !== undefined && snapshotAt < storedAt) {
      return { stale: true as const, tier: normalizeOrganizationTier(row.tier), existing };
    }
    const {
      providerOverrides: _staleOverrides,
      enableProductionProject: _staleEnableProduction,
      earnJurisdictionOverrides: _staleEarnJurisdictionOverrides,
      earnApiJurisdictionExempt: _staleEarnApiJurisdictionExempt,
      termsAcceptanceExempt: _staleTermsAcceptanceExempt,
      previewModules: _stalePreviewModules,
      clerkSyncedAt: _staleClerkSyncedAt,
      ...retainedSettings
    } = existing ?? {};
    const nextSettings: OrganizationSettings = {
      ...retainedSettings,
      ...(clerkMetadata.providerOverrides
        ? { providerOverrides: clerkMetadata.providerOverrides }
        : {}),
      ...(enableProductionProject ? { enableProductionProject: true } : {}),
    };
    if (clerkMetadata.earnJurisdictionOverrides) {
      nextSettings.earnJurisdictionOverrides = clerkMetadata.earnJurisdictionOverrides;
    }
    if (clerkMetadata.earnApiJurisdictionExempt) nextSettings.earnApiJurisdictionExempt = true;
    if (clerkMetadata.termsAcceptanceExempt) nextSettings.termsAcceptanceExempt = true;
    if (clerkMetadata.previewModules) {
      nextSettings.previewModules = clerkMetadata.previewModules;
    }
    if (snapshotAt !== undefined) nextSettings.clerkSyncedAt = snapshotAt;

    const persisted = hasOwnEntries(nextSettings as Record<string, unknown>) ? nextSettings : null;

    await tx
      .prepare(
        `UPDATE organizations
         SET tier = ?, settings = ?, updated_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind(clerkMetadata.tier, toStoredOrganizationSettings(persisted), params.organizationId)
      .run();

    return { stale: false as const, existingSettings: existing, persistedSettings: persisted };
  });

  if (outcome.stale) {
    logEvent("info", {
      event: "sdp_api_clerk_sync_stale_snapshot",
      organization_id: params.organizationId,
    });
    return {
      tier: outcome.tier,
      settings: outcome.existing,
      productionEntitlementChanged: false,
      previewModulesChange: null,
      earnApiJurisdictionExemptChangedTo: null,
      termsAcceptanceExemptChangedTo: null,
    };
  }
  const { existingSettings, persistedSettings } = outcome;

  const wasProductionEnabled = existingSettings?.enableProductionProject === true;
  const productionEntitlementChanged = wasProductionEnabled !== enableProductionProject;
  if (productionEntitlementChanged) {
    logEvent("info", {
      event: "sdp_api_organization_production_enablement_changed",
      organization_id: params.organizationId,
      enable_production_project: enableProductionProject,
    });
  }

  const earnApiExemptBefore = existingSettings?.earnApiJurisdictionExempt === true;
  const earnApiJurisdictionExemptChangedTo =
    earnApiExemptBefore === clerkMetadata.earnApiJurisdictionExempt
      ? null
      : clerkMetadata.earnApiJurisdictionExempt;
  if (earnApiJurisdictionExemptChangedTo !== null) {
    logEvent("info", {
      event: "sdp_api_earn_api_jurisdiction_exemption_changed",
      organization_id: params.organizationId,
      earn_api_jurisdiction_exempt: clerkMetadata.earnApiJurisdictionExempt,
    });
  }

  const termsExemptBefore = existingSettings?.termsAcceptanceExempt === true;
  const termsAcceptanceExemptChangedTo =
    termsExemptBefore === clerkMetadata.termsAcceptanceExempt
      ? null
      : clerkMetadata.termsAcceptanceExempt;
  if (termsAcceptanceExemptChangedTo !== null) {
    logEvent("info", {
      event: "sdp_api_terms_acceptance_exemption_changed",
      organization_id: params.organizationId,
      terms_acceptance_exempt: clerkMetadata.termsAcceptanceExempt,
    });
  }

  const previewModulesBefore = existingSettings?.previewModules ?? [];
  const previewModulesAfter = clerkMetadata.previewModules ?? [];
  const previewModulesChange =
    previewModulesBefore.join(",") === previewModulesAfter.join(",")
      ? null
      : { from: previewModulesBefore, to: previewModulesAfter };
  if (previewModulesChange) {
    logEvent("info", {
      event: "sdp_api_organization_preview_modules_changed",
      organization_id: params.organizationId,
      preview_modules: previewModulesAfter.join(","),
    });
  }

  return {
    tier: clerkMetadata.tier,
    settings: persistedSettings,
    productionEntitlementChanged,
    previewModulesChange,
    earnApiJurisdictionExemptChangedTo,
    termsAcceptanceExemptChangedTo,
  };
}
