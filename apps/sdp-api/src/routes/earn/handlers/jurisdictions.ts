import { type CountryCode, isCountryCode } from "@sdp/types/countries";
import type { EarnStrategyJurisdictionRules } from "@sdp/types/earn-core";
import type { EarnJurisdictionOverride } from "@sdp/types/organization-entitlements";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";

/**
 * ── EARN JURISDICTION RULES ────────────────────────────────────────────────
 * What each Earn route's provider terms say about where its users may be.
 * The deposit gate (`services/earn/jurisdiction-gate.ts`) reads these against
 * the jurisdiction an organization declared with its mainnet request
 * (`organizations.jurisdiction_country_code`, ISO 3166-1 alpha-2), and discovery
 * reports the same answer as `depositUnavailableReason: region_unavailable`.
 *
 * Money-in only (ADR 0002): positions, withdrawals and exits never read these.
 *
 * Policy (decided 2026-11-30):
 * - Rules record only what each provider's published terms say, or what the
 *   provider stated to SDP in writing for one route (a vault prospectus).
 *   Where both are silent (a curator's, a vault's), nothing is assumed.
 * - The declared jurisdiction is one country, so a provider that bars a region
 *   of a country bars the whole country here: Crimea, Sevastopol, Donetsk,
 *   Luhansk, Kherson or Zaporizhzhia put UA on that provider's list.
 * - Kamino is matched to its website terms, although they say they cover the
 *   site rather than the kvault program.
 * - Where a list turns on which state a name means, SDP follows the US
 *   government's treatment of that jurisdiction.
 * - `qualifiedOnly` records countries a provider opens only to qualified,
 *   professional or accredited investors. SDP treats its organizations as
 *   qualified investors for now, so these are admitted; the list stays so
 *   that changing the policy is a one-line edit in `decideEarnJurisdiction`.
 * - A provider that runs its own KYC/KYB decides who is eligible, where they
 *   are included (`PROVIDER_RUNS_ELIGIBILITY`). SDP makes no jurisdiction
 *   decision for it beyond the sanctioned floor, and an undeclared
 *   jurisdiction does not refuse it.
 *
 * Keep this at the API policy boundary, like the Earn shelf
 * (`@sdp/types/earn-shelf`): it is a reviewed
 * product decision, edited by deploy, not provider-reported state.
 */

export interface EarnJurisdictionRule {
  readonly prohibited: readonly CountryCode[];
  /** Open to qualified investors only; recorded, and admitted under today's policy. */
  readonly qualifiedOnly: readonly CountryCode[];
  /** The documents the lists were read from, and when. */
  readonly sources: readonly EarnJurisdictionSource[];
}

/**
 * A published document (`url`), or one a provider gave SDP directly
 * (`document`), named without a link because it is not public.
 */
export type EarnJurisdictionSource =
  | { readonly url: string; readonly reviewedAt: string }
  | { readonly document: string; readonly reviewedAt: string };

/**
 * Comprehensively sanctioned jurisdictions (US, UK and EU embargoes). Refused on
 * every route, and no Clerk override admits them.
 */
export const SANCTIONED_JURISDICTIONS: readonly CountryCode[] = ["CU", "IR", "KP", "SY"];

/**
 * The provider screens every owner itself (KYC/KYB, jurisdiction included)
 * before it accepts money, so SDP defers to it rather than reading its terms.
 */
export const PROVIDER_RUNS_ELIGIBILITY = "provider_runs_eligibility";

export type EarnProviderJurisdictionPolicy =
  | EarnJurisdictionRule
  | typeof PROVIDER_RUNS_ELIGIBILITY
  | null;

/** The EEA: the 27 EU members plus Iceland, Liechtenstein and Norway. */
const EEA: readonly CountryCode[] = [
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
  "IS",
  "LI",
  "NO",
];

/** The US and its inhabited territories, which US-person bars reach. */
const US_AND_TERRITORIES: readonly CountryCode[] = ["US", "PR", "GU", "VI", "AS", "MP", "UM"];

/**
 * One policy per provider: a rule read from its terms, `PROVIDER_RUNS_ELIGIBILITY`
 * when its own onboarding decides, or `null` when nobody has reviewed it yet,
 * which refuses production deposits through it until someone does. The
 * record is exhaustive over `EarnProviderId`, so registering a provider forces
 * the decision, and `jurisdictions.test.ts` fails a mainnet shelf provider left `null`.
 */
