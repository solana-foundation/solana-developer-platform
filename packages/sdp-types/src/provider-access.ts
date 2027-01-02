import { z } from "zod";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "./api-keys";
import {
  CUSTODY_MODES,
  CUSTODY_PROVIDERS,
  CUSTODY_SETUP_REFUSAL_REASONS,
  type CustodyProvider,
} from "./custody";
import { EARN_EXECUTION_MODELS, type EarnStrategy } from "./earn";
import {
  type EarnStrategyParticipation,
  earnStrategyParticipationSchema,
  UNKNOWN_EARN_STRATEGY_PARTICIPATION,
} from "./earn-participation";
import { type EarnStrategyFacts, earnStrategyFactsSchema } from "./earn-strategy-facts";
import { HASTRA_DEPLOYMENTS } from "./hastra-programs";
import { JUPITER_LEND_EARN_PROGRAM_IDS } from "./jupiter-lend-programs";
import { KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT, KAMINO_KVAULT_PROGRAM_IDS } from "./kamino-programs";
import { ONDO_DEPLOYMENTS } from "./ondo-programs";
import type { OrganizationTier } from "./organizations";
import { VEDA_DEPLOYMENTS } from "./veda-programs";
import {
  CLUSTER_BY_SDP_ENVIRONMENT,
  SOLANA_CLUSTERS,
  type SolanaCluster,
} from "./well-known-tokens";

export const RAMP_PROVIDERS = ["moonpay", "stripe"] as const;
export type RampProviderId = (typeof RAMP_PROVIDERS)[number];

/**
 * Ramp providers SDP no longer integrates. Their stored transfers, provider
 * accounts and webhook events stay readable, but nothing writes or dispatches
 * to them. A removed provider moves here, and an id is never reused.
 */
export const RETIRED_RAMP_PROVIDERS = [
  "hercle",
  "mural",
  "moneygram",
  "lightspark",
  "coinbase",
  "bvnk",
] as const;
export type RetiredRampProviderId = (typeof RETIRED_RAMP_PROVIDERS)[number];

/** Every provider id a stored ramp row can carry: a live provider or a retired one. */
export const PERSISTED_RAMP_PROVIDERS = [...RAMP_PROVIDERS, ...RETIRED_RAMP_PROVIDERS] as const;
export type PersistedRampProviderId = (typeof PERSISTED_RAMP_PROVIDERS)[number];

