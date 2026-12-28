import { z } from "zod";
import type { CountryCode } from "./countries";
import type {
  EarnStrategy,
  EarnVaultPosition,
  EarnVaultPositionsPage,
  EarnWalletPosition,
  EarnWalletPositionSummary,
  EarnWalletStrategyTotal,
  EarnWalletTokenTotal,
} from "./earn";
import type { EarnCachedVaultComposition } from "./earn-composition";

/**
 * The API withholds earnings when the ledger changed within this long
 * before the live read, or during it. A lagging balance could turn a
 * transfer into a gain or loss. The margin also absorbs clock skew
 * between the API and the database.
 */
export const LIVE_READ_LEDGER_MARGIN_MS = 30_000;

/** The issuer's own onboarding destination for a wallet a deposit gate rejected. */
export interface EarnDepositEligibilityOnboarding {
  /** The issuer's display name, quoted where the dashboard points at onboarding. */
  label: string;
  /** The issuer's onboarding URL the dashboard links. */
  url: string;
}

/**
 * A strategy's jurisdiction screening rules, as ISO 3166-1 alpha-2 lists, so a
 * caller can screen its own customers. They describe the strategy, not the
 * caller's access: `capabilities.deposit` answers that.
 * `provider_terms`: read from the provider's and the strategy's terms.
 * `provider_screens`: the provider's own KYC/KYB decides; only sanctioned
 * countries are listed. `unreviewed`: SDP hasn't read the terms; only sanctioned
 * countries are listed.
 */
export interface EarnStrategyJurisdictionRules {
  basis: "provider_terms" | "provider_screens" | "unreviewed";
  /** Where an owner may not be located, resident or organized; always includes sanctioned countries. */
  prohibited: CountryCode[];
  /** Open only to qualified, professional or accredited investors. */
  qualifiedOnly: CountryCode[];
}

/** A strategy with explicit rate provenance and adapter capabilities. */
export interface EarnCoreStrategy extends EarnStrategy {
  /** Discovery only. */
  jurisdictionRules?: EarnStrategyJurisdictionRules;
  /** Cached public holdings and optional redemption details; only discovery populates it, absent before a successful observation. */
  composition?: EarnCachedVaultComposition;
  rate: {
    /** Decimal fraction, for example 0.062 means 6.2 percent APY. */
    value: string | null;
    measure: "apy";
    basis: "provider_reported";
    /** Null for legacy rates whose observation time is unknown. */
    observedAt: string | null;
    source: { provider: string; providerReference: string };
  };
  /** Adapter support is separate from per-wallet transaction admission. */
  capabilities: {
    deposit: boolean;
    withdraw: boolean;
    /**
     * The issuer's onboarding destination when a live wallet eligibility check
     * gates deposits. Null means the provider has no eligibility gate. The same
     * capability both enables the dashboard preflight and supplies its guidance.
     * Optional since an API-only rollback omits the field entirely; a response
     * without it is an ungated shelf, not an unreadable one.
     */
    depositEligibilityOnboarding?: EarnDepositEligibilityOnboarding | null;
    /**
     * Why `deposit` is false: `region_unavailable` means the organization's
     * declared jurisdiction is outside what the strategy's provider terms admit.
     */
    depositUnavailableReason?: "catalogue_only" | "adapter_unavailable" | "region_unavailable";
  };
}

/** A discovery row passed to deposit controls, including its admission capabilities. */
export type EarnStrategyWithCapabilities = EarnStrategy & Pick<EarnCoreStrategy, "capabilities">;

/** The paginated catalogue of validated, ingested strategies. */
export interface EarnDiscoveryResponse {
  strategies: EarnCoreStrategy[];
  total: number;
  page: number;
  pageSize: number;
}

/** A holding's funding identity, independent of the product using Earn. */
export type EarnPositionSource = { walletId: string } | { ownerAddress: string };

/** Proportional accounting for the tracked strategy and owner. */
export interface EarnPositionAttribution {
  sdpShares: string;
  externalShares: string;
  sdpIntermediateAmount: string;
  externalIntermediateAmount: string;
  sdpTokenValue: string;
  externalTokenValue: string;
  lifetimeEarned: string | null;
}

