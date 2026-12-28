import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { CounterpartyEntityType } from "@sdp/types/counterparties";
import type {
  EarnApyType,
  EarnDepositTokenSymbol,
  EarnLiquidityTerm,
  EarnMovementDirection,
  EarnStrategyRiskMetadata,
  EarnStrategySourceKind,
  EarnVaultPositionIntermediate,
} from "@sdp/types/earn";
import type { EarnVaultComposition } from "@sdp/types/earn-composition";
import type { EarnDepositEligibilityOnboarding } from "@sdp/types/earn-core";
import type { EarnDepositEligibility } from "@sdp/types/earn-deposit-eligibility";
import type {
  EarnProviderRedemptionMode,
  EarnProviderSettlementObservation,
} from "@sdp/types/earn-provider-orders";
import type { EarnProviderId } from "@sdp/types/provider-access";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { SdpEarnError } from "./errors";

/**
 * Runtime context for catalogue/quote/execute calls. Providers read their own
 * credentials from `env` keyed by `environment`; the route handler resolves
 * `environment` (it depends on AppContext) and passes plain values so the
 * provider stays AppContext-free. Same shape as `RampRuntimeContext` in
 * @sdp/payments, but named `environment` to match the rest of Earn.
 */
export interface EarnRuntimeEnvironment {
  /**
   * WisdomTree Connect credentials, PACKED as one JSON value per environment:
   * `{"clientId","clientSecret","username","password"}` — the OAuth2 password
   * grant needs all four, and the env-key vocabulary is one `<PROVIDER>_API_KEY`
   * per environment (see the drift test in apps/sdp-api). Parsed and validated
   * in providers/wisdomtree/connect.ts; a missing or malformed value throws
   * PROVIDER_NOT_CONFIGURED before any network call.
   */
  WISDOMTREE_API_KEY?: string;
  WISDOMTREE_SANDBOX_API_KEY?: string;
  /** Read-only WisdomTree Fund Data key, independent of Connect OAuth. */
  WISDOMTREE_DATASPAN_API_KEY?: string;
  /** Optional read-only Veda partner API key: mainnet vault TVL. */
  VEDA_API_KEY?: string;
}

export interface EarnRuntimeContext {
  env: EarnRuntimeEnvironment;
  environment: SdpEnvironment;
  /**
   * The endpoint an on-chain CATALOGUE read of `cluster` uses, or null when the
   * deployment has none for it. The API answers from that cluster's managed
   * RPC pool and never from a process default, so a catalogue pass walking
   * both environments in one process can never read one cluster for the other
   * (see `resolveCatalogueRpcUrl` in ./solana-rpc). Absent outside the
   * catalogue sync: quotes and builds take their endpoint from the executing
   * client's injected resolver instead.
   */
  catalogueRpcUrl?: (cluster: SolanaCluster) => string | null;
}

/** API-owned deadline and retry boundary for one unsigned build or provider read. */
export type EarnVaultOperationRunner = <T>(
  label: string,
  operation: (assertActive: () => void) => Promise<T>
) => Promise<T>;

/** Resolves an endpoint only after proving it serves the requested cluster. */
export type EarnProvenRpcResolver = (
  ctx: EarnRuntimeContext,
  cluster: SolanaCluster
) => Promise<string>;

/**
 * Static support a provider declares up front (before any live call): which
 * stablecoin symbols it can take deposits in and which strategy shapes it
 * fronts. Consumed by catalogue-sync validation — a snapshot reported by
 * `listStrategies` that falls outside this envelope is provider drift, not a
 * strategy to persist (see `isStrategyWithinDeclaredSupport`). Declared in
 * symbols, not mints, because the declaration is cluster-agnostic; the
 * helper bridges to the mint addresses the runtime speaks. Unlike ramp rail
 * support there is no committed dump/distill snapshot for Earn yet.
 */
export interface EarnDeclaredStrategySupport {
  sourceKinds: readonly EarnStrategySourceKind[];
  depositTokens: readonly EarnDepositTokenSymbol[];
}

/** Live catalogue row as reported by the provider, pre-persistence. */
export interface ProviderStrategySnapshot {
  providerReference: string;
  name: string;
  sourceKind: EarnStrategySourceKind;
  underlyingSource?: string;
  depositMints: string[];
  shareMint?: string;
  apyType: EarnApyType;
  currentApy?: string;
  /** When SDP observed this provider-reported rate, preserved across mirrors. */
  rateObservedAt?: string;
  liquidityTerm: EarnLiquidityTerm;
  redemptionDelayDays?: number;
  riskMetadata?: EarnStrategyRiskMetadata;
  /**
   * The cluster this strategy's instrument lives on. REQUIRED — every provider
   * must state it rather than let the sync assume the environment's own
   * cluster, because that assumption is exactly what a single-cluster provider
   * catalogued into the wrong environment would violate silently (see
   * `EarnStrategy` in @sdp/types). Kamino answers per data source:
   * `mainnet-beta` from the REST shelf
   * in production, `devnet` from the on-chain read elsewhere — and that second
   * one is measured (genesis hash) rather than inferred from the environment,
   * which is the whole point of this field.
   */
  hostCluster: SolanaCluster;
}

/**
 * Every provider supplies a strategy catalogue. Deposit, withdrawal,
 * settlement and onboarding capabilities extend this contract and are
 * detected by method presence in capabilities.ts. The API owns persistence
 * and passes resolved runtime inputs to the provider.
 */
export interface EarnVaultProvider {
  provider: EarnProviderId;
  declaredSupport: EarnDeclaredStrategySupport;
  /** Live strategy catalogue; synced into `earn_strategies` by the API. */
  listStrategies(ctx: EarnRuntimeContext): Promise<ProviderStrategySnapshot[]>;
}

/** Recorded source identity used to look up an asynchronous provider delivery. */
export interface EarnProviderSettlementInput {
  providerReference: string;
  owner: string;
  sourceSignature: string;
  direction: EarnMovementDirection;
}

/** Provider-correlated delivery candidate; chain verification still establishes settlement. */
export interface EarnProviderSettlementCandidate {
  sourceSignature: string;
  owner: string;
  destinationSignature: string | null;
  tokenMint: string;
  /** Exact provider-reported output in token units; any observed delta must equal it. */
  expectedAmount?: string;
  programAddress: string;
  requiredAccount: string;
  phase: "processing" | "recovery_required";
  /** Safe diagnostics for an observation that cannot yet propose a receipt. */
  observation?: EarnProviderSettlementObservation;
}

/**
 * Correlates a source transaction with the provider's eventual Solana delivery.
 * The API verifies chain finality, program identity and the recipient's token
 * delta before a candidate can settle money.
 */