export function isRetiredRampProviderId(value: string): value is RetiredRampProviderId {
  return (RETIRED_RAMP_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Vault-infra partners fronting Earn yield strategies.
 *
 * Every executing provider currently uses the **vault-direct** model: Kamino,
 * Veda, Jupiter Lend, Ondo, and the pre-launch WisdomTree integration. They
 * front an on-chain vault or yield-bearing token that an organization custody
 * wallet or an end user's wallet deposits into. Their catalogue client
 * implements the base `EarnVaultProvider` contract; a separate execution
 * package implements `EarnVaultDirectProvider`.
 *
 * Kamino, Veda, and Jupiter Lend use public APIs or on-chain state. Ondo's
 * execution readiness depends on the platform Jupiter key. WisdomTree uses
 * environment-specific Connect credentials. The availability registry owns
 * those distinctions; do not infer credentials from the deposit style.
 */
export const EARN_PROVIDERS = [
  "veda",
  "upshift",
  "perena",
  "kamino",
  "jupiter_lend",
  "ondo",
  "hastra",
  "wisdomtree",
  "plume",
] as const;
export type EarnProviderId = (typeof EARN_PROVIDERS)[number];

/** Resolve a stored provider name against the providers known to this revision. */
export function findEarnProviderId(provider: string): EarnProviderId | undefined {
  return EARN_PROVIDERS.find((id) => id === provider);
}

/**
 * How money reaches a provider's vault — the shape of its deposit, not whether
 * it is offered.
 *
 * - `custodial` — SDP provisions a provider-managed portfolio wallet and the
 *   customer funds THAT address. SDP never signs; it watches the address and the
 *   provider deploys on its own rebalance. (No current provider uses this.)
 * - `vault_direct`: the position is non-custodial and reached through an
 *   on-chain transaction signed by the organization's selected custody wallet
 *   or an end user's wallet. There is no generic provider deposit
 *   address to fund; SDP builds the transaction and either submits the
 *   custody-signed form or verifies and submits the caller-signed form. Every
 *   current provider uses this shape, including the registered but pre-launch
 *   WisdomTree integration.
 *
 * **The difference is load-bearing in the UI and is not cosmetic.** A custodial
 * program has a real deposit ADDRESS a customer can fund without a provider-built
 * transaction. A vault-direct `providerReference` may be a vault, market, or mint,
 * and presenting it as a send target can destroy or strand funds. Any surface
 * that says "send funds to X" must branch on this.
 *
 * Declared here rather than derived from a provider id at each call site, and
 * exhaustive over `EarnProviderId` so a new provider must state its shape. It
 * records how the provider builds its current on-chain deposit transactions.
 *
 * ── One vocabulary, not two that happen to match (PRO-1705) ───────────────
 * A provider's deposit style IS the execution model every movement through it
 * is executed by, so this is `EARN_EXECUTION_MODELS` under the name that reads
 * correctly when the subject is a provider rather than a movement. The ledger's
 * `execution_model` column and this const therefore cannot drift apart.
 *
 * The aliasing is deliberate but not free: `EarnDepositStyle` and
 * `EarnExecutionModel` are now the SAME type, so the compiler no longer
 * distinguishes "how money reaches this provider" from "how this movement was
 * executed". That is sound precisely because they are one fact — but if a
 * provider ever gains a deposit style that is not an execution model (a second
 * way in to the same on-chain vault, say), this must become its own tuple again
 * rather than gaining a member here.
 */
export const EARN_DEPOSIT_STYLES = EARN_EXECUTION_MODELS;
export type EarnDepositStyle = (typeof EARN_DEPOSIT_STYLES)[number];

/**
 * What Solana finality proves for one movement through a provider.
 *
 * `atomic` means the transaction itself delivers the position asset (or, for
 * an exit, the payout). `provider_order` means it submits only the
 * provider-facing leg; the provider strikes and delivers later.
 */
export type EarnMovementSettlement = "atomic" | "provider_order";

/** A provider-declared tolerance a slippage floor is derived from. */
export interface EarnSlippageFloor {
  defaultToleranceBps: number;
}

/**
 * A provider's exit tolerance. A value says the exit's program enforces a
 * caller-chosen payout floor; `defaultToleranceBps` is the floor applied when
 * the caller names none, and `null` applies none.
 */
export interface EarnWithdrawSlippageFloor {
  defaultToleranceBps: number | null;
}

/** Whether a provider's deposit can encode a share floor at all. */
export type EarnDepositFloorSupport = "enforceable" | "unsupported";

/** The catalogue metadata keys that hold a provider's fees, each in basis points. */
export interface EarnFeeMetadataKeys {
  /** A yearly share of the balance, whatever the provider calls it. */
  readonly managementFeeBps: string;
  /** A share of earnings. `null` when the provider names none. */
  readonly performanceFeeBps: string | null;
}

/**
 * Everything SDP declares about one Earn provider. Whether SDP OFFERS it, and
 * which of its strategies, is not here: that is the Earn shelf
 * (`@sdp/types/earn-shelf`).
 *
 * Every per-provider policy table in this module is a column of
 * `EARN_PROVIDER_DESCRIPTORS`, so registering a provider is one entry and the
 * compiler rejects one with a field missing.
 */
export interface EarnProviderDescriptor {
  /** A single owner token account covers the whole share position, including any staked units. */
  readonly singleShareAccount: boolean;
  /** Informational provider requirements; stored strategy metadata cannot override them. */
  readonly participation: EarnStrategyParticipation;
  /** Where its catalogue client stores the fees it publishes; `null` says it publishes none. */
  readonly feeMetadata: EarnFeeMetadataKeys | null;
  /** How money reaches the provider's vault; see `EARN_DEPOSIT_STYLES`. */
  readonly depositStyle: EarnDepositStyle;
  /**
   * What Solana finality proves for a deposit: `provider_order` means the
   * transaction pays the provider and the provider strikes shares later.
   */
  readonly depositSettlement: EarnMovementSettlement;
  /**
   * What Solana finality proves for a withdrawal. Declared apart from the
   * deposit even where today's values match: a provider can add an atomic exit
   * without changing how subscriptions settle.
   */
  readonly withdrawalSettlement: EarnMovementSettlement;
  /**
   * Dashboard slippage-floor policy for `vault_direct` deposits.
   *
   * A value says the provider's deposit builder REQUIRES an explicit
   * `minSharesOut` — it refuses an implicit tolerance — and that the provider
   * quotes deposits (`supportsVaultDepositQuote`), so the dashboard derives the
   * floor from a LIVE quote: `quotedShares × (1 − toleranceBps/10⁴)`. Never from
   * the deposit amount — that arithmetic is only right while the share rate
   * happens to be 1:1, and stops being right the day yield accrues into the
   * rate. The tolerance covers exactly what it can: the rate moving between the
   * quote and the transaction landing.
   *
   * `null` means the PROVIDER declares no tolerance of its own. It is not the
   * whole answer: `earnDepositSlippagePolicy` also folds in environment and
   * whether the provider can encode a floor at all. Read that function, never
   * this field, to decide whether a build needs `minSharesOut`.
   */
  readonly depositSlippageFloor: EarnSlippageFloor | null;
  /**
   * Whether the provider can encode a deposit share floor at all. WisdomTree's
   * subscription transaction sends USDC before the transfer agent strikes NAV,
   * so no Solana instruction can enforce `minSharesOut` for that later event.
   */
  readonly depositFloorSupport: EarnDepositFloorSupport;
  /**
   * The EXIT twin of `depositSlippageFloor`: the exit's program enforces a
   * `minAmountOut` and the provider quotes exits (`supportsVaultWithdrawQuote`),
   * so a caller's tolerance becomes a floor derived from a live quote —
   * `quotedAssets × (1 − toleranceBps/10⁴)` — never from the share count.
   *
   * `defaultToleranceBps` is what applies when the caller names no tolerance.
   * Vault exits declare `null`: a vault's exit rate is not a market a sandwich
   * can move, and a default floor would only fail withdrawals when the rate
   * falls between preparation and signing (bad debt, a run on the vault),
   * which is when a customer most needs to leave. Market-swap exits keep a
   * default, because a swap without one can be sandwiched.
   *
   * Declared separately from the deposit because the two directions are
   * separate capabilities with separate builders: Kamino carries withdrawals
   * with no floor contract at all, and folding the declarations together would
   * let a provider inherit an exit policy from its deposit one.
   */
  readonly withdrawSlippageFloor: EarnWithdrawSlippageFloor | null;
  /**
   * Clusters where the provider has a deployment SDP can execute against,
   * DERIVED from the provider's own program or deployment table so the two can
   * never disagree. Filling `VEDA_DEPLOYMENTS["mainnet-beta"]` (PRO-1777)
   * opened Veda to production here with no second edit; Jupiter Lend and Ondo
   * stay mainnet-only for as long as their tables say so.
   */
  readonly deployedClusters: readonly SolanaCluster[];
}

/** The clusters where a per-cluster deployment table names a deployment. */
function deployedClusters(
  table: Readonly<Record<SolanaCluster, unknown>>
): readonly SolanaCluster[] {
  return SOLANA_CLUSTERS.filter((cluster) => table[cluster] != null);
}

/**
 * Upshift and Perena are registered so the sync and the registry-consistency
 * test have an entry, but never implemented: their clients throw
 * NOT_IMPLEMENTED and they catalogue nothing, so there is nothing to offer.
 * They implement no portfolio-wallet capability either, so SDP holds no
 * fundable address for them and must not imply one — `vault_direct` is the
 * answer that promises nothing, not a claim about how they will eventually
 * work. Whoever implements one flips its deposit style and the capability
 * together; the drift test fails until they agree. With no client and no
 * deployment anywhere, they take deposits nowhere.
 */
const UNIMPLEMENTED_PROVIDER = {
  singleShareAccount: false,
  participation: UNKNOWN_EARN_STRATEGY_PARTICIPATION,
  feeMetadata: null,
  depositStyle: "vault_direct",
  depositSettlement: "atomic",
  withdrawalSettlement: "atomic",
  depositSlippageFloor: null,
  depositFloorSupport: "enforceable",
  withdrawSlippageFloor: null,
  deployedClusters: [],
} as const satisfies EarnProviderDescriptor;

export const EARN_PROVIDER_DESCRIPTORS = {
  veda: {
    singleShareAccount: true,
    // The catalogue half reads vaults on chain (@sdp/earn), the execution half
    // builds deposits and withdrawals (@sdp/veda). `VEDA_DEPLOYMENTS` names the
    // vaults that can be indexed; the Earn shelf names the ones offered.
    //
    // Participation verified 2026-12-01: the Terms of Service (text dated
    // 2026-10-26; the page header still says 2026-07-21) §3(a) bar Restricted
    // Territories and leave eligibility to vault-specific terms. Veda's docs
    // publish none for the PRIME vaults, and neither runs compliance mode.
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://veda.tech/terms",
    },
    // Veda's platform fee accrues with time on the vault's assets: a management fee.
    feeMetadata: { managementFeeBps: "platformFeeBps", performanceFeeBps: "performanceFeeBps" },
    // Implemented: a non-custodial BoringVault deposit signed from the
    // organization's custody wallet, same shape as Kamino. Not a stub's
    // placeholder — `@sdp/veda` builds the instruction and implements no
    // portfolio-wallet capability, which is what the drift test asserts.
    depositStyle: "vault_direct",
    depositSettlement: "atomic",
    withdrawalSettlement: "atomic",
    depositSlippageFloor: { defaultToleranceBps: 10 },
    depositFloorSupport: "enforceable",
    // `minAmountOut` is enforced on chain, but only when the caller asks.
    withdrawSlippageFloor: { defaultToleranceBps: null },
    deployedClusters: deployedClusters(VEDA_DEPLOYMENTS),
  },
  upshift: {
    ...UNIMPLEMENTED_PROVIDER,
    // Participation verified 2026-12-01: the Terms of Use (updated 2026-09-03)
    // bar U.S. residents and name no KYC requirement.
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://docs.upshift.finance/resources/legal/terms-of-use",
    },
  },
  perena: {
    ...UNIMPLEMENTED_PROVIDER,
    // Participation verified 2026-12-01: the Terms of Use (updated 2026-04-29)
    // §4 bar US Persons and Prohibited Jurisdictions and name no KYC requirement.
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://perena.gitbook.io/perena/legal/terms-of-use",
    },
  },
  kamino: {
    singleShareAccount: false,
    // Participation verified 2026-12-01: the Terms of Service (updated
    // 2026-08-07) §2 bar U.S. Persons and sanctioned countries and name no KYC
    // requirement.
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://kamino.com/terms",
    },
    feeMetadata: { managementFeeBps: "managementFeeBps", performanceFeeBps: "performanceFeeBps" },
    depositStyle: "vault_direct",
    depositSettlement: "atomic",
    withdrawalSettlement: "atomic",
    // Kamino deposits carry a caller-chosen minSharesOut wherever the vault
    // program can enforce one. Kamino exposes a live deposit quote, so every
    // consumer derives the floor from quoted shares instead of guessing from the
    // token amount. Enforcement is per CLUSTER, not per provider: the devnet
    // program lacks the floor instruction (`KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT`),
    // and `earnDepositSlippagePolicy` answers null there rather than publishing a
    // floor the build would be rejected for.
    depositSlippageFloor: { defaultToleranceBps: 10 },
    depositFloorSupport: "enforceable",
    withdrawSlippageFloor: null,
    deployedClusters: deployedClusters(KAMINO_KVAULT_PROGRAM_IDS),
  },
  jupiter_lend: {
    singleShareAccount: true,
    // Jupiter Earn is a mainnet-only, public on-chain market. Its USDT and USDC rows are
    // visible in both product catalogues; the sandbox copy is browse-only while
    // production projects may execute against the mainnet program.
    //
    // Participation verified 2026-12-01: the jup.ag Terms of Use (§1
    // "Prohibited Localities") and Lend's own Service Terms of Use (16 July
    // 2025, shown only in the app's terms dialog, so not linkable) both
    // exclude the US, and each reserves KYC checks "if deemed necessary".
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://developers.jup.ag/docs/legal/terms-of-use",
    },
    feeMetadata: null,
    depositStyle: "vault_direct",
    depositSettlement: "atomic",
    withdrawalSettlement: "atomic",
    depositSlippageFloor: { defaultToleranceBps: 10 },
    depositFloorSupport: "enforceable",
    // `redeemWithMinAmountOut` enforces a floor, but only when the caller asks.
    withdrawSlippageFloor: { defaultToleranceBps: null },
    deployedClusters: deployedClusters(JUPITER_LEND_EARN_PROGRAM_IDS),
  },
  ondo: {
    singleShareAccount: false,
    // Off the Earn shelf while new USDY exposure is paused. Catalogue and metrics
    // sync keep running; existing positions retain the reverse-swap withdrawal
    // adapter. The production catalogue carries mainnet USDY and the sandbox
    // mirror remains stored. Putting it back on the shelf needs no catalogue reset.
    //
    // Participation verified 2026-12-01: USDY's Important Notes page names these
    // Terms of Service (updated 2026-02-02). USDY's Eligibility page
    // (docs.ondo.finance/general-access-products/usdy/eligibility) bars US,
    // Canadian and other persons from acquiring USDY. Issuer KYC applies to
    // onboarding with the issuer, which the market swap SDP routes skips.
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://docs.ondo.finance/legal/terms-of-service",
    },
    feeMetadata: null,
    // Non-custodial like Kamino/Veda, though the "vault" is the open market:
    // the deposit is a custody-signed USDC→USDY swap and the position is the
    // USDY balance in the organization's own wallet. There is no address to
    // fund, so `vault_direct` is the truthful shape here too.
    depositStyle: "vault_direct",
    depositSettlement: "atomic",
    withdrawalSettlement: "atomic",
    // The deposit is a market swap, so its builder REQUIRES an explicit floor
    // and quotes live (`supportsVaultDepositQuote`). 50 bps default: USDC↔USDY
    // is a stable-ish pair but a real market — wider than Veda's oracle-rate 10
    // so an ordinary spread move between quote and landing does not fail the
    // deposit, still tight enough to bound what a route can take.
    depositSlippageFloor: { defaultToleranceBps: 50 },
    depositFloorSupport: "enforceable",
    // The exit is the reverse market swap; same floor contract as the deposit.
    withdrawSlippageFloor: { defaultToleranceBps: 50 },
    deployedClusters: deployedClusters(ONDO_DEPLOYMENTS),
  },
  hastra: {
    singleShareAccount: true,
    // On the mainnet Earn shelf since 2026-12-18 (`EARN_SHELF`). SDP has
    // verified only Hastra's mainnet token/config deployment, so sandbox gets a
    // browse-only mirror. Exits stay registered if it ever comes off the shelf.
    //
    // Participation verified 2026-12-11 against the 2026-12-10 Terms of Use.
    // §1 bars US persons and other named jurisdictions and allows Hastra to
    // request eligibility documents. §2 covers the USDC -> wYLDS -> PRIME route.
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://hastra.io/terms",
    },
    // A yearly platform fee taken from PRIME's rate. Hastra names no fee on earnings.
    feeMetadata: { managementFeeBps: "platformFeeBps", performanceFeeBps: null },
    // One owner-signed transaction performs USDC -> wYLDS -> PRIME. Hastra does
    // not expose a deposit address and never takes custody of the signing key.
    depositStyle: "vault_direct",
    // The ordinary deposit transaction mints wYLDS and stakes it for PRIME in
    // the same Solana transaction; there is no provider order after finality.
    depositSettlement: "atomic",
    // When the optional DEX rail is admitted, PRIME -> wYLDS -> USDC completes
    // in one transaction. Hastra's default at-par operator redemption uses its
    // separate asynchronous lifecycle and does not change those atomic-movement
    // reconciliation semantics.
    withdrawalSettlement: "atomic",
    // Hastra v0.0.6 deposit instructions carry no caller-supplied output floor.
    // `depositFloorSupport` keeps production's default policy from inventing
    // one the on-chain programs cannot enforce.
    depositSlippageFloor: null,
    depositFloorSupport: "unsupported",
    // When the optional DEX rail is enabled, PRIME is redeemed to wYLDS and the
    // second leg is a live Jupiter market swap. Its builder requires this bound
    // on final USDC output; runtime surfaces hide it while that rail is off.
    withdrawSlippageFloor: { defaultToleranceBps: 50 },
    deployedClusters: deployedClusters(HASTRA_DEPLOYMENTS),
  },
  wisdomtree: {
    singleShareAccount: false,
    // Earn's provider guide adds a strategy to the shelf after end-to-end
    // validation. WTGXX needs a credentialed mainnet subscription and actual
    // USDC redemption before SDP offers it.
    //
    // Participation verified 2026-12-01: the Connect Terms of Service (updated
    // 2026-03-11; curl gets a Cloudflare 403, a browser loads them) require
    // onboarding with owner identity (§1) from approved jurisdictions (§4),
    // and Connect's onboarding guide says WisdomTree runs KYC or KYB on each
    // customer it onboards. The app's order-terms route shows nothing signed out.
    participation: {
      requiresKyc: true,
      requiresKyb: true,
      geographicallyRestricted: true,
      termsUrl: "https://www.wisdomtreeconnect.com/terms-of-service",
    },
    feeMetadata: null,
    // WisdomTree's on-receipt deposit wallet LOOKS like a fundable address, but
    // presenting it as one would strand money: attribution runs through the
    // SENDING wallet's KYC registration, so USDC from an unregistered wallet is
    // not a subscription. Money moves only when SDP builds the transfer for an
    // eligibility-checked owner and that owner signs — the vault_direct shape.
    depositStyle: "vault_direct",
    depositSettlement: "provider_order",
    withdrawalSettlement: "provider_order",
    depositSlippageFloor: null,
    depositFloorSupport: "unsupported",
    withdrawSlippageFloor: null,
    // Registered but deliberately not depositable until the organization model
    // and provider-order settlement are release-ready. Mainnet identities live
    // in `wisdomtree-programs.ts`; this is the money-in admission gate.
    deployedClusters: [],
  },
  plume: {
    singleShareAccount: false,
    // Add to the Earn shelf only after live cross-chain settlement and recovery
    // validation.
    //
    // Participation verified 2026-12-01: Nest's Terms and Conditions (modified
    // 2026-03-20) §2 bar US and Singapore residents, and Nest's FAQ
    // (docs.nest.credit/support/faq) defers KYC to each vault's eligibility.
    // Rechecked 2026-12-18: Nest's Geographic Restrictions page lists the full
    // set of barred jurisdictions, which the deposit gate enforces
    // (`EARN_PROVIDER_JURISDICTION_RULES.plume` in sdp-api).
    participation: {
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: true,
      termsUrl: "https://docs.nest.credit/security-and-compliance/terms-and-conditions",
    },
    feeMetadata: null,
    depositStyle: "vault_direct",
    depositSettlement: "provider_order",
    withdrawalSettlement: "provider_order",
    depositSlippageFloor: null,
    depositFloorSupport: "unsupported",
    withdrawSlippageFloor: null,
    deployedClusters: [],
  },
} as const satisfies Record<EarnProviderId, EarnProviderDescriptor>;