/** One live holding, using the existing stable position ID. */
export interface EarnCorePosition extends Omit<EarnVaultPosition, "custodyWalletId" | "createdAt"> {
  source: EarnPositionSource;
  /** Absent when the catalogue no longer contains the held instrument. */
  strategyId?: string;
  /** Discovery cannot infer when an untracked wallet acquired the holding. */
  createdAt: string | null;
  discovered?: boolean;
  /** Unknown acquisition history withholds earned amounts, including after import. */
  costBasisKnown: boolean;
  /**
   * Net principal for this holding period. Subtract only the SDP share of payouts.
   */
  costBasis: string | null;
  /**
   * The SDP share of live value minus costBasis for this period.
   * Null whenever either one is unknown, or while a movement
   * that just settled may be missing from the live value.
   */
  earned: string | null;
  /** First deposit of the current period. Absent when costBasis is null. */
  periodStartedAt?: string;
  /** Absent while ownership or valuation cannot be reconciled. */
  attribution?: EarnPositionAttribution;
  /** Slot floor for refreshing the funding balance alongside this holding. */
  balanceReadContext?: EarnVaultPositionsPage["balanceReadContext"];
}

/** One deposit token's totals, with the ledger figures behind earned yield. */
export interface EarnCoreTokenTotal extends EarnWalletTokenTotal {
  /** The attributed part of the complete wallet value, when reconciled. */
  sdpTokenValue?: string;
  /** Total net principal. Null while coverage is unknown or a counted holding's is null. */
  costBasis: string | null;
  /** Total earned. Null under the same rule, or while the live total is unavailable. */
  earned: string | null;
}

/** Untracked positions have no known acquisition date. */
export interface EarnCoreSummaryPosition extends Omit<EarnWalletPosition, "createdAt"> {
  createdAt: string | null;
  discovered?: boolean;
}

/** Dashboard-only, project-scoped ledger history. Never added to live totals. */
export const customerLedgerSchema = z.object({
  tracked: z
    .boolean()
    .optional()
    .describe(
      "False for observed holdings with no SDP position ledger. Only tracked positions contribute settled amounts."
    ),
  id: z.string(),
  ownerAddress: z.string(),
  provider: z.string(),
  providerReference: z.string(),
  label: z.string(),
  tokenMint: z.string(),
  deposits: z.string().nullable(),
  withdrawals: z.string().nullable(),
  earned: z.string().nullable(),
  pending: z.boolean(),
  firstActivity: z.string().nullable(),
  lastActivity: z.string().nullable(),
});
export type CustomerLedger = z.infer<typeof customerLedgerSchema>;
export const customerReferenceSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
export const customerHistorySchema = z.object({
  positions: z.array(customerLedgerSchema),
  references: z.record(z.string(), z.string()),
});

const customerNetworkFeeSchema = z.object({
  actual: z.string().describe("SOL paid on chain, failed transactions included."),
  quoted: z
    .string()
    .describe(
      "SOL quoted before signing for landed transactions with no recorded fee. It isn't added to actual."
    ),
});

/** Dashboard-only totals for one reporting period. A gap is counted in `coverage`, never as zero. */
export const customerTotalsSchema = z.object({
  totalsByToken: z
    .array(
      z.object({
        tokenMint: z.string(),
        deposits: z.string().describe("Deposits settled in the period, in this token."),
        withdrawals: z.string().describe("Withdrawals settled in the period, in this token."),
      })
    )
    .describe(
      "One entry per deposit token in positions tracked in Customers. Amounts are zero when nothing settled for those positions in the period."
    ),
  networkFees: z
    .object({
      wallet: customerNetworkFeeSchema.describe("Paid by the customer's own wallet."),
      partner: customerNetworkFeeSchema.describe("Paid by your fee payer."),
      sponsored: customerNetworkFeeSchema.describe("Paid by SDP."),
    })
    .describe(
      "Solana network fees by payer for all external wallets, including withdrawals from untracked positions. Excludes account rent. Recorded fees use the block time. Quoted and unknown fees use the UTC day SDP observed the outcome. Failed transactions count only when SDP knows they landed."
    ),
  coverage: z
    .object({
      unknownAmountCount: z
        .number()
        .int()
        .nonnegative()
        .describe(
          "Settled deposits and withdrawals whose amount is unknown, left out of the sums."
        ),
      quotedFeeCount: z
        .number()
        .int()
        .nonnegative()
        .describe("Landed transactions with a quoted fee only."),
      unknownFeeCount: z
        .number()
        .int()
        .nonnegative()
        .describe("Landed transactions with no recorded or quoted fee."),
      undatedFeeCount: z
        .number()
        .int()
        .nonnegative()
        .describe(
          "Recorded fees with no block time yet. They count in the sums only when you omit both from and to."
        ),
    })
    .describe("What the sums leave out or can't confirm."),
});
export type CustomerTotals = z.infer<typeof customerTotalsSchema>;