export interface EarnProviderSettlementProvider extends EarnVaultProvider {
  readProviderSettlement(
    ctx: EarnRuntimeContext,
    input: EarnProviderSettlementInput
  ): Promise<EarnProviderSettlementCandidate>;
}

/**
 * The volatile half of a catalogue row: the numbers that move on their own
 * between syncs. Deliberately NOT a whole snapshot — a refresh may only update
 * figures, never a strategy's identity, mints, or liquidity terms, so nothing
 * on this shape can admit a vault the catalogue gate would refuse.
 */
export interface ProviderStrategyMetrics {
  /** Must match a `providerReference` the catalogue already holds. */
  providerReference: string;
  /** Latest APY as a decimal string; omitted when the provider has no rate. */
  currentApy?: string;
  /**
   * Volatile risk-metadata figures (TVL, holders, utilization). MERGED over the
   * stored metadata rather than replacing it, so slow-moving fields the
   * catalogue sync owns — curator above all — survive a refresh that does not
   * report them.
   */
  riskMetadata?: EarnStrategyRiskMetadata;
}

/**
 * Optional capability: rates fresh enough to quote.
 *
 * The catalogue sync runs hourly because catalogue DRIFT is slow — a provider
 * onboarding or delisting a vault. Rates are not slow, and an hour-old APY on a
 * comparison table is a number a customer could act on wrongly. A provider that
 * can serve its whole shelf's live figures in a call or two implements this,
 * and a short-cadence pass refreshes only those figures in place.
 *
 * Why a write pass and not a live read at request time: the strategies route
 * reads exactly ONE source for the state it reports (ADR 0002 addendum), and
 * overlaying live numbers onto DB rows at read time would blend two. Freshness
 * comes from cadence instead, so the route stays a plain DB read and every
 * consumer — API, dashboard, a partner's own cache — sees the same figures.
 *
 * Discovered via `supportsLiveMetrics` (capabilities.ts), never provider-id
 * checks. A provider that would need one request per vault should NOT implement
 * this; the pass would cost more than the staleness it removes.
 */
export interface EarnLiveMetricsProvider extends EarnVaultProvider {
  /**
   * Current figures for every strategy this provider lists. Returning a
   * reference the catalogue does not hold is harmless — the refresh updates
   * existing rows and never inserts.
   */
  listStrategyMetrics(ctx: EarnRuntimeContext): Promise<ProviderStrategyMetrics[]>;
}

/**
 * The build-failure vocabulary every vault-direct provider package raises on
 * its own error class (`SdpVedaError`, `SdpKaminoError` and the rest), so the
 * API answers a code the same way whichever provider raised it. The API
 * classifies every member in `vault-refusals.ts`. Separate from
 * `SdpEarnError`'s catalogue taxonomy on purpose: an instruction-builder
 * failure must not look like a provider outage to code matching on that class.
 */
export type VaultProviderErrorCode =
  /** The vault's capacity or per-deposit maximum would be exceeded. */
  | "DEPOSIT_LIMIT_EXCEEDED"
  /** The owner holds fewer shares than requested, independent of route liquidity. */
  | "WITHDRAWAL_LIMIT_EXCEEDED"
  /** A caller amount that is malformed, zero, over-precise, or out of range. */
  | "INVALID_AMOUNT"
  /** The vault refuses this deposit right now (paused, capped, asset off). */
  | "DEPOSIT_REFUSED"
  /** The vault refuses this exit right now (paused, locked, restricted). */
  | "WITHDRAW_REFUSED"
  /** The provider refuses this redemption request or its cancellation. */
  | "REDEMPTION_REFUSED"
  /** The vault requires an external compliance approval SDP does not implement. */
  | "COMPLIANCE_APPROVAL_REQUIRED"
  /** Queue discount/deadline values are invalid, or cancellation is too early. */
  | "INVALID_QUEUE_PARAMETERS"
  /** The named queue request is already closed or does not exist. */
  | "WITHDRAWAL_REQUEST_NOT_FOUND"
  /** Vault, asset or position state could not be read on this cluster. */
  | "VAULT_UNREADABLE"
  /** A provider redemption request could not be read. */
  | "REQUEST_UNREADABLE"
  /** The owner's position could not be read. */
  | "POSITION_UNREADABLE"
  /** The swap a deposit or exit depends on won't route (no route for the pair or amount). */
  | "SWAP_REFUSED"
  /** The swap a deposit or exit depends on came back unusable. */
  | "SWAP_UNAVAILABLE"
  /** SDP has no confirmed deployment for the cluster in play. */
  | "DEPLOYMENT_NOT_CONFIGURED"
  /** The instrument does not exist on the requested cluster. */
  | "CLUSTER_UNSUPPORTED"
  /** The vault's configuration cannot be expressed by SDP's deposit contract. */
  | "UNSUPPORTED_VAULT"
  /** The live deployment does not satisfy what SDP requires of it. */
  | "INCOMPATIBLE_DEPLOYMENT"
  /** An instruction or account named a program that is not this cluster's. */
  | "PROGRAM_MISMATCH"
  /** The live mint does not match SDP's measured registry. */
  | "MINT_MISMATCH";

/**
 * One provider's subset of `VaultProviderErrorCode`. Declaring a provider's
 * codes through this makes a code outside the shared vocabulary a compile
 * error instead of a status the API silently answers with a 500.
 */
export type VaultProviderErrorCodeOf<Code extends VaultProviderErrorCode> = Code;

/**
 * The swap seam an execution package builds through, injected by the API:
 * Ondo's USDC to USDY swap and Hastra's wYLDS to USDC exit leg.
 *
 * The API already owns a reviewed trust boundary for admitting Jupiter's
 * response-controlled instructions into a transaction a wallet authorizes
 * wholesale (`apps/sdp-api/src/services/earn/jupiter-swap.service.ts`).
 * Injecting it as a port keeps that boundary single-owner, so no package
 * re-implements instruction admission, and keeps execution packages free of
 * Jupiter credentials. Unit tests stub the port; smoke tests provide a live one.
 */
export interface EarnSwapPort {
  /**
   * Build an ExactIn swap as admitted, plan-vocabulary instructions.
   *
   * The implementation must guarantee what the API's swap service guarantees:
   * instructions only from the pinned aggregator/ATA programs, no signer other
   * than `owner` and an explicitly requested `payer`, the encoded amounts
   * matching `amount`/`slippageBps`, and a `minOutAmount` equal to the route's
   * guaranteed threshold.
   */
  buildSwapLeg(request: EarnSwapBuildRequest): Promise<EarnSwapLeg>;
  /** Price an ExactIn swap without building instructions (no owner needed). */
  quoteSwap(request: EarnSwapQuoteRequest): Promise<EarnSwapQuote>;
}