/** One descriptor field for every provider, keyed by provider. */
type EarnProviderColumn<K extends keyof EarnProviderDescriptor> = {
  readonly [P in EarnProviderId]: (typeof EARN_PROVIDER_DESCRIPTORS)[P][K];
};

function descriptorColumn<K extends keyof EarnProviderDescriptor>(field: K): EarnProviderColumn<K> {
  // SAFETY: the entries are built from `EARN_PROVIDERS`, so the keys are exactly
  // `EarnProviderId` and each value is that provider's own descriptor field.
  return Object.fromEntries(
    EARN_PROVIDERS.map((provider) => [provider, EARN_PROVIDER_DESCRIPTORS[provider][field]])
  ) as EarnProviderColumn<K>;
}

/**
 * The descriptor for an OPEN provider string, or `undefined` when it names no
 * registered provider.
 *
 * Provider ids come from open TEXT columns such as `earn_strategies.provider`.
 * `Object.hasOwn`, not `in`: a prototype key like "toString" must not defeat
 * the guard, matching `isEarnProviderId` in @sdp/earn.
 */
function earnProviderDescriptor(provider: string): EarnProviderDescriptor | undefined {
  // SAFETY: `Object.hasOwn` just proved `provider` is a descriptor key.
  return Object.hasOwn(EARN_PROVIDER_DESCRIPTORS, provider)
    ? EARN_PROVIDER_DESCRIPTORS[provider as EarnProviderId]
    : undefined;
}