export const EARN_CUSTOMER_VIEWS = ["active", "closed", "all"] as const;
export type EarnCustomerView = (typeof EARN_CUSTOMER_VIEWS)[number];
export const EARN_CUSTOMER_STATUSES = ["active", "closed"] as const;
export type EarnCustomerStatus = (typeof EARN_CUSTOMER_STATUSES)[number];
export const EARN_CUSTOMER_VIEW_STATUSES: Record<EarnCustomerView, readonly EarnCustomerStatus[]> =
  {
    active: ["active"],
    closed: ["closed"],
    all: EARN_CUSTOMER_STATUSES,
  };
export const EARN_CUSTOMER_STATUS_HOLDS_POSITIONS = {
  active: true,
  closed: false,
} as const satisfies Record<EarnCustomerStatus, boolean>;

export const earnCustomerAmountSchema = z.object({
  tokenMint: z.string(),
  value: z
    .string()
    .nullable()
    .describe("Signed decimal sum in this token. Null when any amount it adds is unknown."),
});
export type EarnCustomerAmount = z.infer<typeof earnCustomerAmountSchema>;
export const earnCustomerStrategySchema = z.object({
  provider: z.string(),
  providerReference: z.string(),
  label: z.string(),
});
export type EarnCustomerStrategy = z.infer<typeof earnCustomerStrategySchema>;
export const earnCustomerStrategyCountSchema = earnCustomerStrategySchema.extend({
  tokenMint: z.string(),
  walletCount: z.number().int().nonnegative(),
});
export type EarnCustomerStrategyCount = z.infer<typeof earnCustomerStrategyCountSchema>;
export const earnCustomerViewTotalsSchema = z.object({
  walletCount: z.number().int().nonnegative().describe("Wallets in this view."),
  deposits: z
    .array(earnCustomerAmountSchema)
    .describe("Finalized deposits of the view's tracked records, by token."),
  earned: z
    .array(earnCustomerAmountSchema)
    .describe(
      "Earnings of the view's records, by token. Null for a token with a pending, untracked or unknown record, or an open holding with no record."
    ),
  strategies: z
    .array(earnCustomerStrategyCountSchema)
    .describe("Strategies the view's wallets hold or held, with how many of its wallets each has."),
  parIntermediatePositionCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Open holdings in this view that hold intermediate tokens."),
});
export type EarnCustomerViewTotals = z.infer<typeof earnCustomerViewTotalsSchema>;

export interface EarnCustomer {
  ownerAddress: string;
  reference: string | null;
  status: EarnCustomerStatus;
  strategies: EarnCustomerStrategy[];
  positions: EarnCoreSummaryPosition[];
  history: CustomerLedger[];
}

export interface EarnCustomersResponse {
  customers: EarnCustomer[];
  total: number;
  nextCursor: string | null;
}

/** Summary values retain their units and unknown discovered acquisition dates. */
export interface EarnCorePositionSummary
  extends Omit<EarnWalletPositionSummary, "totalsByStrategy" | "totalsByToken"> {
  customerHistory?: z.infer<typeof customerHistorySchema>;
  customerTotals?: Record<EarnCustomerView, EarnCustomerViewTotals>;
  costBasisCoverage: "complete" | "unknown";
  unknownCostBasisPositionCount: number;
  totalsByStrategy: Array<
    Omit<EarnWalletStrategyTotal, "positions" | "totalsByToken"> & {
      positions?: EarnCoreSummaryPosition[];
      totalsByToken: EarnCoreTokenTotal[];
    }
  >;
  totalsByToken: EarnCoreTokenTotal[];
}

/** One page of visible positions and an optional complete-scope summary. */
export interface EarnPositionsResponse {
  positions: EarnCorePosition[];
  hasMore: boolean;
  nextCursor: string | null;
  balanceReadContext?: EarnVaultPositionsPage["balanceReadContext"];
  /** Complete selected scope, never a total over only the current page. */
  summary?: EarnCorePositionSummary;
  /** Previously unseen onchain holdings are not imported by this read. */
  coverage: "sdp_tracked_positions" | "integrated_catalogue_positions";
  discovery?: {
    strategyCount: number;
    /** Strategies with missing or unavailable live observations, never assumed empty. */
    unavailableStrategyCount: number;
  };
}