export interface EarnSwapQuoteRequest {
  cluster: SolanaCluster;
  inputMint: string;
  outputMint: string;
  /** ExactIn amount in the INPUT token's units, decimal string. */
  amount: string;
}

export interface EarnSwapBuildRequest extends EarnSwapQuoteRequest {
  /** The wallet that signs and receives; it also pays unless `payer` is set. */
  owner: string;
  /** Optional distinct payer for the setup accounts the route creates. */
  payer?: string;
  /** Tolerance the route encodes; the threshold it yields is the real floor. */
  slippageBps: number;
  /** Bound route account fan-out so a composed transaction still fits. */
  maxAccounts?: number;
}

export interface EarnSwapLeg {
  /** Setup + swap in execution order, already in the plan's own vocabulary. */
  instructions: EarnVaultInstruction[];
  lookupTableAddresses: string[];
  /** Quoted output at the live rate, OUTPUT token units, decimal string. */
  quotedAmount: string;
  /** The guaranteed output floor the instructions encode, OUTPUT token units. */
  minOutAmount: string;
  priceImpactPct: string;
  routeLabels: string[];
}

export interface EarnSwapQuote {
  /** Output at the live rate, OUTPUT token units, decimal string. */
  outAmount: string;
  priceImpactPct: string;
}

/**
 * One account slot in a built instruction.
 *
 * `role` mirrors `@solana/kit`'s `AccountRole` numeric enum (0 readonly,
 * 1 writable, 2 readonly-signer, 3 writable-signer) WITHOUT importing it: this
 * package's single dependency is `@sdp/types`, and taking `@solana/kit` here
 * would put a chain SDK inside the hourly catalogue cron. The numbers are the
 * wire format, and the provider client re-labels them at its own boundary.
 */
export interface EarnVaultAccountRef {
  address: string;
  role: number;
}

/** The Anchor name and zero-based account index of the owner's deposit token account. */
export interface EarnVaultDepositSource {
  programAddress: string;
  name: string;
  slot: number;
}

/** One built instruction, as plain data. `data` is base64. */
export interface EarnVaultInstruction {
  programAddress: string;
  accounts: EarnVaultAccountRef[];
  data: string;
}

/**
 * Unsigned work for a non-custodial vault, ready for the API to compile.
 *
 * `instructions` is one complete transaction. Vault execution rejects final
 * signed bytes that exceed Solana's packet limit.
 */
export interface EarnVaultTransactionPlan {
  /** Already verified provider signatures bind this exact message. It cannot be recomposed. */
  providerTransaction?: {
    transactionBase64: string;
    /** Lookup contents already read to verify this immutable message. */
    resolvedLookupTables: Record<string, string[]>;
    additionalSigners: readonly string[];
    /** Conservative upper bound, proven against the managed pool after the build. */
    lastValidBlockHeight: string;
  };
  cluster: SolanaCluster;
  instructions: EarnVaultInstruction[];
  /** Address lookup tables the caller should apply when compiling. */
  lookupTables: string[];
  /** Use only when a plan without required tables exceeds the packet limit. */
  lookupTableIfOversized?: string;
  /**
   * Asset addresses observed from the live vault state used to build this plan.
   *
   * Required so the execution layer can compare builder truth with catalogue
   * metadata before signing. Amount validation alone is insufficient: a stale
   * or poisoned catalogue row could otherwise apply policy and ledger labels to
   * one mint while the instructions actually move another.
   */
  assetIdentity: EarnVaultAssetIdentity;
  /**
   * The amounts the instructions above actually ENCODE, canonical to each
   * mint's own precision.
   *
   * Separate from the request because they need not be the same number: a chain
   * SDK converts decimals to mint atoms and typically FLOORS, so a request of
   * `1.0000009` against a six-decimal mint encodes `1.000000`. A provider that
   * refuses over-precise input (the right answer) still re-serialises here, so
   * `"1.500"` returns as `"1.5"`. Ledger these rather than the raw request: only
   * the builder knows the mint's decimals, and a movement row is a claim about
   * what moved on chain.
   */
  accepted?: EarnVaultAcceptedAmounts;
  /**
   * The builder observed the share account missing. An idempotent create can
   * still pay no rent if another transaction creates it first. This is a
   * planning claim, never proof of the payer or authority to refund rent.
   */
  createsShareAccount?: boolean;
}

/** Solana asset identity bound to an unsigned vault transaction plan. */
export interface EarnVaultAssetIdentity {
  /** Mint whose tokens the deposit instructions consume. */
  depositTokenMint: string;
  /** Mint whose receipt/share tokens the vault issues. */
  shareMint: string;
}

/** What a built plan encodes, per mint. All values are decimal strings. */
export interface EarnVaultAcceptedAmounts {
  /** Effective provider rail, including the builder default when omitted by the caller. */
  redemptionMode?: "standard" | "instant";
  amount?: string;
  minSharesOut?: string;
  shares?: string;
  /** Withdrawal slippage floor, in the deposit token's own units. */
  minAmountOut?: string;
}

export interface EarnVaultDepositInput {
  /** Vault address — the strategy's `providerReference`. */
  providerReference: string;
  /** Address whose tokens move and whose shares are minted. */
  owner: string;
  /** Deposit amount in the vault token's own units, as a decimal string. */
  amount: string;
  /** Minimum shares to accept, as a decimal string — slippage floor. */
  minSharesOut?: string;
  /**
   * Who funds rent for any account this plan must create, typically the share
   * ATA a first deposit needs.
   *
   * NOT the transaction fee payer. A provider SDK embeds this account INSIDE
   * the instruction accounts as writable+signer, so whoever is named here pays
   * a real, separate cost; the fee payer is set when SDP compiles the message.
   * Omitted means the `owner` funds it, which is what an owner-paid deposit
   * wants. SDP names an address here only when someone else pays: its Kora
   * sponsor under sponsorship, or the partner's caller-provided fee payer on
   * the wallet builds — and then the SAME address is also the fee
   * payer, so one extra signature covers both roles. See
   * docs/decisions/0002-earn-provider-pluggability.md.
   */
  rentPayer?: string;
}