export function earnProviderUsesSingleShareAccount(provider: string): boolean {
  return earnProviderDescriptor(provider)?.singleShareAccount === true;
}

/** Each provider's deposit shape (`EarnProviderDescriptor.depositStyle`). */
export const EARN_PROVIDER_DEPOSIT_STYLE = descriptorColumn("depositStyle");
/** What finality proves for a deposit (`EarnProviderDescriptor.depositSettlement`). */
export const EARN_PROVIDER_DEPOSIT_SETTLEMENT = descriptorColumn("depositSettlement");
export const EARN_ATOMIC_DEPOSIT_PROVIDERS = EARN_PROVIDERS.filter(
  (id) => EARN_PROVIDER_DEPOSIT_SETTLEMENT[id] === "atomic"
);
/** What finality proves for a withdrawal (`EarnProviderDescriptor.withdrawalSettlement`). */
export const EARN_PROVIDER_WITHDRAWAL_SETTLEMENT = descriptorColumn("withdrawalSettlement");
/** Provider-declared deposit tolerance (`EarnProviderDescriptor.depositSlippageFloor`). */
export const EARN_PROVIDER_DEPOSIT_SLIPPAGE_FLOOR = descriptorColumn("depositSlippageFloor");
/** Whether a deposit floor is encodable (`EarnProviderDescriptor.depositFloorSupport`). */
export const EARN_PROVIDER_DEPOSIT_FLOOR_SUPPORT = descriptorColumn("depositFloorSupport");
/** Provider-declared exit tolerance (`EarnProviderDescriptor.withdrawSlippageFloor`). */
export const EARN_PROVIDER_WITHDRAW_SLIPPAGE_FLOOR = descriptorColumn("withdrawSlippageFloor");
/** Clusters SDP can execute against (`EarnProviderDescriptor.deployedClusters`). */
export const EARN_PROVIDER_DEPLOYED_CLUSTERS = descriptorColumn("deployedClusters");