export const EARN_PROVIDER_JURISDICTION_RULES = {
  ondo: {
    // USDY eligibility: individuals located or resident in, and entities
    // organized in or principally doing business in, these countries may not
    // subscribe for, acquire or redeem USDY.
    prohibited: [
      ...US_AND_TERRITORIES,
      "AF",
      "BY",
      "CA",
      "CU",
      "KP",
      "IR",
      "LY",
      "MM",
      "RU",
      "SO",
      "SS",
      "SD",
      "SY",
      "VE",
      // Crimea, Sevastopol, Donetsk, Luhansk, Kherson and Zaporizhzhia.
      "UA",
    ],
    // Qualified/professional investors only, with evidence at onboarding.
    // Switzerland admits entities only, which every SDP organization is.
    qualifiedOnly: [...EEA, "BR", "GB", "HK", "MY", "SG", "CH"],
    sources: [
      {
        url: "https://docs.ondo.finance/general-access-products/usdy/eligibility",
        reviewedAt: "2026-11-30",
      },
      { url: "https://docs.ondo.finance/legal/terms-of-service", reviewedAt: "2026-11-30" },
    ],
  },
  jupiter_lend: {
    // Jupiter Terms of Use "Prohibited Localities" (located in, established
    // in, or resident of), plus its US/UK/EU sanctions catch-all (RU, BY,
    // VE). Those terms name "the Republic of China", Taiwan's official name,
    // which US law (the Taiwan Relations Act) treats apart from the PRC: TW.
    // Jupiter Lend's own terms add a "Restricted Territory" of the US, China
    // and US/EU-sanctioned places: CN.
    prohibited: [
      "US",
      "SG",
      "MM",
      "CI",
      "CU",
      "CD",
      "IR",
      "IQ",
      "LY",
      "ML",
      "NI",
      "KP",
      "SO",
      "SD",
      "SY",
      "YE",
      "ZW",
      "TW",
      "CN",
      "RU",
      "BY",
      "VE",
      // Crimea and Sevastopol, plus Donetsk and Luhansk under the sanctions catch-all.
      "UA",
    ],
    qualifiedOnly: [],
    sources: [
      { url: "https://developers.jup.ag/docs/legal/terms-of-use", reviewedAt: "2026-11-30" },
      { url: "https://jup.ag/lend/transparency", reviewedAt: "2026-12-01" },
      {
        url: "https://developers.jup.ag/docs/legal/sdk-api-license-agreement",
        reviewedAt: "2026-11-30",
      },
    ],
  },
  kamino: {
    // Kamino Terms of Service "Sanctioned Person" and "Prohibited Person"
    // (US, UK and Panama persons: citizens, residents, people located there
    // and entities organised there), matched as Kamino's website applies them.
    // Curators (Steakhouse, Sentora) carry their vaults' risk and name no
    // countries beyond sanctions catch-alls, so they add no route rule.
    prohibited: [
      ...US_AND_TERRITORIES,
      "GB",
      "PA",
      "BY",
      "CI",
      "CU",
      "CD",
      "IR",
      "IQ",
      "LY",
      "ML",
      "MM",
      "NI",
      "KP",
      "RU",
      "SO",
      "SD",
      "SY",
      "YE",
      "ZW",
      // Crimea, Sevastopol, Donetsk and Luhansk.
      "UA",
    ],
    qualifiedOnly: [],
    sources: [
      { url: "https://kamino.com/terms", reviewedAt: "2026-11-30" },
      { url: "https://kamino.com/docs/products/institutional-yield", reviewedAt: "2026-11-30" },
      {
        url: "https://steakhouse.financial/docs/documents/disclaimers/vaults",
        reviewedAt: "2026-11-30",
      },
      { url: "https://sentora.com/legal/terms-of-use", reviewedAt: "2026-11-30" },
    ],
  },
  veda: {
    // Veda Terms of Service "Restricted Territories", which cover direct
    // protocol use. Veda publishes no vault-specific terms for USDC PRIME or
    // OUSD PRIME (rechecked 2026-11-30); OUSD's issuer (Bridge) sets no
    // holder geography. UA: Crimea, Donetsk and Luhansk. Both PRIME vaults
    // also refuse the US through `EARN_STRATEGY_JURISDICTION_RULES`.
    prohibited: ["CU", "IR", "KP", "RU", "SY", "VE", "YE", "UA"],
    qualifiedOnly: [],
    sources: [
      { url: "https://veda.tech/terms", reviewedAt: "2026-11-30" },
      {
        url: "https://bridge.xyz/legal/bridge-stablecoin-terms/bridge-building-inc",
        reviewedAt: "2026-11-30",
      },
    ],
  },
  upshift: null,
  perena: null,
  hastra: {
    // Hastra Terms of Use §1 (2026-12-10) bars US persons and named
    // jurisdictions. The sanctions floor already covers CU, IR and KP.
    // Crimea, Donetsk and Luhansk fall under UA in SDP's country-level rule.
    prohibited: [...US_AND_TERRITORIES, "BY", "CF", "CD", "UA", "LY", "SO", "SD", "SS", "YE", "ZW"],
    qualifiedOnly: [],
    sources: [{ url: "https://hastra.io/terms", reviewedAt: "2026-12-11" }],
  },
  // WisdomTree Connect onboarding (`/onboarding/wisdomtree`) runs KYC/KYB on
  // every owner, and deposits move only from an eligibility-checked wallet.
  wisdomtree: PROVIDER_RUNS_ELIGIBILITY,
  plume: {
    // Nest's Geographic Restrictions page bars users located in, organised in
    // or ordinarily resident in these jurisdictions from the app and from
    // calling its contracts directly, which is how SDP reaches the vaults.
    // It follows the FATF black and grey lists, so recheck it on each review.
    // The page's Singapore notice defines US persons by Regulation S. Nest's
    // Terms §2 bar the US and Singapore by citizenship, residence,
    // organization or location, plus comprehensive US or Marshall Islands
    // sanctions; the page's list covers both.
    // Nest names Ukraine as a whole, not only its occupied regions. Nest's
    // TRM wallet screening is not a jurisdiction decision, so this rule stays.
    prohibited: [
      ...US_AND_TERRITORIES,
      "AF",
      "AO",
      "BY",
      "BI",
      "CF",
      "CI",
      "CU",
      "CY",
      "CD",
      "ET",
      "GE",
      "GW",
      "IR",
      "LB",
      "LR",
      "LY",
      "ML",
      "MH",
      "MM",
      "NI",
      "KP",
      "CG",
      "RU",
      "SG",
      "SO",
      "SS",
      "SD",
      "SY",
      "UA",
      "VE",
      "YE",
      "ZW",
    ],
    qualifiedOnly: [],
    sources: [
      {
        url: "https://docs.nest.credit/security-and-compliance/geographic-restrictions",
        reviewedAt: "2026-12-18",
      },
      {
        url: "https://docs.nest.credit/security-and-compliance/terms-and-conditions",
        reviewedAt: "2026-12-18",
      },
    ],
  },
} as const satisfies Record<EarnProviderId, EarnProviderJurisdictionPolicy>;