export interface EarnVaultWithdrawInput {
  /** Provider-managed redemption rail; absent preserves the provider's ordinary route. */
  redemptionMode?: "standard" | "instant";
  providerReference: string;
  owner: string;
  /** Shares to redeem, as a decimal string. */
  shares: string;
  /**
   * Provider-specific refund hint. A build-time creation claim cannot prove
   * who paid for the live account. Kamino ignores this and retains share-ATA
   * rent for an explicit owner-authorized close. Providers must not treat an
   * unverified hint as attribution.
   */
  rentRefundTo?: string;
  /**
   * Who funds rent for any account this plan must create, typically the share
   * ATA a first deposit needs.
   *
   * NOT the transaction fee payer. A provider SDK embeds this account INSIDE
   * the instruction accounts as writable+signer, so whoever is named here pays
   * a real, separate cost; the fee payer is set when SDP compiles the message.
   * Omitted means the `owner` funds it, which is what an owner-paid deposit
   * wants. SDP names an address here only when someone else pays: its Kora
   * sponsor under sponsorship, or the partner's caller-provided fee payer on
   * the wallet builds — and then the SAME address is also the fee
   * payer, so one extra signature covers both roles. See
   * docs/decisions/0002-earn-provider-pluggability.md.
   */
  rentPayer?: string;
  /**
   * Minimum deposit-token amount to accept for those shares — the exit's
   * slippage floor, in the deposit token's own units. Optional: a vault exit
   * (Veda, Jupiter Lend) encodes no floor without one, while a market-swap
   * exit (Ondo, Hastra) refuses its absence rather than inventing one.
   */
  minAmountOut?: string;
}

export interface EarnVaultWithdrawQuoteInput {
  /** Vault address — the position's `providerReference`. */
  providerReference: string;
  /** Shares to redeem, as a decimal string. */
  shares: string;
}

/**
 * One provider's answer to "what would redeeming these shares pay right now".
 * The exit twin of `EarnVaultDepositQuote`, and used the same way: a caller
 * derives a truthful `minAmountOut` floor from `assetsOut` minus a chosen
 * tolerance, so the floor tracks the LIVE rate instead of assuming one.
 */
export interface EarnVaultWithdrawQuote {
  /** Charge already deducted from assetsOut, in deposit tokens. Use "0" only for a known zero. */
  providerFee?: string;
  /** Share balance that clears the route minimum across the quoted rate range. */
  minimumRemainingShares?: string;
  /** Deposit-token amount at the live rate, decimal string at token scale. */
  assetsOut: string;
  /** The deposit token's decimals — the scale a floor must be quantized to. */
  assetDecimals: number;
  /** Conditions the provider reports would block this exit, empty when none. */
  blockingIssues: readonly EarnVaultDepositQuoteIssue[];
}

/** The vault whose independently available exit routes are read. */
export interface EarnVaultWithdrawalOptionsInput {
  providerReference: string;
}

/** Asset-specific limits the provider's queued exit enforces. */
export interface EarnVaultQueuedWithdrawalTerms {
  assetMint: string;
  allowWithdrawals: boolean;
  /** Delay between request creation and the first instant a solver may fulfil it. */
  secondsToMaturity: number;
  /** Minimum cancellation window after maturity. */
  minimumSecondsToDeadline: number;
  /** Maximum cancellation window after maturity accepted by the queue program. */
  maximumSecondsToDeadline: number;
  minimumDiscountBps: number;
  maximumDiscountBps: number;
  /** Minimum request size, canonical to the vault share mint. */
  minimumShares: string;
  shareDecimals: number;
}

/** Independently reported exit routes. The provider never chooses one for the caller. */
export interface EarnVaultWithdrawalOptions {
  providerRedemptionModes?: readonly ("standard" | "instant")[];
  /**
   * The direct withdrawal builder pays assets atomically with the share
   * redemption. Mutually exclusive with `providerOrder`: the latter only opens
   * a provider order whose payout settles later.
   */
  instant: boolean;
  /**
   * The direct withdrawal builder transfers shares into a provider-managed
   * redemption order, and the provider pays assets later in a separate
   * settlement. This is not the cancellable on-chain queue described by
   * `queued`/`queueAsset`.
   */
  providerOrder: boolean;
  queued: boolean;
  /** Queue authority when the provider exposes a queued exit; null for direct-only providers. */
  withdrawAuthority: string | null;
  queueState: string | null;
  /** Null when the SDP-facing asset has no queue configuration. */
  queueAsset: EarnVaultQueuedWithdrawalTerms | null;
  /** Independent operator-completed par redemption, when available. */
  parRedemption: EarnVaultParRedemptionOptions | null;
}

export interface EarnVaultQueuedWithdrawalQuoteInput {
  providerReference: string;
  shares: string;
  discountBps: number;
  /** Seconds after maturity for which a solver may fulfil the request. */
  deadlineSeconds: number;
}

/** A pre-execution queue preview. It is not authoritative landed chain state. */
export interface EarnVaultQueuedWithdrawalQuote {
  assetMint: string;
  shares: string;
  shareDecimals: number;
  assets: string;
  assetDecimals: number;
  discountBps: number;
  /** Unix epoch seconds, serialized as a string to remain JSON-safe. */
  maturityTimestamp: string;
  /** Unix epoch seconds, serialized as a string to remain JSON-safe. */
  deadlineTimestamp: string;
  blockingIssues: readonly EarnVaultDepositQuoteIssue[];
}

export interface EarnVaultQueuedWithdrawalRequestInput extends EarnVaultQueuedWithdrawalQuoteInput {
  owner: string;
  /** Same sponsorship contract as vault deposits and instant withdrawals. */
  rentPayer?: string;
}

/** Intent metadata expected from the request transaction, before it lands. */
export interface EarnVaultQueuedWithdrawalExpectedRequest {
  assetMint: string;
  shares: string;
  assets: string;
  discountBps: number;
  maturityTimestamp: string;
  deadlineTimestamp: string;
}

/**
 * A queue-request transaction plus the deterministic request identity it names.
 * `expectedRequest` is an SDK preview; the landed account/event replaces it as
 * lifecycle truth after confirmation.
 */
export interface EarnVaultQueuedWithdrawalRequestPlan extends EarnVaultTransactionPlan {
  requestAddress: string;
  expectedRequest: EarnVaultQueuedWithdrawalExpectedRequest;
}

export interface EarnVaultQueuedWithdrawalCancelInput {
  providerReference: string;
  owner: string;
  requestAddress: string;
}

export interface EarnVaultQueuedWithdrawalRequestsInput {
  providerReference: string;
  owner: string;
}

export interface EarnVaultQueuedWithdrawalRequestInputByAddress {
  providerReference: string;
  requestAddress: string;
}

export type EarnVaultQueuedWithdrawalRequestStatus =
  | "pending"
  | "fulfillable"
  | "expiredCancelable"
  | "closedOrUnknown";