/** Provider-declared requirements, independent of stored metadata and live admission. */
export function earnStrategyParticipation(provider: string): EarnStrategyParticipation {
  const defaults =
    earnProviderDescriptor(provider)?.participation ?? UNKNOWN_EARN_STRATEGY_PARTICIPATION;
  return earnStrategyParticipationSchema.parse(defaults);
}

// Stored metadata is open JSON. A figure that isn't one reads as unpublished, so a bad row can't
// fail the list it is on.
const storedStrategyFactsSchema = z.object({
  tvlUsd: z
    .number()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .transform(String)
    .pipe(earnStrategyFactsSchema.shape.tvlUsd.unwrap())
    .nullable()
    .catch(null),
  curator: earnStrategyFactsSchema.shape.curator.catch(null),
  managementFeeBps: earnStrategyFactsSchema.shape.managementFeeBps.catch(null),
  performanceFeeBps: earnStrategyFactsSchema.shape.performanceFeeBps.catch(null),
});

/**
 * What a strategy's provider publishes about it, read from its stored catalogue metadata.
 *
 * @param strategy - The strategy's provider and the metadata its catalogue client stored.
 * @returns Each fact, null where the provider publishes none.
 */
export function earnStrategyFacts({
  provider,
  riskMetadata,
}: Pick<EarnStrategy, "provider" | "riskMetadata">): EarnStrategyFacts {
  const fees = earnProviderDescriptor(provider)?.feeMetadata;
  const published = (key: string | null | undefined) => (key ? riskMetadata?.[key] : null);
  return storedStrategyFactsSchema.parse({
    tvlUsd: riskMetadata?.tvlUsd,
    curator: riskMetadata?.curator,
    managementFeeBps: published(fees?.managementFeeBps),
    performanceFeeBps: published(fees?.performanceFeeBps),
  });
}