/**
 * Extra rules for one route (`provider:providerReference`), such as a vault
 * curator's own terms. They add to the provider's rule; they never relax it.
 */
export const EARN_STRATEGY_JURISDICTION_RULES: Partial<
  Record<`${EarnProviderId}:${string}`, EarnJurisdictionRule>
> = Object.fromEntries(
  VEDA_MAINNET_VAULTS.map((vault) => [
    `veda:${vault.vaultStateAddress}`,
    {
      // Veda's prospectus for SDP answers "non-US" as the jurisdiction of both
      // Liquid PRIME vaults (USDC and OUSD), so US persons and the US
      // territories are refused, as Kamino's US bar is read (PRO-2754).
      prohibited: US_AND_TERRITORIES,
      qualifiedOnly: [],
      sources: [{ document: "Veda, Vault SDP prospectus", reviewedAt: "2026-12-09" }],
    } satisfies EarnJurisdictionRule,
  ])
);

/**
 * What discovery publishes about a route's jurisdiction rules, so a caller can
 * apply them to its own customers. `provider_terms`: SDP read the provider's
 * (and the route's) terms; `provider_screens`: the provider's own KYC/KYB
 * decides, and only the sanctioned floor is listed; `unreviewed`: nobody has
 * read the terms yet, and only the floor is listed. The rules describe the
 * route, not one caller's verdict: an exempt API key or an override can be
 * admitted to a country listed here. `prohibited` always includes `SANCTIONED_JURISDICTIONS`.
 */