/** One still-open queue request, read from provider truth. */
export interface EarnVaultQueuedWithdrawalRequest {
  requestAddress: string;
  providerReference: string;
  owner: string;
  nonce: string;
  assetMint: string;
  shares: string;
  assets: string;
  creationTimestamp: string;
  maturityTimestamp: string;
  deadlineTimestamp: string;
  status: Exclude<EarnVaultQueuedWithdrawalRequestStatus, "closedOrUnknown">;
}

/** A queue cancellation and the live request it takes back, both from one read. */
export interface EarnVaultQueuedWithdrawalCancelPlan extends EarnVaultTransactionPlan {
  request: EarnVaultQueuedWithdrawalRequest;
}

export type EarnVaultQueuedWithdrawalRequestLookup =
  | {
      requestAddress: string;
      status: "closedOrUnknown";
      request: null;
    }
  | {
      requestAddress: string;
      status: Exclude<EarnVaultQueuedWithdrawalRequestStatus, "closedOrUnknown">;
      request: EarnVaultQueuedWithdrawalRequest;
    };

/** Finalized JSON receipt fields needed to identify log and inner instruction emitters. */
export interface EarnVaultQueuedWithdrawalReceipt {
  transaction: { message: { accountKeys: readonly string[] } };
  meta: {
    err: unknown;
    logMessages?: readonly string[] | null;
    loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] };
    innerInstructions?:
      | readonly {
          instructions: readonly { programIdIndex: number | bigint; data: string }[];
        }[]
      | null;
  };
}

export interface EarnVaultQueuedWithdrawalLifecycleResult {
  events: readonly EarnVaultQueuedWithdrawalLifecycleEvent[];
  /** A missing event rules out a close only when all emission paths were readable. */
  conclusive: boolean;
}

export interface EarnVaultQueuedWithdrawalLifecycleInput {
  providerReference: string;
  requestAddress: string;
  receipt: EarnVaultQueuedWithdrawalReceipt;
  logsReadable: boolean;
  shareDecimals: number;
  assetDecimals: number;
}

/**
 * Terms for an issuer/operator redemption that settles at par after the
 * owner's request transaction lands. Unlike `EarnVaultQueuedWithdrawalTerms`,
 * this route has no solver discount, maturity, or deadline: the provider
 * records one open request and an operator later completes the payout.
 */
export interface EarnVaultParRedemptionOptions {
  /** Token delegated/burned by the operator while completing the request. */
  intermediateMint: string;
  /** Token paid by the operator when the request completes. */
  assetMint: string;
  /**
   * Minimum share-sourced request, in the position share mint. Null while the
   * provider's rate is unavailable, which also blocks a share-sourced request.
   */
  minimumShares: string | null;
  /** Minimum request sourced from intermediate the owner already holds. */
  minimumIntermediateAmount: string;
  shareDecimals: number;
  assetDecimals: number;
  /** Whether the owner can revoke an open request before completion. */
  cancelable: boolean;
  /** True when completion requires a provider/operator transaction. */
  operatorSettled: true;
}

/**
 * What a par request redeems: position shares converted in the same
 * transaction, or intermediate the owner already holds outside any request
 * (a cancelled request's, for one).
 */
export type EarnVaultParRedemptionSource =
  | { shares: string; intermediateAmount?: undefined }
  | { intermediateAmount: string; shares?: undefined };

export type EarnVaultParRedemptionQuoteInput = {
  providerReference: string;
} & EarnVaultParRedemptionSource;

/** Informational preview for a par redemption request. */
export interface EarnVaultParRedemptionQuote {
  /** "0" for an intermediate-sourced request. */
  shares: string;
  shareDecimals: number;
  intermediateMint: string;
  intermediateAmount: string;
  assetMint: string;
  assets: string;
  assetDecimals: number;
  blockingIssues: readonly EarnVaultDepositQuoteIssue[];
}

export type EarnVaultParRedemptionRequestInput = EarnVaultParRedemptionQuoteInput & {
  owner: string;
  /** Same rent-payer contract as the other vault-direct builders. */
  rentPayer?: string;
};

export interface EarnVaultParRedemptionExpectedRequest {
  /** "0" for an intermediate-sourced request. */
  shares: string;
  intermediateMint: string;
  intermediateAmount: string;
  assetMint: string;
  assets: string;
}

export interface EarnVaultParRedemptionRequestPlan extends EarnVaultTransactionPlan {
  requestAddress: string;
  expectedRequest: EarnVaultParRedemptionExpectedRequest;
}

export interface EarnVaultParRedemptionCancelInput {
  providerReference: string;
  owner: string;
  requestAddress: string;
}

export interface EarnVaultParRedemptionRequestReadInput {
  providerReference: string;
  requestAddress: string;
}

/** Provider truth for the one currently open operator-redemption request. */
export interface EarnVaultParRedemptionRequest {
  requestAddress: string;
  providerReference: string;
  owner: string;
  intermediateMint: string;
  intermediateAmount: string;
}

export type EarnVaultParRedemptionRequestLookup =
  | { requestAddress: string; status: "closedOrUnknown"; request: null }
  | { requestAddress: string; status: "pending"; request: EarnVaultParRedemptionRequest };

/**
 * Context for authenticating one finalized par-redemption transaction.
 * `blockTime` comes from the finalized Solana transaction because Hastra's
 * Anchor events do not carry timestamps.
 */
export interface EarnVaultParRedemptionLifecycleInput {
  providerReference: string;
  requestAddress: string;
  logs: readonly string[] | null;
  blockTime: string | null;
  shareDecimals: number;
  assetDecimals: number;
}

export type EarnVaultParRedemptionLifecycleEvent =
  | {
      kind: "redemptionRequested";
      requestAddress: string;
      owner: string;
      intermediateMint: string;
      intermediateAmount: string;
      occurredAt: string;
    }
  | {
      kind: "redemptionCancelled";
      requestAddress: string;
      owner: string;
      intermediateMint: string;
      intermediateAmount: string;
      occurredAt: string;
    }
  | {
      kind: "redemptionFulfilled";
      requestAddress: string;
      owner: string;
      intermediateMint: string;
      intermediateAmount: string;
      assetsPaid: string;
      occurredAt: string;
    };

/**
 * Canonical lifecycle facts emitted by any asynchronous vault-exit provider.
 * Provider SDK types and provider-specific event metadata stop at the adapter.
 */