/** Unknown providers fail closed because atomicity is a positive settlement claim. */
export function earnProviderDepositSettlement(provider: string): EarnMovementSettlement {
  return earnProviderDescriptor(provider)?.depositSettlement ?? "provider_order";
}

/** Unknown providers fail closed because atomicity is a positive settlement claim. */
export function earnProviderWithdrawalSettlement(provider: string): EarnMovementSettlement {
  return earnProviderDescriptor(provider)?.withdrawalSettlement ?? "provider_order";
}

/**
 * Deposit shape for an OPEN provider string, defaulting to `vault_direct`.
 *
 * The default is the conservative one: `custodial` is the claim that SDP holds a
 * fundable address for this provider, and inventing that for an unrecognized id
 * would put a wrong send target in front of a customer. `vault_direct` promises
 * nothing SDP has to deliver.
 */
export function earnDepositStyle(provider: string): EarnDepositStyle {
  return earnProviderDescriptor(provider)?.depositStyle ?? "vault_direct";
}

/** Unknown providers fail closed to the ordinary enforceable-floor policy. */
export function earnDepositFloorSupport(provider: string): EarnDepositFloorSupport {
  return earnProviderDescriptor(provider)?.depositFloorSupport ?? "enforceable";
}

/** Slippage-floor policy for an OPEN provider string — fails closed to none. */
export function earnDepositSlippageFloor(provider: string): EarnSlippageFloor | null {
  return earnProviderDescriptor(provider)?.depositSlippageFloor ?? null;
}

/**
 * Tolerance a PRODUCTION deposit starts from when its provider declares no
 * floor of its own. 10 bps: a vault share rate moves by accrued yield, not by
 * a market, so the distance between quote and landing is small; the same
 * figure Veda and Jupiter Lend declare for the same kind of instrument.
 */
export const EARN_PRODUCTION_DEPOSIT_DEFAULT_TOLERANCE_BPS = 10;

