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

/** A strategy with explicit rate provenance and adapter capabilities. */
export interface EarnCoreStrategy extends EarnStrategy {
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
     * The provider gates MONEY-IN on a live issuer check of the receiving
     * wallet (`supportsDepositEligibility`), so a dashboard runs that preflight
     * before review and a deposit fails closed on it. A provider without the
     * capability is simply not eligibility-gated.
     */
    depositEligibilityGate: boolean;
    /**
     * Why `deposit` is false: `region_unavailable` means the organization's
     * declared jurisdiction is outside what the strategy's provider terms admit.
     */
    depositUnavailableReason?: "catalogue_only" | "adapter_unavailable" | "region_unavailable";
  };
}

/** The paginated catalogue of validated, ingested strategies. */
export interface EarnDiscoveryResponse {
  strategies: EarnCoreStrategy[];
  total: number;
  page: number;
  pageSize: number;
}

/** A holding's funding identity, independent of the product using Earn. */
export type EarnPositionSource = { walletId: string } | { ownerAddress: string };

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
   * Net principal in the deposit token (`tokenMint`): finalized deposits minus
   * observed withdrawal payouts, negative once payouts exceed deposits. Null,
   * never zero, while the ledger can't state it exactly.
   */
  costBasis: string | null;
  /**
   * The holding's live value (`tokenValue` plus any `parIntermediate.tokenValue`)
   * minus `costBasis`. Null whenever either one is unknown, or while a movement
   * that just settled may be missing from the live value.
   */
  earned: string | null;
  /** Slot floor for refreshing the funding balance alongside this holding. */
  balanceReadContext?: EarnVaultPositionsPage["balanceReadContext"];
}

/** One deposit token's totals, with the ledger figures behind earned yield. */
export interface EarnCoreTokenTotal extends EarnWalletTokenTotal {
  /** Total net principal. Null while coverage is unknown or a counted holding's is null. */
  costBasis: string | null;
  /** Total earned. Null under the same rule, or while the live total is unavailable. */
  earned: string | null;
}

/** Summary values retain their units and unknown discovered acquisition dates. */
export interface EarnCorePositionSummary
  extends Omit<EarnWalletPositionSummary, "totalsByStrategy" | "totalsByToken"> {
  costBasisCoverage: "complete" | "unknown";
  unknownCostBasisPositionCount: number;
  totalsByStrategy: Array<
    Omit<EarnWalletStrategyTotal, "positions" | "totalsByToken"> & {
      positions?: Array<
        Omit<EarnWalletPosition, "createdAt"> & {
          createdAt: string | null;
          discovered?: boolean;
        }
      >;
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