export type EarnVaultQueuedWithdrawalLifecycleEvent =
  | {
      kind: "withdrawalRequested";
      requestAddress: string;
      owner: string;
      assetMint: string;
      nonce: string;
      shares: string;
      assets: string;
      creationTimestamp: string;
      maturityTimestamp: string;
      deadlineTimestamp: string;
    }
  | {
      kind: "withdrawalCancelled";
      requestAddress: string;
      owner: string;
      assetMint: string;
      nonce: string;
      sharesReturned: string;
      cancelledAt: string;
    }
  | {
      kind: "withdrawalFulfilled";
      requestAddress: string;
      owner: string;
      assetMint: string;
      nonce: string;
      sharesBurned: string;
      assetsPaid: string;
      fulfilledAt: string;
    };

export interface EarnVaultDepositQuoteInput {
  /** Vault address — the strategy's `providerReference`. */
  providerReference: string;
  /** Deposit amount in the vault token's own units, as a decimal string. */
  amount: string;
}

/**
 * A condition that would block the quoted deposit. Usually the provider's,
 * passed through; the API appends SDP's own platform refusals in the same
 * channel (today `VAULT_EXPOSURE_CAP`, ADR 0004) so one `blockingIssues`
 * handler covers both.
 */
export interface EarnVaultDepositQuoteIssue {
  /** A stable code: the provider's own (e.g. `TELLER_PAUSED`) or SDP's. */
  code: string;
  /** The provider's own sentence for it. */
  message: string;
}

/**
 * One provider's answer to "what would this deposit mint right now".
 *
 * A quote is a READ: it applies the vault's live exchange rate, fees and caps
 * to an amount and commits to nothing. Its purpose is to let a caller derive a
 * truthful `minSharesOut` floor — `sharesOut` minus a chosen tolerance — so
 * the floor tracks the LIVE rate instead of assuming one. The tolerance then
 * covers only what it honestly can: the state moving between this quote and
 * the transaction landing.
 */
export interface EarnVaultDepositQuote {
  /** Charge included in the deposit, in deposit tokens. Use "0" only for a known zero. */
  providerFee?: string;
  /** Shares the vault would mint right now, decimal string at share scale. */
  sharesOut: string;
  /** The share mint's decimals — the scale a floor must be quantized to. */
  shareDecimals: number;
  /**
   * Conditions the provider reports would block this deposit, empty when none.
   * Reported rather than thrown: "the vault is paused" is an answer about the
   * vault, not a failure to answer.
   */
  blockingIssues: readonly EarnVaultDepositQuoteIssue[];
}

export interface EarnVaultPositionInput {
  owner: string;
  /** Vault addresses to read. Empty means every owner-held vault the provider can discover. */
  providerReferences: readonly string[];
}

/** One owner's live holding in one vault. All amounts are decimal strings. */
export interface EarnVaultPositionSnapshot {
  providerReference: string;
  owner: string;
  cluster: SolanaCluster;
  shares: string;
  /** Unstaked shares the provider can redeem immediately. */
  withdrawableShares: string;
  /** Unix epoch seconds when the shares unlock; null when the provider reports no lock. */
  unlockTimestamp?: string | null;
  /**
   * Provider-reported value of the shares in the deposit token (`tokenMint`), by rate or by
   * exit quote: a deposit-token amount, never a share count. Omitted when unreadable.
   */
  tokenValue?: string;
  tokenMint: string;
  shareMint: string;
  /**
   * The par route's intermediate token held outside any open request. Omitted
   * when the owner holds none or the provider has no par intermediate.
   */
  parIntermediate?: EarnVaultPositionIntermediate;
}

/**
 * Optional capability: NON-CUSTODIAL vaults the customer's own wallet deposits
 * into (Kamino's K-Vaults; `earnDepositStyle` calls these `vault_direct`).
 *
 * This capability builds unsigned transaction plans. SDP compiles them and
 * coordinates the wallet's signing and execution through its operation
 * lifecycle. A strategy reference is never a generic deposit address.
 *
 * Everything crossing this contract is plain data (see the types above), so a
 * provider client may speak whatever chain SDK it likes without that SDK
 * reaching this package. Discovered via `supportsVaultDirect` (capabilities.ts),
 * never provider-id checks.
 */
export interface EarnVaultDirectProvider extends EarnVaultProvider {
  /** Static account declaration for diagnosing an uninitialized deposit source.
   * Only the named account in the failed instruction can match. No RPC reads. */
  depositSource?(cluster: SolanaCluster): EarnVaultDepositSource | undefined;
  buildVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan>;
  /**
   * Live positions. Read from chain per call and never persisted — positions are
   * provider truth (ADR 0002), and for a vault-direct provider "the provider" is
   * the chain itself.
   * A partial multi-vault read can reject with `PartialEarnVaultPositionReadError`
   * to carry verified snapshots without treating failed reads as absent holdings.
   */
  readVaultPositions(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]>;
  /**
   * Programs this client targets on `cluster`, including provider-specific
   * inner calls, as plain base58 strings. The API owns funding swaps.
   *
   * Exists so sponsorship is inheritable rather than bespoke. A sponsored
   * transaction is rejected outright by the paymaster unless every program it
   * touches is allowlisted in the paymaster's own config, which lives in
   * another repository and cannot import this one. Declaring the set HERE, next
   * to the code that emits the instructions, lets an allowlist be asserted a
   * superset of every provider's declaration. The local harness and live
   * Kora smoke suite check devnet. Verify mainnet independently before
   * enabling each path.
   *
   * Synchronous and pure: this is a static declaration about code, never a
   * chain read. Cluster-parameterised because a program id may differ per
   * cluster, and naming the other cluster's id is a silent-failure class of its
   * own (see @sdp/types/kamino-programs).
   */
  sponsoredPrograms(cluster: SolanaCluster): readonly string[];
}

export interface EarnVaultOwnerHolding {
  owner: string;
  providerReference: string;
}

export interface EarnVaultOwnerHoldingFailure extends EarnVaultOwnerHolding {
  cause: unknown;
}

export interface EarnVaultOwnerPositionsInput {
  holdings: readonly EarnVaultOwnerHolding[];
}

export interface EarnVaultOwnerPositionsRead {
  snapshots: EarnVaultPositionSnapshot[];
  failures: EarnVaultOwnerHoldingFailure[];
}

export type EarnVaultOwnerBatchCoverage = "complete" | "associated_account_only";