/**
 * The floor policy a deposit build ENFORCES for one provider in one
 * environment: the one answer to "does this build need `minSharesOut`". The
 * catalogue publishes it as `depositSlippage`; core preparation derives the
 * enforceable floor from the live quote and the selected tolerance.
 *
 * Cluster first: a floor the row's program cannot enforce is no floor, so a
 * Kamino row hosted on a cluster whose kvault build lacks
 * `deposit_with_min_shares_out` (devnet, per `KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT`)
 * answers null and the build takes the legacy instruction. Then capability: an
 * asynchronous next-NAV subscription that cannot encode a floor returns null
 * rather than advertising protection it cannot enforce. Then the provider: a
 * builder that refuses an implicit floor requires one in every environment.
 * Then the environment: every production deposit carries a caller-chosen share
 * floor derived from the live quote, because without one a vault deposit
 * accepts any number of shares (the pinned Kamino SDK builds the legacy
 * instruction). Only a sandbox deposit into a provider with no policy of its
 * own takes the live rate.
 *
 * `hostCluster` is the cluster the row's vault lives on. Callers holding the
 * catalogue row pass `host_cluster`; when omitted, the environment's own
 * cluster (`CLUSTER_BY_SDP_ENVIRONMENT`) stands in, which is the cluster a
 * deposit from that environment executes on.
 */
export function earnDepositSlippagePolicy(
  provider: string,
  environment: SdpEnvironment,
  hostCluster?: SolanaCluster
): EarnSlippageFloor | null {
  const cluster = hostCluster ?? CLUSTER_BY_SDP_ENVIRONMENT[environment];
  if (provider === "kamino" && !KAMINO_KVAULT_DEPOSIT_FLOOR_SUPPORT[cluster]) return null;
  if (earnDepositFloorSupport(provider) === "unsupported") return null;
  const declared = earnDepositSlippageFloor(provider);
  if (declared) return declared;
  return environment === "production"
    ? { defaultToleranceBps: EARN_PRODUCTION_DEPOSIT_DEFAULT_TOLERANCE_BPS }
    : null;
}

/** Exit slippage-floor policy for an OPEN provider string — fails closed to none. */
export function earnWithdrawSlippageFloor(provider: string): EarnWithdrawSlippageFloor | null {
  return earnProviderDescriptor(provider)?.withdrawSlippageFloor ?? null;
}

/**
 * Whether a provider's non-custodial vault deposit may be opened from a
 * project in `environment`: the environment's cluster
 * (`CLUSTER_BY_SDP_ENVIRONMENT`: sandbox is devnet, production is mainnet-beta)
 * must carry one of the provider's deployments. So a mainnet vault is
 * depositable from a production project only, whichever provider fronts it,
 * while sandbox keeps browsing the mirrored mainnet shelf read-only.
 *
 * Withdrawals deliberately do not consult this: an exit must remain open in
 * every environment where a position can exist. Fail-closed for an unknown
 * provider or environment.
 */
export function isVaultDirectDepositEnabled(environment: string, provider: string): boolean {
  if (!Object.hasOwn(CLUSTER_BY_SDP_ENVIRONMENT, environment)) return false;
  const descriptor = earnProviderDescriptor(provider);
  if (!descriptor) return false;
  // SAFETY: `Object.hasOwn` just proved `environment` is an `SdpEnvironment`.
  const cluster = CLUSTER_BY_SDP_ENVIRONMENT[environment as SdpEnvironment];
  return descriptor.deployedClusters.includes(cluster);
}

export type RampProviderSurfacing = boolean | "sandbox";

export const RAMP_PROVIDER_SURFACING: Readonly<Record<RampProviderId, RampProviderSurfacing>> = {
  moonpay: true,
  stripe: true,
};

export function isRampProviderSurfaced(provider: string, environment: SdpEnvironment): boolean {
  if (!Object.hasOwn(RAMP_PROVIDER_SURFACING, provider)) {
    return false;
  }
  const surfacing = RAMP_PROVIDER_SURFACING[provider as RampProviderId];
  return surfacing === true || (surfacing === "sandbox" && environment === "sandbox");
}

export function surfacedRampProviders(environment: SdpEnvironment): RampProviderId[] {
  return RAMP_PROVIDERS.filter((provider) => isRampProviderSurfaced(provider, environment));
}

export const ORGANIZATION_PROVIDER_FAMILIES = ["custody", "ramps", "earn"] as const;
export type OrganizationProviderFamily = (typeof ORGANIZATION_PROVIDER_FAMILIES)[number];

export interface OrganizationProviderOverrides {
  custody?: Partial<Record<CustodyProvider, boolean>>;
  ramps?: Partial<Record<RampProviderId, boolean>>;
}

export interface ProviderAvailabilityEntry {
  entitled: boolean;
  configured: boolean;
  enabled: boolean;
}

export interface OrganizationProviderAvailability {
  custody: Record<CustodyProvider, ProviderAvailabilityEntry>;
  ramps: Record<RampProviderId, ProviderAvailabilityEntry>;
  earn: Record<EarnProviderId, ProviderAvailabilityEntry>;
}

export interface OrganizationProviderEntitlements {
  custody: Record<CustodyProvider, boolean>;
  ramps: Record<RampProviderId, boolean>;
  earn: Record<EarnProviderId, boolean>;
}

export interface OrganizationProviderAvailabilityResponse {
  tier: OrganizationTier;
  providers: OrganizationProviderAvailability;
}

/**
 * Why the project provider rule refused a provider (or a custody mode) for a
 * project: the custody setup rule's reasons plus the staged-provider checks.
 * Carried as `details.reason` on the refusal and as `reason` in project
 * provider availability.
 */