export type EarnJurisdictionRules = EarnStrategyJurisdictionRules;

/** Pure. The rules `decideEarnJurisdiction` applies to one route, as country lists. */
export function earnJurisdictionRulesFor(
  provider: EarnProviderId,
  providerReference: string
): EarnJurisdictionRules {
  const providerRule: EarnProviderJurisdictionPolicy = EARN_PROVIDER_JURISDICTION_RULES[provider];
  if (providerRule === PROVIDER_RUNS_ELIGIBILITY || providerRule === null) {
    return {
      basis: providerRule === null ? "unreviewed" : "provider_screens",
      prohibited: [...SANCTIONED_JURISDICTIONS].sort(),
      qualifiedOnly: [],
    };
  }
  const routeRule = EARN_STRATEGY_JURISDICTION_RULES[`${provider}:${providerReference}`];
  const prohibited = new Set<CountryCode>([
    ...SANCTIONED_JURISDICTIONS,
    ...providerRule.prohibited,
    ...(routeRule?.prohibited ?? []),
  ]);
  const qualifiedOnly = new Set<CountryCode>(
    [...providerRule.qualifiedOnly, ...(routeRule?.qualifiedOnly ?? [])].filter(
      (country) => !prohibited.has(country)
    )
  );
  return {
    basis: "provider_terms",
    prohibited: [...prohibited].sort(),
    qualifiedOnly: [...qualifiedOnly].sort(),
  };
}

export type EarnJurisdictionRefusal =
  | "jurisdiction_undeclared"
  | "jurisdiction_sanctioned"
  | "jurisdiction_prohibited"
  | "terms_unreviewed";

export type EarnJurisdictionVerdict =
  | { available: true; override: boolean; apiExemption?: true }
  | { available: false; reason: EarnJurisdictionRefusal };

/**
 * Pure. Whether an organization declaring `countryCode` may deposit into the
 * route `provider:providerReference`, given its Clerk overrides.
 *
 * Order: a sanctioned jurisdiction refuses whatever the overrides say; a
 * provider that runs its own eligibility is admitted (it decides); an
 * undeclared jurisdiction refuses; then an API key of a vetted business
 * (`apiExempt`) is admitted; then an organization override that names the
 * provider or the route admits it; then the provider's rule and the route's
 * rule apply.
 *
 * `apiExempt` is true only when the organization holds
 * `earnApiJurisdictionExempt` AND the credential acting on the deposit is an
 * API key: SDP's check stops at the business, and a dashboard session stays
 * gated.
 */
export function decideEarnJurisdiction(input: {
  provider: EarnProviderId;
  providerReference: string;
  countryCode: string | null;
  overrides: readonly EarnJurisdictionOverride[];
  apiExempt?: boolean;
}): EarnJurisdictionVerdict {
  const { provider, providerReference } = input;
  // A stored value that is not an ISO 3166-1 code reads as undeclared (fails closed).
  const countryCode =
    input.countryCode !== null && isCountryCode(input.countryCode) ? input.countryCode : null;
  if (countryCode !== null && SANCTIONED_JURISDICTIONS.includes(countryCode)) {
    return { available: false, reason: "jurisdiction_sanctioned" };
  }
  const providerRule: EarnProviderJurisdictionPolicy = EARN_PROVIDER_JURISDICTION_RULES[provider];
  if (providerRule === PROVIDER_RUNS_ELIGIBILITY) return { available: true, override: false };
  if (countryCode === null) return { available: false, reason: "jurisdiction_undeclared" };
  if (input.apiExempt === true) return { available: true, override: false, apiExemption: true };

  const routeKey: `${EarnProviderId}:${string}` = `${provider}:${providerReference}`;
  const overridden = input.overrides.some((entry) => entry === provider || entry === routeKey);
  if (overridden) return { available: true, override: true };

  if (providerRule === null) return { available: false, reason: "terms_unreviewed" };
  const rules = [providerRule, EARN_STRATEGY_JURISDICTION_RULES[routeKey]];
  if (rules.some((rule) => rule?.prohibited.includes(countryCode))) {
    return { available: false, reason: "jurisdiction_prohibited" };
  }
  // `qualifiedOnly` countries are admitted: organizations count as qualified
  // investors under today's policy (see the header).
  return { available: true, override: false };
}