export interface EarnVaultOwnerBatchProvider extends EarnVaultDirectProvider {
  readonly ownerBatchCoverage: EarnVaultOwnerBatchCoverage;
  readVaultPositionsForOwners(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead>;
}

/**
 * Optional capability: the money-OUT half of the vault-direct model, kept
 * SEPARATE from money-in deliberately.
 *
 * Splitting it is not taxonomy for its own sake. Deposit and withdrawal are
 * independent provider capabilities: supporting money in does not prove that a
 * client can construct, validate, and safely price the provider's exit path.
 *
 * Discovered via `supportsVaultWithdraw` (capabilities.ts). A provider may
 * implement `EarnVaultDirectProvider` alone, and an exit route must then refuse
 * rather than assume. Note this says only whether the ROUTE CAN BE BUILT — it is
 * never a permission gate, because ADR 0002 forbids money-out inheriting any
 * money-in gate.
 */
export interface EarnVaultWithdrawProvider extends EarnVaultDirectProvider {
  buildVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan>;
}

/**
 * Optional declaration for a direct withdrawal whose landed transaction opens
 * a provider-managed redemption order instead of paying assets atomically.
 *
 * The literal is intentionally a static property: route discovery can classify
 * the already-resolved client without provider I/O, and a provider cannot be
 * mistaken for instant merely because it shares the ordinary withdrawal
 * builder shape.
 */
export interface EarnVaultProviderOrderWithdrawProvider extends EarnVaultWithdrawProvider {
  readonly vaultWithdrawalSettlement: "provider_order";
}

export interface EarnProviderRedemptionModesProvider extends EarnVaultWithdrawProvider {
  getProviderRedemptionModes(): readonly EarnProviderRedemptionMode[];
}

export interface EarnDepositEligibilityInput {
  /** Only immediately before buildVaultDeposit, which checks its own destination. */
  phase?: "before_build";
  /** The strategy's `providerReference` (for WisdomTree, the fund's mint). */
  providerReference: string;
  /** The wallet whose deposit would settle — the address the provider must have verified. */
  owner: string;
}

/**
 * Optional capability: a provider-side eligibility check that must pass before
 * money moves IN.
 *
 * Exists for regulated instruments (WisdomTree's tokenized funds): settlement
 * pays out fund tokens whose Token-2022 transfer hook refuses any wallet the
 * issuer has not KYC-verified, so a deposit from an unverified wallet is USDC
 * sent to the issuer with nothing able to come back. The on-chain hook is the
 * backstop; this check is what turns that failure mode into a refusal BEFORE
 * the transfer, with the provider's own reason attached.
 *
 * MONEY-IN ONLY, by ADR 0002: exits never consult it — a wallet that already
 * holds the instrument proved its eligibility on-chain, and money out must
 * never inherit a money-in gate. Discovered via `supportsDepositEligibility`
 * (capabilities.ts), never provider-id checks. A provider without the
 * capability is simply not eligibility-gated, which is today's behavior for
 * every permissionless vault.
 */
export interface EarnDepositEligibilityProvider extends EarnVaultProvider {
  /**
   * Where a wallet this gate rejected goes to get approved: the issuer's own
   * KYC/KYB and wallet-whitelisting destination. Required, so a provider cannot
   * gate money-in and then strand the wallets it refuses — the dashboard quotes
   * this verbatim instead of naming the provider itself.
   */
  readonly depositEligibilityOnboarding: EarnDepositEligibilityOnboarding;
  checkDepositEligibility(
    ctx: EarnRuntimeContext,
    input: EarnDepositEligibilityInput
  ): Promise<EarnDepositEligibility>;
}

/**
 * Optional capability: a live deposit quote (see `EarnVaultDepositQuote`).
 *
 * Separate from `EarnVaultDirectProvider` because a quote is a promise about
 * the provider's READ surface, not implied by being able to build a deposit —
 * and separate from the floor REQUIREMENT, which the deposit builder itself
 * enforces. A provider that requires a floor should implement this so callers
 * can derive one from the live rate rather than guessing.
 */
export interface EarnVaultDepositQuoteProvider extends EarnVaultDirectProvider {
  quoteVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositQuoteInput
  ): Promise<EarnVaultDepositQuote>;
}

/**
 * Optional capability: a live withdrawal quote (see `EarnVaultWithdrawQuote`).
 * Extends the WITHDRAW capability, not the deposit-quote one: an exit quote
 * exists to derive an exit floor, and it means nothing on a provider whose
 * exit SDP cannot carry.
 */
export interface EarnVaultWithdrawQuoteProvider extends EarnVaultWithdrawProvider {
  quoteVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawQuoteInput
  ): Promise<EarnVaultWithdrawQuote>;
}

/**
 * Optional capability for a long-lived queued exit. It is deliberately
 * separate from `EarnVaultWithdrawProvider`: landing a request escrows shares
 * but does not pay assets, and a provider-operated solver settles it later.
 */
export interface EarnVaultQueuedWithdrawProvider extends EarnVaultDirectProvider {
  getWithdrawalOptions(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawalOptionsInput
  ): Promise<EarnVaultWithdrawalOptions>;
  quoteQueuedWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalQuoteInput
  ): Promise<EarnVaultQueuedWithdrawalQuote>;
  buildQueuedWithdrawalRequest(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalRequestInput
  ): Promise<EarnVaultQueuedWithdrawalRequestPlan>;
  buildQueuedWithdrawalCancel(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalCancelInput
  ): Promise<EarnVaultQueuedWithdrawalCancelPlan>;
  readQueuedWithdrawalRequests(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalRequestsInput
  ): Promise<EarnVaultQueuedWithdrawalRequest[]>;
  readQueuedWithdrawalRequest(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalRequestInputByAddress
  ): Promise<EarnVaultQueuedWithdrawalRequestLookup>;
  /**
   * Authenticate and decode finalized lifecycle events using this provider's
   * own program/configuration. Required with the queue capability so the
   * durable reconciler never imports or branches on a concrete provider.
   */
  decodeQueuedWithdrawalLifecycleEvents(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalLifecycleInput
  ): Promise<EarnVaultQueuedWithdrawalLifecycleResult>;
}

/**
 * Optional capability for a provider-operated par redemption. The request
 * transaction may transform the position shares into a delegated intermediate
 * asset, but it is not a payout; only an authenticated completion event is.
 * Kept separate from the solver queue so neither route invents the other's
 * discount, maturity, deadline, escrow, or cancellation semantics.
 */
export interface EarnVaultParRedemptionProvider extends EarnVaultDirectProvider {
  getParRedemptionOptions(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawalOptionsInput
  ): Promise<EarnVaultParRedemptionOptions>;
  quoteParRedemption(
    ctx: EarnRuntimeContext,
    input: EarnVaultParRedemptionQuoteInput
  ): Promise<EarnVaultParRedemptionQuote>;
  buildParRedemptionRequest(
    ctx: EarnRuntimeContext,
    input: EarnVaultParRedemptionRequestInput
  ): Promise<EarnVaultParRedemptionRequestPlan>;
  buildParRedemptionCancel(
    ctx: EarnRuntimeContext,
    input: EarnVaultParRedemptionCancelInput
  ): Promise<EarnVaultTransactionPlan & { redemptionAmount: string }>;
  readParRedemptionRequest(
    ctx: EarnRuntimeContext,
    input: EarnVaultParRedemptionRequestReadInput
  ): Promise<EarnVaultParRedemptionRequestLookup>;
  decodeParRedemptionLifecycleEvents(
    ctx: EarnRuntimeContext,
    input: EarnVaultParRedemptionLifecycleInput
  ): Promise<readonly EarnVaultParRedemptionLifecycleEvent[]>;
}