export const PROJECT_PROVIDER_REFUSAL_REASONS = [
  ...CUSTODY_SETUP_REFUSAL_REASONS,
  "provider_not_in_release_channel",
  "provider_not_offered",
  "provider_not_configured",
] as const;
export type ProjectProviderRefusalReason = (typeof PROJECT_PROVIDER_REFUSAL_REASONS)[number];

const projectProviderRefusalReasonSchema = z.enum(PROJECT_PROVIDER_REFUSAL_REASONS);

/**
 * A ramps or Earn provider's availability for a project: available,
 * or unavailable with the first check that refused it.
 *
 * @param family - The provider family.
 * @param providers - The family's provider tuple.
 * @returns The family's entry schema, discriminated on `available`.
 */
function stagedProviderAvailabilityEntrySchema<
  const Family extends string,
  const Providers extends readonly string[],
>(family: Family, providers: Providers) {
  return z.discriminatedUnion("available", [
    z.object({
      family: z.literal(family),
      provider: z.enum(providers),
      available: z.literal(true),
    }),
    z.object({
      family: z.literal(family),
      provider: z.enum(providers),
      available: z.literal(false),
      reason: projectProviderRefusalReasonSchema,
    }),
  ]);
}

/**
 * One provider's availability for a project. Custody entries carry the custody
 * modes the project may set the provider up in (`[]` = none) and, for every
 * other mode, the first check that refused it; every other family carries
 * whether the project may use the provider and, when not, why.
 */
export const custodyProviderAvailabilityEntrySchema = z.object({
  family: z.literal("custody"),
  provider: z.enum(CUSTODY_PROVIDERS),
  modes: z.array(z.enum(CUSTODY_MODES)),
  unavailableModes: z.array(
    z.object({
      mode: z.enum(CUSTODY_MODES),
      reason: projectProviderRefusalReasonSchema,
    })
  ),
});
export const rampProviderAvailabilityEntrySchema = stagedProviderAvailabilityEntrySchema(
  "ramps",
  RAMP_PROVIDERS
);

/**
 * An Earn provider's entry, naming only `providers` (see `integrationsSchemaFor`).
 *
 * @param providers - The Earn providers the entry may name.
 * @returns The Earn entry schema, discriminated on `available`.
 */
export function earnProviderAvailabilityEntrySchemaFor(providers: readonly EarnProviderId[]) {
  return stagedProviderAvailabilityEntrySchema("earn", providers);
}
export const earnProviderAvailabilityEntrySchema =
  earnProviderAvailabilityEntrySchemaFor(EARN_PROVIDERS);

export const projectProviderAvailabilityEntrySchema = z.discriminatedUnion("family", [
  custodyProviderAvailabilityEntrySchema,
  rampProviderAvailabilityEntrySchema,
  earnProviderAvailabilityEntrySchema,
]);

export type ProjectProviderAvailabilityEntry = z.infer<
  typeof projectProviderAvailabilityEntrySchema
>;

/**
 * Which published providers a project can use, in
 * `ORGANIZATION_PROVIDER_FAMILIES` order and each family's provider tuple order.
 * Providers outside the deployment's public API are omitted, and so are Earn
 * providers off the Earn shelf (`@sdp/types/earn-shelf`).
 */
export const projectProviderAvailabilitySchema = z.object({
  projectId: z.string(),
  environment: z.enum(SDP_ENVIRONMENTS),
  providers: z.array(projectProviderAvailabilityEntrySchema),
});

export type ProjectProviderAvailability = z.infer<typeof projectProviderAvailabilitySchema>;

/**
 * Whether an organization may use a family's providers when its settings carry
 * no override for them. A family that is on by default is turned off for one
 * organization with a `false` override per provider; a family that is off by
 * default needs a `true` override per provider. Earn takes no overrides: every
 * organization may use what the release channel and surfacing offer (ADR 0002).
 */
export const PROVIDER_FAMILY_DEFAULT_ENTITLEMENT = {
  custody: true,
  ramps: true,
  earn: true,
} as const satisfies Record<OrganizationProviderFamily, boolean>;

function resolveFamilyEntitlements<const Provider extends string>(
  providers: readonly Provider[],
  entitledByDefault: boolean,
  overrides?: Partial<Record<Provider, boolean>>
): Record<Provider, boolean> {
  // SAFETY: the entries are built from `providers`, so the keys are exactly `Provider`.
  return Object.fromEntries(
    providers.map((provider) => [provider, overrides?.[provider] ?? entitledByDefault])
  ) as Record<Provider, boolean>;
}

/**
 * The providers an organization may use: each family's default
 * (`PROVIDER_FAMILY_DEFAULT_ENTITLEMENT`) with the organization's overrides
 * applied. Earn has no overrides, so every Earn provider is entitled.
 */
export function resolveOrganizationProviderEntitlements(
  overrides: OrganizationProviderOverrides | undefined
): OrganizationProviderEntitlements {
  const defaults = PROVIDER_FAMILY_DEFAULT_ENTITLEMENT;
  return {
    custody: resolveFamilyEntitlements(CUSTODY_PROVIDERS, defaults.custody, overrides?.custody),
    ramps: resolveFamilyEntitlements(RAMP_PROVIDERS, defaults.ramps, overrides?.ramps),
    earn: resolveFamilyEntitlements(EARN_PROVIDERS, defaults.earn),
  };
}