/**
 * The provider-side operator identity an onboarding deployment's credentials
 * belong to (WisdomTree's Moderator), with the customer organizations assigned
 * to it. The API pins every customer mapping to this identity, so rotated
 * credentials answering a different operator surface as a conflict instead of
 * silently rebinding customers to a new provider tree.
 */
export interface EarnOnboardingModerator {
  guid: string;
  clientOrganizations: readonly { guid: string }[];
}

/** The provider's live KYC/KYB form for one applicant entity type. */
export interface EarnOnboardingForm {
  /** Whether the provider accepts a first submission right now. */
  canCreate: boolean;
  /**
   * The provider's own open form — template, sections, choices, CDD
   * conditions, agreements. The adapter owns this shape; orchestration and
   * routes pass it through untouched and never cache it (it can echo
   * configuration, not applicants).
   */
  form: Record<string, unknown>;
}

/** One uploaded document, as the provider stored it. */
export interface EarnOnboardingDocumentReference {
  blobPath: string;
  originalFilename?: string;
}

/**
 * One applicant's submission in the provider's own vocabulary. The API route
 * validates the body against the adapter's schemas; the adapter merges the
 * uploaded document references into its wire shape and validates the whole
 * submission at its boundary — the orchestration never learns the fields.
 */
export interface EarnOnboardingApplicationSubmission {
  entityType: CounterpartyEntityType;
  application: Record<string, unknown>;
  /** Uploaded documents keyed by the provider's own application slot. */
  documents?: Record<string, EarnOnboardingDocumentReference>;
  /** The stored organization reference when this customer is already linked. */
  linkedOrganizationGuid?: string | null;
}

/** Provider references a submission created; empty for a rejected or draft-only write. */
export interface EarnOnboardingApplicationResult {
  organizationGuid?: string;
  personGuid?: string;
}

/** One linked customer's live provider record, read by reference. */
export interface EarnOnboardingCustomerDetail {
  /** The reference this detail describes; a mismatch is orchestration drift. */
  reference: string;
  /** Open-string provider review status; a new status is never approval. */
  providerStatus: string;
  corrections?: readonly Record<string, unknown>[];
  correctionDueAt?: string | null;
}

/** One correction answer, in the provider's own vocabulary. */
export interface EarnOnboardingCorrectionAnswer {
  values?: Record<string, unknown>;
  explanation?: string;
  attested?: boolean;
  /** The provider blob path of a previously uploaded document. */
  document?: string;
}

/** The scope dimensions a wallet-registration proof must bind. */
export interface EarnOnboardingRegistrationScope {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  counterpartyId: string;
}

/**
 * Optional capability: KYC/KYB customer onboarding for regulated instruments.
 *
 * Exists so a regulated provider's customers can reach its rails at all
 * (WisdomTree fund tokens refuse unverified wallets — see
 * `EarnDepositEligibilityProvider`, the gate this feeds). The API owns the
 * SHARED orchestration — durable claims, identity links, encrypted document
 * references, wallet claim/verify/register and recovery — while the adapter
 * owns every provider shape: forms, application and correction vocabulary,
 * wire submissions, the wallet-registration proof message and the recovery
 * identifiers its errors carry. Adding a provider is implementing the
 * capability and mounting the shared route stack for it — no second service.
 *
 * Discovered via `supportsOnboarding` (capabilities.ts), never provider-id
 * checks. Onboarding state is scoped by `provider` in the API's onboarding
 * tables, so two providers onboard the same counterparty and register the
 * same wallet independently; each provider's cross-customer uniqueness rules
 * stay inside its own scope.
 */
export interface EarnOnboardingProvider extends EarnVaultProvider {
  /** Verify the live operator identity and its assigned customer organizations. */
  getOnboardingModerator(ctx: EarnRuntimeContext): Promise<EarnOnboardingModerator>;
  /** The provider's current live form. Forms are always live; never auto-accept agreements. */
  getOnboardingForm(
    ctx: EarnRuntimeContext,
    entityType: CounterpartyEntityType
  ): Promise<EarnOnboardingForm>;
  /**
   * The application field names the provider's own vocabulary defines for one
   * entity type, so the orchestration can refuse a document slot that would
   * shadow one BEFORE anything is claimed.
   */
  onboardingApplicationFields(entityType: CounterpartyEntityType): ReadonlySet<string>;
  saveOnboardingApplication(
    ctx: EarnRuntimeContext,
    submission: EarnOnboardingApplicationSubmission
  ): Promise<EarnOnboardingApplicationResult>;
  getOnboardingCustomerDetail(
    ctx: EarnRuntimeContext,
    input: { entityType: CounterpartyEntityType; reference: string }
  ): Promise<EarnOnboardingCustomerDetail>;
  uploadOnboardingDocument(
    ctx: EarnRuntimeContext,
    document: { documentType: string; file: File }
  ): Promise<EarnOnboardingDocumentReference>;
  answerOnboardingCorrection(
    ctx: EarnRuntimeContext,
    input: { reference: string; reasonId: number; answer: EarnOnboardingCorrectionAnswer }
  ): Promise<void>;
  registerOnboardingWallet(
    ctx: EarnRuntimeContext,
    input: { reference: string; owner: string }
  ): Promise<void>;
  /**
   * The exact bytes a customer wallet must sign to prove control of itself
   * for THIS provider's registration: provider-branded, scope-bound, and
   * replay-safe across customers, projects and wallets without a challenge
   * round trip.
   */
  walletRegistrationMessage(scope: EarnOnboardingRegistrationScope, owner: string): Uint8Array;
  /**
   * The durable identity references a failed submission MAY already have
   * created, recovered from the provider error's typed details. A timeout or
   * malformed reply after a partial write is recoverable only through these.
   */
  onboardingRecoveryReferences(error: SdpEarnError): EarnOnboardingApplicationResult;
}

/** Public market data only; never credentials, balances or execution inputs. */
export interface EarnCompositionProvider extends EarnVaultProvider {
  compositionClusters: readonly SolanaCluster[];
  readStrategyComposition(providerReference: string): Promise<EarnVaultComposition>;
}
