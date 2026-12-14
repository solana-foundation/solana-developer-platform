import type { Address } from "@solana/addresses";
import { z } from "zod";
import type {
  CustodyProvider,
  CustodyWalletAggregate,
  CustodyWalletTokenBalance,
  StagedProviderRefusalReason,
} from "./custody";
import type { RampFiatCurrency } from "./generated/ramp.generated";
import type { CryptoAssetSymbol, CryptoRailId, CryptoRailNetwork } from "./payment-rails";
import {
  isPrivateChannelDepositTerminal,
  PRIVATE_CHANNEL_TRANSACTION_STATUSES,
  type PrivateChannelTransferStatus,
} from "./private-channels";
import type { PersistedRampProviderId, RampProviderId } from "./provider-access";
import { isStoredDeadlineReached } from "./timestamps";
import type { PaymentTransactionKind } from "./unified-transactions";

export const RECURRING_PAYMENT_COLLECTION_CONFIG = {
  batchSize: 25,
  maxBatchSize: 100,
  retryAfterMinutes: 30,
  staleAfterMs: 15 * 60 * 1000,
  /** Failed attempts at one due period, since the last resume, that pause the schedule (HOO-2340). */
  maxFailedAttemptsBeforePause: 5,
} as const satisfies Record<string, number>;

export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

export interface PaymentsDashboardWallet {
  id: string;
  walletId: string;
  publicKey: string;
  label: string | null;
  provider?: CustodyProvider;
  /** Present for a BYOK wallet; absent for a Managed one. */
  custodyConnectionId?: string;
  isRuntimeExecutionAllowed: boolean;
  balances?: CustodyWalletTokenBalance[];
}

export interface PaymentsDashboardWalletsEnvelope {
  data?: {
    wallets?: PaymentsDashboardWallet[];
  };
  error?: {
    message?: string;
  };
}

export interface PaymentsWalletAggregateEnvelope {
  data?: {
    aggregate?: CustodyWalletAggregate;
  };
  error?: {
    message?: string;
  };
}

export const PAYMENT_TRANSFER_TYPES = ["transfer", "transfer_batch", "onramp", "offramp"] as const;

export type PaymentTransferType = (typeof PAYMENT_TRANSFER_TYPES)[number];

/** Transfer types SDP signs from a custody wallet; ramps settle through a provider instead. */
export const WALLET_TRANSFER_TYPES = [
  "transfer",
  "transfer_batch",
] as const satisfies readonly PaymentTransferType[];

export const RAMP_TRANSFER_TYPES = [
  "onramp",
  "offramp",
] as const satisfies readonly PaymentTransferType[];

export type RampTransferType = (typeof RAMP_TRANSFER_TYPES)[number];

export function isRampTransferType(type: PaymentTransferType): type is RampTransferType {
  return RAMP_TRANSFER_TYPES.some((rampType) => rampType === type);
}

/**
 * Lifecycle of a persisted ramp webhook event: `pending` until the background
 * apply or the replay job settles it, `discharged` while the outcome is
 * retained, `archived` after retention, and `failed` once an operator has to
 * look.
 */
export const RAMP_WEBHOOK_EVENT_STATUSES = ["pending", "failed", "discharged", "archived"] as const;

export type RampWebhookEventStatus = (typeof RAMP_WEBHOOK_EVENT_STATUSES)[number];

export const RAMP_WEBHOOK_BUSINESS_OUTCOMES = [
  "applied",
  "ignored",
  "unmatched",
  "refused",
] as const;
export type RampWebhookBusinessOutcome = (typeof RAMP_WEBHOOK_BUSINESS_OUTCOMES)[number];

export const RAMP_WEBHOOK_REFUSAL_REASONS = [
  "environment_mismatch",
  "provider_mismatch",
  "transfer_type_mismatch",
  "asset_mismatch",
  "settled_after_cancel",
  "provider_reference_conflict",
  "provider_observation_unreadable",
  "moonpay_attempt_revived",
  "moonpay_failure_after_funding",
  "moonpay_terminal_conflict",
  "moonpay_sell_failed",
] as const;
export type RampWebhookRefusalReason = (typeof RAMP_WEBHOOK_REFUSAL_REASONS)[number];

export type RampWebhookProcessResult =
  | { outcome: Exclude<RampWebhookBusinessOutcome, "refused">; reason?: never }
  | { outcome: "refused"; reason: RampWebhookRefusalReason };

export const RAMP_WEBHOOK_APPLY_OUTCOMES = [
  ...RAMP_WEBHOOK_BUSINESS_OUTCOMES,
  "discarded",
  "invalid",
  "retryable_error",
] as const;
export type RampWebhookApplyOutcome = (typeof RAMP_WEBHOOK_APPLY_OUTCOMES)[number];
export type RampWebhookDischargeOutcome = Extract<
  RampWebhookApplyOutcome,
  "applied" | "ignored" | "discarded"
>;
export type RampWebhookFailureOutcome = Exclude<
  RampWebhookApplyOutcome,
  RampWebhookDischargeOutcome
>;

export const PAYMENT_TRANSFER_STATUSES = [
  "pending",
  "processing",
  "confirmed",
  "finalized",
  "failed",
  "awaiting_payment",
  "settling",
  "completed",
  "canceled",
  "expired",
] as const;

export type PaymentTransferStatus = (typeof PAYMENT_TRANSFER_STATUSES)[number];

/** Statuses in which a signed transfer may persist or begin its submission. */
export const SIGNED_TRANSFER_SUBMISSION_STATUSES = {
  standard: ["processing"],
  offramp: ["processing", "settling"],
} as const satisfies Record<"standard" | "offramp", readonly PaymentTransferStatus[]>;

export const SUCCESSFUL_PAYMENT_TRANSFER_STATUSES = [
  "completed",
  "confirmed",
  "finalized",
] as const satisfies readonly PaymentTransferStatus[];

/** Reports whether a transfer already settled successfully, so later reconciliation must not regress it. */
export function isSuccessfulPaymentTransferStatus(status: PaymentTransferStatus): boolean {
  return SUCCESSFUL_PAYMENT_TRANSFER_STATUSES.some((candidate) => candidate === status);
}

/** Whether each status ends a ramp transfer's lifecycle. Scoped to ramps — onchain sends terminate at `finalized`. */
export const RAMP_TRANSFER_STATUS_TERMINAL = {
  pending: false,
  processing: false,
  confirmed: false,
  finalized: false,
  failed: true,
  awaiting_payment: false,
  settling: false,
  completed: true,
  canceled: true,
  expired: true,
} as const satisfies Record<PaymentTransferStatus, boolean>;

/** Reports whether a ramp transfer can never leave the given status. */
export function isTerminalRampTransferStatus(status: PaymentTransferStatus): boolean {
  return RAMP_TRANSFER_STATUS_TERMINAL[status];
}

/** Ramp transfer statuses that are not terminal; a settlement or cancellation can still land. */
export const NON_TERMINAL_RAMP_TRANSFER_STATUSES = PAYMENT_TRANSFER_STATUSES.filter(
  (status) => !RAMP_TRANSFER_STATUS_TERMINAL[status]
);

/** Whether a ramp transfer in each status can still be canceled: only before the customer has funded it. */
export const RAMP_TRANSFER_STATUS_CANCELABLE = {
  pending: true,
  processing: false,
  confirmed: false,
  finalized: false,
  failed: false,
  awaiting_payment: true,
  settling: false,
  completed: false,
  canceled: false,
  expired: false,
} as const satisfies Record<PaymentTransferStatus, boolean>;

/** Reports whether a ramp transfer in the given status can still be canceled. */
export function isCancelableRampTransferStatus(status: PaymentTransferStatus): boolean {
  return RAMP_TRANSFER_STATUS_CANCELABLE[status];
}

/** The statuses a ramp transfer can be canceled from, for status-guarded updates. */
export const CANCELABLE_RAMP_TRANSFER_STATUSES = PAYMENT_TRANSFER_STATUSES.filter(
  (status) => RAMP_TRANSFER_STATUS_CANCELABLE[status]
);

/** Whether a ramp transfer in each status can still be funded by a pay-in: only before it settles. */
export const RAMP_TRANSFER_STATUS_FUNDABLE = {
  pending: true,
  processing: false,
  confirmed: false,
  finalized: false,
  failed: false,
  awaiting_payment: true,
  settling: true,
  completed: false,
  canceled: false,
  expired: false,
} as const satisfies Record<PaymentTransferStatus, boolean>;

/** Reports whether a ramp transfer in the given status can still receive a pay-in. */
export function isFundableRampTransferStatus(status: PaymentTransferStatus): boolean {
  return RAMP_TRANSFER_STATUS_FUNDABLE[status];
}

/** The statuses an on-ramp pay-in can still settle a transfer from. */
export const FUNDABLE_RAMP_TRANSFER_STATUSES = PAYMENT_TRANSFER_STATUSES.filter(
  (status) => RAMP_TRANSFER_STATUS_FUNDABLE[status]
);

/** One legal ramp transfer status change: where it may start, where it lands, and the ramp types it applies to. */
export interface RampTransferTransition {
  readonly from: readonly PaymentTransferStatus[];
  readonly to: PaymentTransferStatus;
  readonly types: readonly RampTransferType[];
}

/**
 * Every status a ramp row is open in, plus `expired`, which a provider
 * observation proves was premature. `confirmed` and `finalized` belong to wallet
 * sends; no writer puts a ramp row there.
 */
export const PROVIDER_OBSERVABLE_RAMP_TRANSFER_STATUSES = [
  "pending",
  "processing",
  "awaiting_payment",
  "settling",
  "expired",
] as const satisfies readonly PaymentTransferStatus[];

/** The open ones among them, which a provider status pull checks; `expired` has its own queue. */
export const OPEN_PROVIDER_OBSERVABLE_RAMP_TRANSFER_STATUSES =
  PROVIDER_OBSERVABLE_RAMP_TRANSFER_STATUSES.filter((status) => status !== "expired");

/** A MoonPay attempt with no SDP deposit claim can safely stop taking payment. */
const MOONPAY_UNCLAIMED_TRANSFER_STATUSES = [
  "pending",
  "awaiting_payment",
  "expired",
] as const satisfies readonly PaymentTransferStatus[];

/**
 * Legal ramp transfer status changes, by name. `transitionRampTransfer` reads
 * the source statuses from here, never from its caller, so an illegal
 * transition matches zero rows, the same answer a lost race gives. No terminal
 * status is a source except `expired`. Every writer is listed in the API's
 * `ramp-transfer-transitions.test.ts`.
 */
export const RAMP_TRANSFER_TRANSITIONS = {
  // A provider may issue a new deposit wallet while still awaiting payment
  // (MoonPay does on sale re-confirmation), so the self-transition must land.
  provider_awaiting_payment: {
    from: ["pending", "awaiting_payment", "expired"],
    to: "awaiting_payment",
    types: RAMP_TRANSFER_TYPES,
  },
  provider_settling: {
    from: PROVIDER_OBSERVABLE_RAMP_TRANSFER_STATUSES,
    to: "settling",
    types: RAMP_TRANSFER_TYPES,
  },
  provider_settled: {
    from: PROVIDER_OBSERVABLE_RAMP_TRANSFER_STATUSES,
    to: "settling",
    types: RAMP_TRANSFER_TYPES,
  },
  // A provider's word is not delivery. Only the chain verifier may complete.
  delivery_verified: {
    from: ["settling"],
    to: "completed",
    types: RAMP_TRANSFER_TYPES,
  },
  provider_failed: {
    from: PROVIDER_OBSERVABLE_RAMP_TRANSFER_STATUSES,
    to: "failed",
    types: RAMP_TRANSFER_TYPES,
  },
  // A failed MoonPay checkout attempt releases its transaction reference so
  // the same transfer can be retried. The caller separately guards funding.
  moonpay_attempt_failed: {
    from: MOONPAY_UNCLAIMED_TRANSFER_STATUSES,
    to: "awaiting_payment",
    types: ["onramp"],
  },
  // A failed sale closes its deposit instruction before another deposit can
  // claim it. A deposit already claimed stays open for reconciliation.
  moonpay_sell_failed: {
    from: MOONPAY_UNCLAIMED_TRANSFER_STATUSES,
    to: "failed",
    types: ["offramp"],
  },
  // A sale failed while its deposit is claimed: the claim stays open, since the
  // deposit may still land, but holds the failure so releasing the claim after
  // a failed send can't reopen the sale.
  moonpay_sell_failed_while_claimed: {
    from: ["processing"],
    to: "processing",
    types: ["offramp"],
  },
  // Not from `settling`: a stale redelivered expiry must not undo a transfer
  // another event already revived.
  provider_expired: {
    from: ["pending", "awaiting_payment"],
    to: "expired",
    types: RAMP_TRANSFER_TYPES,
  },
  // SDP's own verdict from provider silence (HOO-2040): no provider activity
  // past the abandonment horizon. Never from `processing` or `settling`, where
  // funds may be moving; a later provider observation revives it.
  checkout_abandoned: {
    from: ["pending", "awaiting_payment"],
    to: "expired",
    types: RAMP_TRANSFER_TYPES,
  },

  canceled: {
    from: CANCELABLE_RAMP_TRANSFER_STATUSES,
    to: "canceled",
    types: RAMP_TRANSFER_TYPES,
  },
  // A quote that creates its row before calling the provider (MoonPay) records
  // the provider's answer on that pending row.
  quote_issued: {
    from: ["pending"],
    to: "pending",
    types: RAMP_TRANSFER_TYPES,
  },
  quote_failed: {
    from: ["pending"],
    to: "failed",
    types: RAMP_TRANSFER_TYPES,
  },
  offramp_deposit_claimed: {
    from: ["awaiting_payment"],
    to: "processing",
    types: ["offramp"],
  },
  // A landed deposit waits on the provider's payout, so it settles instead of
  // confirming like a wallet send.
  offramp_deposit_confirmed: {
    from: ["processing"],
    to: "settling",
    types: ["offramp"],
  },
  offramp_deposit_failed: {
    from: ["processing"],
    to: "failed",
    types: ["offramp"],
  },
  // A deposit that failed before SDP recorded any signed bytes moved nothing,
  // so the sale goes back to awaiting its deposit.
  offramp_deposit_released: {
    from: ["processing"],
    to: "awaiting_payment",
    types: ["offramp"],
  },
} as const satisfies Record<string, RampTransferTransition>;

export type RampTransferTransitionId = keyof typeof RAMP_TRANSFER_TRANSITIONS;

/** The transition a funded off-ramp deposit takes for the status a wallet send would land on. */
export const OFFRAMP_DEPOSIT_OUTCOME_TRANSITIONS = {
  confirmed: "offramp_deposit_confirmed",
  finalized: "offramp_deposit_confirmed",
  failed: "offramp_deposit_failed",
} as const satisfies Record<TransferChainVerdictStatus, RampTransferTransitionId>;

/** Lifecycle of a wallet-to-address onchain transfer; the ramp-only statuses never apply to it. */
export const ONCHAIN_TRANSFER_STATUSES = [
  "pending",
  "processing",
  "confirmed",
  "finalized",
  "failed",
] as const satisfies readonly PaymentTransferStatus[];

export type OnchainTransferStatus = (typeof ONCHAIN_TRANSFER_STATUSES)[number];

/** Transfer-only statuses hidden when the channel has no ramp provider. */
export const RAMP_ONLY_TRANSFER_STATUSES = PAYMENT_TRANSFER_STATUSES.filter(
  (status) => !ONCHAIN_TRANSFER_STATUSES.some((onchainStatus) => onchainStatus === status)
);

/** Onchain transfer statuses that still await a chain verdict. */
export const ONCHAIN_TRANSFER_IN_FLIGHT_STATUSES = [
  "pending",
  "processing",
] as const satisfies readonly OnchainTransferStatus[];

/** Onchain transfer statuses whose transaction landed; confirmed still awaits finality. */
export const ONCHAIN_TRANSFER_SETTLED_STATUSES = [
  "confirmed",
  "finalized",
] as const satisfies readonly OnchainTransferStatus[];

/** The statuses a chain lookup can settle a processing transfer into. */
export const TRANSFER_CHAIN_VERDICT_STATUSES = [
  "confirmed",
  "finalized",
  "failed",
] as const satisfies readonly OnchainTransferStatus[];

export type TransferChainVerdictStatus = (typeof TRANSFER_CHAIN_VERDICT_STATUSES)[number];

/** The commitment a transfer's in-request wait reaches, which is also the status it lands on. */
export type TransferLandingStatus = Exclude<TransferChainVerdictStatus, "failed">;

/**
 * The commitment a transfer request waits for before it answers. A wallet send
 * reports success only once the cluster finalizes it; a funded off-ramp
 * deposit still settles at confirmed, since the provider's payout decides its
 * outcome.
 *
 * @param type - The transfer's type.
 * @returns The status the transfer lands on when its wait succeeds.
 */
export function transferLandingStatus(type: PaymentTransferType): TransferLandingStatus {
  return isRampTransferType(type) ? "confirmed" : "finalized";
}

export const PAYMENT_TRANSFER_STATUS_TONES = ["success", "pending", "danger", "neutral"] as const;

export type PaymentTransferStatusTone = (typeof PAYMENT_TRANSFER_STATUS_TONES)[number];

/** How each transfer status reads to a person: settled, still moving, failed, or lapsed without loss. */
export const PAYMENT_TRANSFER_STATUS_TONE = {
  pending: "pending",
  processing: "pending",
  confirmed: "success",
  finalized: "success",
  failed: "danger",
  awaiting_payment: "pending",
  settling: "pending",
  completed: "success",
  canceled: "neutral",
  expired: "neutral",
} as const satisfies Record<PaymentTransferStatus, PaymentTransferStatusTone>;

/** MoonPay transaction economics, captured verbatim from a terminal webhook. */
export interface MoonpayRampSettlement {
  provider: "moonpay";
  status: "completed" | "failed";
  /** MoonPay's own transaction id — the key for their transaction receipt page. */
  transactionId: string;
  baseCurrencyCode: string;
  baseCurrencyAmount: number;
  quoteCurrencyCode: string;
  quoteCurrencyAmount: number;
  feeAmount: number;
  extraFeeAmount: number;
  networkFeeAmount: number;
  areFeesIncluded: boolean;
  usdRate: number;
  cryptoTransactionId?: string;
  failureReason?: string;
}

export type RampTransferSettlement = MoonpayRampSettlement;

/** Where an off-ramp sale expects the crypto deposit, reported by the provider while awaiting payment. */
export interface RampCryptoDeposit {
  /** Provider-owned wallet address the crypto must be sent to. */
  destinationAddress: string;
  /** Crypto amount the provider expects, in display units. */
  amount: string;
}

/** What an off-ramp's provider reports paying out once it settles the sale. SDP cannot verify a bank payout. */
export interface RampFiatPayout {
  /** Fiat paid out, in display units. Differs from the quoted `fiatAmount` when the provider re-prices. */
  amount: string;
  /** ISO currency of `amount`, as the provider reports it. */
  currency: string;
  /** When the provider reported the payout. */
  reportedAt?: string;
}

/** Why SDP holds a provider-settled ramp instead of completing it. */
export const RAMP_DELIVERY_MISMATCH_REASONS = [
  /** The provider's report contradicts SDP's record of the ramp (its wallet, deposit or amount). */
  "provider_report_mismatch",
  /** The delivery transaction failed onchain. */
  "transaction_failed",
  /** The transaction landed before SDP created the transfer, so it delivered something else. */
  "predates_transfer",
  /** The transaction moved none of the quoted asset to the quoted wallet. */
  "not_delivered",
  /** It delivered a different amount than the provider reported, or less than quoted. */
  "amount_mismatch",
  /** No finalized transaction carries the reported signature an hour after the report. */
  "transaction_not_found",
] as const;
export type RampDeliveryMismatchReason = (typeof RAMP_DELIVERY_MISMATCH_REASONS)[number];

/**
 * Holds that record only missing evidence (the RPC found no transaction). The
 * verifier keeps checking, and a later read that finds the delivery completes
 * the transfer and clears the hold.
 */
export const RAMP_DELIVERY_RETRYABLE_MISMATCH_REASONS = [
  "transaction_not_found",
] as const satisfies readonly RampDeliveryMismatchReason[];

/**
 * A provider-settled ramp the chain contradicts. SDP holds it in `settling`
 * for review instead of completing it, until the provider reports again.
 */
export interface RampDeliveryMismatch {
  reason: RampDeliveryMismatchReason;
  /** When SDP's delivery check reached this verdict. */
  checkedAt: string;
  /** What the provider reported delivering, in display units, when it said. */
  reportedAmount?: string;
  /** What the chain shows the quoted wallet received, in display units. */
  observedAmount?: string;
}

export interface PaymentTransferSummary {
  id: string;
  custodyWalletId: string | null;
  providerWalletId: string;
  status: PaymentTransferStatus;
  signature: string | null;
  error?: string | null;
  type?: PaymentTransferType;
  kind?: PaymentTransactionKind;
  direction?: string;
  source?: string;
  destination?: string;
  token?: string;
  amount?: string;
  memo?: string;
  rampsMemo: Record<string, string>;
  /** A retired provider's transfers still read, as stored. */
  provider?: PersistedRampProviderId;
  counterpartyId?: string;
  counterpartyDisplayName?: string;
  providerReference?: string;
  fireblocks?: {
    transactionId: string | null;
    status: string;
    subStatus: string | null;
  };
  deliveryMode?: PaymentRampQuoteDeliveryMode;
  fiatCurrency?: string;
  fiatAmount?: string;
  settlement?: RampTransferSettlement;
  cryptoDeposit?: RampCryptoDeposit;
  fiatPayout?: RampFiatPayout;
  deliveryMismatch?: RampDeliveryMismatch;
  /** When SDP confirmed the transfer; a ramp is confirmed once its delivery is verified onchain. */
  confirmedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface PreparedPaymentTransaction {
  serialized: string;
  blockhash: string;
  lastValidBlockHeight?: string;
}

export interface PreparedPaymentSubscriptionTransaction extends PreparedPaymentTransaction {
  requiredSigners: string[];
}

export interface PaymentTransferRequest {
  projectId?: string;
  sourceCustodyWalletId: string;
  destination: string;
  token: string;
  amount: string;
  memo?: string;
}

export interface PaymentTransferEnvelope {
  data?: {
    transfer?: PaymentTransferSummary;
  };
  error?: {
    message?: string;
  };
}

export const PAYMENT_TRANSFER_BATCH_STATUSES = [
  "pending",
  "processing",
  "confirmed",
  "failed",
  "partially_failed",
  "archived",
] as const;
export type PaymentTransferBatchStatus = (typeof PAYMENT_TRANSFER_BATCH_STATUSES)[number];

/**
 * A batch that paid some recipients and failed others (HOO-2343, APE-462).
 * Sending it again would pay the paid ones twice; its failed recipients are
 * finished with a retry instead.
 */
export function isPartiallyFailedTransferBatchStatus(status: MoneyMovementStatus): boolean {
  return status === "partially_failed";
}

export const PAYMENT_TRANSFER_BATCH_RECIPIENT_STATUSES = [
  "pending",
  "processing",
  "confirmed",
  "failed",
  "archived",
] as const;
export type PaymentTransferBatchRecipientStatus =
  (typeof PAYMENT_TRANSFER_BATCH_RECIPIENT_STATUSES)[number];

export interface PaymentTransferBatchRecipientRequest {
  externalId?: string;
  counterpartyId: string;
  counterpartyAccountId: string;
  amount: string;
}

export interface PaymentTransferBatchRequest {
  projectId?: string;
  externalId?: string;
  sourceCustodyWalletId: string;
  token: string;
  recipients: PaymentTransferBatchRecipientRequest[];
}

export type PaymentTransferBatchEstimateRequest = PaymentTransferBatchRequest;

export interface PaymentTransferBatch {
  id: string;
  organizationId: string;
  projectId: string;
  externalId: string | null;
  sourceCustodyWalletId: string | null;
  sourceProviderWalletId: string;
  sourceAddress: string;
  token: string;
  status: PaymentTransferBatchStatus;
  totalAmount: string | null;
  recipientCount: number;
  transactionCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentTransferRecipient {
  id: string;
  batchId: string;
  transferId: string | null;
  externalId: string | null;
  counterpartyId: string;
  counterpartyAccountId: string;
  destination: string;
  amount: string;
  status: PaymentTransferBatchRecipientStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export const COUNTERPARTY_ACCOUNT_SUMMARY_TYPES = ["crypto_account"] as const;

export type CounterpartyAccountSummaryType = (typeof COUNTERPARTY_ACCOUNT_SUMMARY_TYPES)[number];

export interface CounterpartyAccountSummary {
  counterpartyId: string;
  counterpartyAccountId: string;
  name: string;
  address: string;
  label: string | null;
}

export interface ListProjectCounterpartyAccountsResponse {
  accounts: CounterpartyAccountSummary[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ListProjectCounterpartyAccountsEnvelope {
  data?: ListProjectCounterpartyAccountsResponse;
  error?: {
    message?: string;
  };
}

/** What a batch estimate says create would refuse for rent (HOO-2375). */
export const paymentTransferBatchEstimateWarningSchema = z.discriminatedUnion("code", [
  z
    .object({
      code: z
        .literal("AMOUNT_BELOW_RENT_MINIMUM")
        .describe(
          "A native SOL recipient's address holds no account and its amount is below the rent-exempt minimum."
        ),
      recipientIndex: z
        .number()
        .int()
        .describe("Zero-based index of the recipient in the request."),
      minimumAmount: z
        .string()
        .describe("The smallest SOL amount the address can receive while it has no account."),
      message: z.string().describe("Human-readable warning."),
    })
    .describe("A recipient the batch could not pay as requested."),
  z
    .object({
      code: z
        .literal("SOURCE_BELOW_RENT_MINIMUM")
        .describe(
          "The source wallet would be left holding more than nothing but less than the rent-exempt minimum, at the end or after some order of the batch's concurrent transactions."
        ),
      sourceRemainder: z.string().describe("The SOL the source wallet would be left with."),
      minimumAmount: z.string().describe("The rent-exempt minimum for a SOL wallet."),
      message: z.string().describe("Human-readable warning."),
    })
    .describe("The source wallet would fall below the rent minimum."),
]);

export type PaymentTransferBatchEstimateWarning = z.infer<
  typeof paymentTransferBatchEstimateWarningSchema
>;

export interface PaymentTransferBatchEstimate {
  recipientCount: number;
  transactionCount: number;
  estimatedFees: {
    networkFeeLamports: string;
    priorityFeeLamports: string;
    tokenAccountRentLamports: string;
    sponsored: boolean;
  };
  warnings: PaymentTransferBatchEstimateWarning[];
}

export interface PaymentTransferBatchEnvelope {
  data?: {
    batch?: PaymentTransferBatch;
    recipients?: PaymentTransferRecipient[];
    transfers?: PaymentTransferSummary[];
  };
  error?: {
    message?: string;
  };
}

export interface PaymentTransferBatchEstimateEnvelope {
  data?: {
    estimate?: PaymentTransferBatchEstimate;
  };
  error?: {
    message?: string;
  };
}

/**
 * Where a subscription plan stands (PRO-2493). `activating` is SDP's claim on a direct draft while
 * custody signs `createPlan`, before any send is saved; `activation_sent` holds a saved
 * `createPlan` send that may land. See {@link PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS}.
 */
export const PAYMENT_SUBSCRIPTION_PLAN_STATUSES = [
  "draft",
  "activating",
  "activation_sent",
  "active",
  "archived",
] as const;
export type PaymentSubscriptionPlanStatus = (typeof PAYMENT_SUBSCRIPTION_PLAN_STATUSES)[number];

/**
 * Where a subscription stands. `authorizing` means the subscriber's authorize transaction was
 * submitted through SDP and has not settled; see {@link PAYMENT_SUBSCRIPTION_TRANSITIONS}.
 * `expired` is legacy: nothing writes it, direct or recurring, and it stays in the tuple only
 * because rows written before may hold it.
 */
export const PAYMENT_SUBSCRIPTION_STATUSES = [
  "pending_authorization",
  "authorizing",
  "active",
  "paused",
  "canceling",
  "canceled",
  "expired",
] as const;
export type PaymentSubscriptionStatus = (typeof PAYMENT_SUBSCRIPTION_STATUSES)[number];

/**
 * Where a collection attempt stands. `sent` means its signed transfer was saved, just before it
 * is broadcast, and has not settled; see {@link PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TRANSITIONS}.
 */
export const PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES = [
  "pending",
  "processing",
  "sent",
  "confirmed",
  "failed",
  "skipped",
] as const;
export type PaymentSubscriptionCollectionAttemptStatus =
  (typeof PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES)[number];

/** Why SDP paused a direct subscription; mirrors `payment_subscriptions_paused_reason_check`. */
export const RECURRING_PAYMENT_PAUSE_REASONS = [
  "custody_policy_refused",
  "failed_attempts",
  "destination_unavailable",
] as const;
export type RecurringPaymentPauseReason = (typeof RECURRING_PAYMENT_PAUSE_REASONS)[number];
/**
 * Why SDP paused a direct subscription: a recurring payment's reasons, plus
 * `custody_approval_required` when the collector's signing kept waiting for a person.
 */
export const PAYMENT_SUBSCRIPTION_PAUSE_REASONS = [
  ...RECURRING_PAYMENT_PAUSE_REASONS,
  "custody_approval_required",
] as const;
export type PaymentSubscriptionPauseReason = (typeof PAYMENT_SUBSCRIPTION_PAUSE_REASONS)[number];

/** What a transaction SDP builds for a direct subscription's subscriber does. */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_OPERATIONS = [
  "authorize",
  "cancel",
  "resume",
] as const;
export type PaymentSubscriptionPreparedTransactionOperation =
  (typeof PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_OPERATIONS)[number];

/** Where a subscriber's prepared transaction stands; mirrors its table's status check. */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES = [
  "built",
  "submitting",
  "submitted",
  "confirmed",
  "failed",
  "expired",
] as const;
export type PaymentSubscriptionPreparedTransactionStatus =
  (typeof PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES)[number];

/** The subscription statuses each subscriber operation proceeds from. */
export const PAYMENT_SUBSCRIPTION_PREPARED_OPERATION_SOURCE_STATUSES = {
  authorize: ["pending_authorization"],
  cancel: ["active", "paused"],
  resume: ["canceling"],
} as const satisfies Record<
  PaymentSubscriptionPreparedTransactionOperation,
  readonly PaymentSubscriptionStatus[]
>;

/** Whether a subscriber operation may proceed from the subscription's status. */
export function isPaymentSubscriptionPreparedOperationAllowed(
  operation: PaymentSubscriptionPreparedTransactionOperation,
  status: PaymentSubscriptionStatus
): boolean {
  const sources: readonly PaymentSubscriptionStatus[] =
    PAYMENT_SUBSCRIPTION_PREPARED_OPERATION_SOURCE_STATUSES[operation];
  return sources.includes(status);
}

/**
 * The statuses of a running direct subscription whose delegation can change on chain, so the
 * reconciler reads it. One awaiting its delegation is read too once its build saved the
 * delegation's address; see {@link PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES}.
 */
export const PAYMENT_SUBSCRIPTION_RUNNING_STATUSES = [
  "active",
  "paused",
  "canceling",
] as const satisfies readonly PaymentSubscriptionStatus[];

/**
 * A direct subscription in these has no delegation SDP has read yet: pending its subscriber's
 * authorization, or `authorizing` while the one submitted through SDP settles. The delegation
 * on chain settles it.
 */
export const PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES = [
  "pending_authorization",
  "authorizing",
] as const satisfies readonly PaymentSubscriptionStatus[];

export function isAwaitingDelegationPaymentSubscriptionStatus(
  status: PaymentSubscriptionStatus
): status is (typeof PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES)[number] {
  return PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES.some(
    (candidate) => candidate === status
  );
}

export function isRunningPaymentSubscriptionStatus(
  status: PaymentSubscriptionStatus
): status is (typeof PAYMENT_SUBSCRIPTION_RUNNING_STATUSES)[number] {
  return (PAYMENT_SUBSCRIPTION_RUNNING_STATUSES as readonly PaymentSubscriptionStatus[]).includes(
    status
  );
}

/** The statuses a lifecycle's table lets a row move to `target` from, in tuple order. */
function transitionSources<Status extends string>(
  statuses: readonly Status[],
  transitions: Record<Status, readonly Status[]>,
  target: Status
): Status[] {
  return statuses.filter((from) => transitions[from].some((to) => to === target));
}

/** Whether a lifecycle's table lists the move from `from` to `to`. */
function isListedTransition<Status extends string>(
  transitions: Record<Status, readonly Status[]>,
  from: Status,
  to: Status
): boolean {
  return transitions[from].some((candidate) => candidate === to);
}

/**
 * Who finishes or undoes a row left in an in-flight status, and how long after the row last
 * changed it counts as abandoned. `owners` names the cron jobs (their `name`) that recover it.
 */
export interface SubscriptionInFlightStatusOwner {
  owners: readonly string[];
  staleAfterMs: number;
}

/**
 * The moves a subscription plan's status makes (PRO-2493). A direct draft is claimed into
 * `activating` while custody signs `createPlan`, and is `activation_sent` once that send is
 * saved. It leaves either for `active` once the plan account reads back with its terms, or goes
 * back to `draft` when the claim is released before a send was saved, the send is proven never
 * to land, or recovery cannot settle it in time. A draft goes straight to `active` when its plan
 * account is already on chain, and a recurring payment's plan does so in its own activation,
 * which its recurring row claims. Nothing leaves `archived`.
 */
export const PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS = {
  draft: ["activating", "active", "archived"],
  activating: ["activation_sent", "draft", "active"],
  activation_sent: ["active", "draft"],
  active: ["archived"],
  archived: [],
} as const satisfies Record<
  PaymentSubscriptionPlanStatus,
  readonly PaymentSubscriptionPlanStatus[]
>;

/** The plan statuses nothing moves out of. */
export const PAYMENT_SUBSCRIPTION_PLAN_TERMINAL_STATUSES = [
  "archived",
] as const satisfies readonly PaymentSubscriptionPlanStatus[];

/**
 * A plan an activation left in flight. The reconciler releases an `activating` claim to `draft`
 * (nothing was sent), and settles an `activation_sent` plan from the chain: `active` when the plan
 * account reads back with the row's terms, `draft` once the send is proven never to land, or once
 * the account cannot be adopted past this timeout.
 */
export const PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES = {
  activating: { owners: ["reconcile-subscriptions"], staleAfterMs: 15 * 60 * 1000 },
  activation_sent: { owners: ["reconcile-subscriptions"], staleAfterMs: 15 * 60 * 1000 },
} as const satisfies Partial<
  Record<PaymentSubscriptionPlanStatus, SubscriptionInFlightStatusOwner>
>;

/**
 * The plan statuses no job holds: a plan rests in these until an API call moves it (activate,
 * archive), or a recurring payment's own activation does.
 */
export const PAYMENT_SUBSCRIPTION_PLAN_RESTING_STATUSES = [
  "draft",
  "active",
] as const satisfies readonly PaymentSubscriptionPlanStatus[];

export function isPaymentSubscriptionPlanTransition(
  from: PaymentSubscriptionPlanStatus,
  to: PaymentSubscriptionPlanStatus
): boolean {
  return isListedTransition(PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS, from, to);
}

/** The plan statuses {@link PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS} moves to `target` from. */
export function paymentSubscriptionPlanSourcesOf(
  target: PaymentSubscriptionPlanStatus
): PaymentSubscriptionPlanStatus[] {
  return transitionSources(
    PAYMENT_SUBSCRIPTION_PLAN_STATUSES,
    PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS,
    target
  );
}

/**
 * The moves a subscriber's prepared transaction makes (PRO-2493). A submit claims a `built` row
 * into `submitting` before the sponsor signs, and records it `submitted` with the signed bytes;
 * a claim freed before anything was sent goes back to `built`, as does a send the RPC refused
 * outright. The reconciler finishes a submitted row `confirmed` or `failed`. A build whose
 * blockhash passed is `expired`. `built` and `submitting` are the live build of an operation.
 */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TRANSITIONS = {
  built: ["submitting", "expired"],
  submitting: ["submitted", "built", "expired"],
  submitted: ["confirmed", "failed", "built"],
  confirmed: [],
  failed: [],
  expired: [],
} as const satisfies Record<
  PaymentSubscriptionPreparedTransactionStatus,
  readonly PaymentSubscriptionPreparedTransactionStatus[]
>;

/** The prepared-transaction statuses nothing moves out of. */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TERMINAL_STATUSES = [
  "confirmed",
  "failed",
  "expired",
] as const satisfies readonly PaymentSubscriptionPreparedTransactionStatus[];

/**
 * A build a submit left in flight. A `submitting` claim whose submit died is taken over by the
 * next submit of the same bytes, and expired by the reconciler once its blockhash has passed. A
 * `submitted` send is read by the reconciler on every run, rebroadcast while its blockhash is
 * valid, and finished `confirmed` or `failed`; its blockhash window bounds it, so past this
 * timeout its saved send reads landed or expired.
 */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES = {
  submitting: { owners: ["reconcile-subscriptions"], staleAfterMs: 120_000 },
  submitted: { owners: ["reconcile-subscriptions"], staleAfterMs: 120_000 },
} as const satisfies Partial<
  Record<PaymentSubscriptionPreparedTransactionStatus, SubscriptionInFlightStatusOwner>
>;

/**
 * The prepared-transaction statuses no job holds: a `built` row waits for its subscriber to sign
 * and submit it; the next submit or build of its operation expires it once its blockhash passed.
 */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_RESTING_STATUSES = [
  "built",
] as const satisfies readonly PaymentSubscriptionPreparedTransactionStatus[];

/** The prepared-transaction statuses that hold an operation's one live build. */
export const PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES = [
  "built",
  "submitting",
] as const satisfies readonly PaymentSubscriptionPreparedTransactionStatus[];

export function isPaymentSubscriptionPreparedTransactionTransition(
  from: PaymentSubscriptionPreparedTransactionStatus,
  to: PaymentSubscriptionPreparedTransactionStatus
): boolean {
  return isListedTransition(PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TRANSITIONS, from, to);
}

/** The prepared-transaction statuses its table moves to `target` from. */
export function paymentSubscriptionPreparedTransactionSourcesOf(
  target: PaymentSubscriptionPreparedTransactionStatus
): PaymentSubscriptionPreparedTransactionStatus[] {
  return transitionSources(
    PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES,
    PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_TRANSITIONS,
    target
  );
}

/**
 * The moves a subscription's status makes, for direct subscriptions and recurring payments'
 * alike. A pending subscription is `authorizing` once its subscriber's authorize transaction is
 * submitted through SDP, and goes back to `pending_authorization` if that transaction fails or
 * expires. Its delegation on chain settles a pending or authorizing one `active`, or `canceling`
 * or `canceled` when the subscriber already canceled it. A running one is paused by SDP and
 * resumed, canceled by its subscriber (`canceling` until the period ends) or resumed on chain,
 * and canceled by the merchant or once its end passes. Nothing leaves `canceled` or `expired`.
 * Rewriting a row's current status is not a move.
 */
export const PAYMENT_SUBSCRIPTION_TRANSITIONS = {
  pending_authorization: ["authorizing", "active", "canceling", "canceled"],
  authorizing: ["pending_authorization", "active", "canceling", "canceled"],
  active: ["paused", "canceling", "canceled"],
  paused: ["active", "canceling", "canceled"],
  canceling: ["active", "paused", "canceled"],
  canceled: [],
  expired: [],
} as const satisfies Record<PaymentSubscriptionStatus, readonly PaymentSubscriptionStatus[]>;

/** A subscription in these is over: nothing collects from, resumes or cancels it again. */
export const PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES = [
  "canceled",
  "expired",
] as const satisfies readonly PaymentSubscriptionStatus[];

/** Whether a subscription in `status` is over. */
export function isTerminalPaymentSubscriptionStatus(
  status: PaymentSubscriptionStatus
): status is (typeof PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES)[number] {
  return PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES.some((candidate) => candidate === status);
}

/**
 * A subscription whose authorize transaction is in flight: the reconciler settles it from the
 * chain, or returns it to `pending_authorization` once the transaction failed or expired, or once
 * it is still unproven, or landed with other delegation terms, past this timeout.
 */
export const PAYMENT_SUBSCRIPTION_IN_FLIGHT_STATUSES = {
  authorizing: { owners: ["reconcile-subscriptions"], staleAfterMs: 15 * 60 * 1000 },
} as const satisfies Partial<Record<PaymentSubscriptionStatus, SubscriptionInFlightStatusOwner>>;

/**
 * The subscription statuses no job holds. Each waits for an API call (authorize, cancel, resume),
 * or for its delegation on chain, which the reconciler reads; collection reads `active` and
 * `canceling` but never moves them on its own.
 */
export const PAYMENT_SUBSCRIPTION_RESTING_STATUSES = [
  "pending_authorization",
  "active",
  "paused",
  "canceling",
] as const satisfies readonly PaymentSubscriptionStatus[];

export function isPaymentSubscriptionTransition(
  from: PaymentSubscriptionStatus,
  to: PaymentSubscriptionStatus
): boolean {
  return isListedTransition(PAYMENT_SUBSCRIPTION_TRANSITIONS, from, to);
}

/** The subscription statuses its table moves to `target` from. */
export function paymentSubscriptionSourcesOf(
  target: PaymentSubscriptionStatus
): PaymentSubscriptionStatus[] {
  return transitionSources(PAYMENT_SUBSCRIPTION_STATUSES, PAYMENT_SUBSCRIPTION_TRANSITIONS, target);
}

/**
 * The moves a collection attempt's status makes, for direct subscriptions and recurring
 * payments' alike. A `pending` attempt is claimed `processing` while its transfer is signed, and
 * is `sent` once the signed transfer is saved, before it is broadcast. It settles `confirmed` or
 * `failed`, or `skipped` when the period is passed over before anything is sent. A send the RPC
 * refused before broadcasting it is cleared back to `processing`. Nothing leaves `confirmed`,
 * `failed` or `skipped`. Rewriting a row's current status is not a move.
 */
export const PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TRANSITIONS = {
  pending: ["processing", "confirmed", "failed", "skipped"],
  processing: ["sent", "confirmed", "failed", "skipped"],
  sent: ["processing", "confirmed", "failed"],
  confirmed: [],
  failed: [],
  skipped: [],
} as const satisfies Record<
  PaymentSubscriptionCollectionAttemptStatus,
  readonly PaymentSubscriptionCollectionAttemptStatus[]
>;

/** The collection-attempt statuses nothing moves out of. */
export const PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TERMINAL_STATUSES = [
  "confirmed",
  "failed",
  "skipped",
] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];

/**
 * Collection attempts a collector left unsettled: a collect job recovers one once it has not
 * changed for {@link RECURRING_PAYMENT_COLLECTION_CONFIG}'s `staleAfterMs`. A recurring payment's
 * attempts are its collector's; a direct subscription's are the direct collector's, or, where
 * that is switched off, its recovery job's. Only a direct collection is ever `sent`.
 */
export const PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_IN_FLIGHT_STATUSES = {
  pending: {
    owners: [
      "collect-recurring-payments",
      "collect-subscriptions",
      "recover-subscription-collections",
    ],
    staleAfterMs: RECURRING_PAYMENT_COLLECTION_CONFIG.staleAfterMs,
  },
  processing: {
    owners: [
      "collect-recurring-payments",
      "collect-subscriptions",
      "recover-subscription-collections",
    ],
    staleAfterMs: RECURRING_PAYMENT_COLLECTION_CONFIG.staleAfterMs,
  },
  sent: {
    owners: ["collect-subscriptions", "recover-subscription-collections"],
    staleAfterMs: RECURRING_PAYMENT_COLLECTION_CONFIG.staleAfterMs,
  },
} as const satisfies Partial<
  Record<PaymentSubscriptionCollectionAttemptStatus, SubscriptionInFlightStatusOwner>
>;

/** No collection-attempt status rests: every unsettled one is in flight. */
export const PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_RESTING_STATUSES =
  [] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];

export function isPaymentSubscriptionCollectionAttemptTransition(
  from: PaymentSubscriptionCollectionAttemptStatus,
  to: PaymentSubscriptionCollectionAttemptStatus
): boolean {
  return isListedTransition(PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TRANSITIONS, from, to);
}

/** The collection-attempt statuses its table moves to `target` from. */
export function paymentSubscriptionCollectionAttemptSourcesOf(
  target: PaymentSubscriptionCollectionAttemptStatus
): PaymentSubscriptionCollectionAttemptStatus[] {
  return transitionSources(
    PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
    PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_TRANSITIONS,
    target
  );
}

const collectionAttemptMetadataBaseSchema = z.object({
  recurringPaymentId: z.string(),
  initiatedByKeyId: z.string().nullable(),
});
const recurringCollectionAttemptMetadataVariants = [
  collectionAttemptMetadataBaseSchema.extend({ source: z.literal("manual") }),
  collectionAttemptMetadataBaseSchema.extend({ source: z.literal("automated") }),
  collectionAttemptMetadataBaseSchema.extend({
    source: z.literal("retry"),
    initialSource: z.enum(["manual", "automated"]),
    transferId: z.string().nullable(),
    error: z.string(),
    retryAfterAt: z.string(),
  }),
  collectionAttemptMetadataBaseSchema.extend({
    source: z.literal("linked_transfer"),
    initialSource: z.enum(["manual", "automated"]),
    transferId: z.string(),
  }),
] as const;

/** A recurring payment's collection attempt. */
export const recurringCollectionAttemptMetadataSchema = z.discriminatedUnion(
  "source",
  recurringCollectionAttemptMetadataVariants
);
export type RecurringCollectionAttemptMetadata = z.infer<
  typeof recurringCollectionAttemptMetadataSchema
>;

/**
 * A direct subscription's collection attempt (PRO-2493), which no recurring payment owns. Its
 * `source` is how it started, one the attempts table's check already allows; `direct` marks it.
 */
export const directCollectionAttemptMetadataSchema = z.object({
  source: z.enum(["manual", "automated"]),
  direct: z.literal(true),
  initiatedByKeyId: z.string().nullable(),
  /**
   * Set on the `skipped` attempt a keyed collect records when the chain shows its period already
   * pulled, so a retry of that request answers `already_collected` again.
   */
  alreadyCollected: z.literal(true).optional(),
});

/** Any row of `payment_subscription_collection_attempts`. */
export const paymentSubscriptionCollectionAttemptMetadataSchema = z.union([
  directCollectionAttemptMetadataSchema,
  recurringCollectionAttemptMetadataSchema,
]);

/** Whether an attempt belongs to a recurring payment rather than a direct subscription. */
export function isRecurringCollectionAttemptMetadata(
  metadata: PaymentSubscriptionCollectionAttemptMetadata
): metadata is RecurringCollectionAttemptMetadata {
  return !("direct" in metadata);
}
export type PaymentSubscriptionCollectionAttemptMetadata = z.infer<
  typeof paymentSubscriptionCollectionAttemptMetadataSchema
>;

export const PAYMENT_RECURRING_PAYMENT_STATUSES = [
  "pending_activation",
  "activating",
  "active",
  "updating",
  "canceling",
  "resuming",
  "paused",
  "canceled",
  "expired",
] as const;
export type PaymentRecurringPaymentStatus = (typeof PAYMENT_RECURRING_PAYMENT_STATUSES)[number];
/**
 * Every status but `paused`. A `paused` row carries a pause reason (migration 0184), so only the
 * pause, resume, cancel claim and cancel release writes move a row into or out of it; the generic
 * writers take these.
 */
export type UnpausedRecurringPaymentStatus = Exclude<PaymentRecurringPaymentStatus, "paused">;

/**
 * Why SDP paused a recurring payment: a signing policy refusal, repeated
 * collection failures, or an unavailable counterparty or account. The database
 * checks these values and requires a reason exactly while the row is paused.
 */

export const PAYMENT_RECURRING_PAYMENT_ATTEMPT_STATUSES = [
  "processing",
  "confirmed",
  "failed",
] as const;
export type PaymentRecurringPaymentAttemptStatus =
  (typeof PAYMENT_RECURRING_PAYMENT_ATTEMPT_STATUSES)[number];

export const PAYMENT_RECURRING_PAYMENT_ACTIVATION_ATTEMPT_STAGES = [
  "claim",
  "create_plan",
  "authorize_subscription",
  "finalize",
] as const;
export type PaymentRecurringPaymentActivationAttemptStage =
  (typeof PAYMENT_RECURRING_PAYMENT_ACTIVATION_ATTEMPT_STAGES)[number];
export const PAYMENT_RECURRING_PAYMENT_LIFECYCLE_OPERATIONS = ["cancel", "resume"] as const;
export type PaymentRecurringPaymentLifecycleOperation =
  (typeof PAYMENT_RECURRING_PAYMENT_LIFECYCLE_OPERATIONS)[number];
export const PAYMENT_RECURRING_PAYMENT_LIFECYCLE_ATTEMPT_STAGES = [
  "claim",
  "submit",
  "finalize",
] as const;
export type PaymentRecurringPaymentLifecycleAttemptStage =
  (typeof PAYMENT_RECURRING_PAYMENT_LIFECYCLE_ATTEMPT_STAGES)[number];
export const PAYMENT_RECURRING_PAYMENT_UPDATE_ATTEMPT_MODES = [
  "metadata_schedule",
  "replacement",
] as const;
export type PaymentRecurringPaymentUpdateAttemptMode =
  (typeof PAYMENT_RECURRING_PAYMENT_UPDATE_ATTEMPT_MODES)[number];
export const PAYMENT_RECURRING_PAYMENT_UPDATE_ATTEMPT_STAGES = [
  "claim",
  "update_plan",
  "create_plan",
  "authorize_subscription",
  "cancel_old_subscription",
  "finalize",
] as const;
export type PaymentRecurringPaymentUpdateAttemptStage =
  (typeof PAYMENT_RECURRING_PAYMENT_UPDATE_ATTEMPT_STAGES)[number];

export const PAYMENT_RECURRING_PAYMENT_ACTIONS = [
  "activate",
  "collect",
  "cancel",
  "resume",
] as const;
export type PaymentRecurringPaymentAction = (typeof PAYMENT_RECURRING_PAYMENT_ACTIONS)[number];
export const PAYMENT_RECURRING_PAYMENT_SCHEDULE_PRESETS = ["24", "168", "720", "custom"] as const;
export type PaymentRecurringPaymentSchedulePreset =
  (typeof PAYMENT_RECURRING_PAYMENT_SCHEDULE_PRESETS)[number];
export const PAYMENT_RECURRING_PAYMENT_TRANSITION_RESULTS = [
  "already_final",
  "claimable",
  "recoverable",
  "processing",
  "invalid",
] as const;
export type PaymentRecurringPaymentTransitionResult =
  (typeof PAYMENT_RECURRING_PAYMENT_TRANSITION_RESULTS)[number];

export const EDITABLE_RECURRING_PAYMENT_STATUSES = [
  "pending_activation",
  "active",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
export function isEditableRecurringPaymentStatus(status: PaymentRecurringPaymentStatus): boolean {
  return EDITABLE_RECURRING_PAYMENT_STATUSES.some((candidate) => candidate === status);
}
export const COLLECTABLE_RECURRING_PAYMENT_STATUSES = [
  "active",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
/**
 * A recurring payment that collects, or will once resumed from a pause or once
 * its activation or update in flight finishes, or once a cancel in flight fails
 * back:
 * revoke-and-cancel must see all of them, or one mid-way would become active
 * after the revoke that was meant to stop it.
 */
export const LIVE_RECURRING_PAYMENT_STATUSES = [
  ...COLLECTABLE_RECURRING_PAYMENT_STATUSES,
  "paused",
  "activating",
  "updating",
  "canceling",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
export function isCollectableRecurringPaymentStatus(
  status: PaymentRecurringPaymentStatus
): boolean {
  return COLLECTABLE_RECURRING_PAYMENT_STATUSES.some((candidate) => candidate === status);
}
export function isPendingActivationRecurringPaymentStatus(
  status: PaymentRecurringPaymentStatus
): boolean {
  return status === PAYMENT_RECURRING_PAYMENT_STATUSES[0];
}
export function isActivatingRecurringPaymentStatus(status: PaymentRecurringPaymentStatus): boolean {
  return status === PAYMENT_RECURRING_PAYMENT_STATUSES[1];
}
export function isUpdatingRecurringPaymentStatus(status: PaymentRecurringPaymentStatus): boolean {
  return status === PAYMENT_RECURRING_PAYMENT_STATUSES[3];
}
export const RECURRING_PAYMENT_STATUSES_REQUIRING_REACTIVATION = [
  "paused",
  "expired",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
export function doesRecurringPaymentStatusRequireReactivation(
  status: PaymentRecurringPaymentStatus
): boolean {
  return RECURRING_PAYMENT_STATUSES_REQUIRING_REACTIVATION.some(
    (candidate) => candidate === status
  );
}
export const COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE = [
  "pending",
  "processing",
  "sent",
  "confirmed",
] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];
/**
 * The collection attempts that answer a keyed collect (HOO-1918): a live one,
 * as migration 0273's unique index covers. A failed or skipped attempt answers
 * nothing, so the same key runs again.
 */
export const COLLECTION_ATTEMPT_STATUSES_ANSWERING_IDEMPOTENCY_KEY =
  COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE;
export const COLLECTION_ATTEMPT_STATUSES_WITH_SUBMITTED_TRANSFER = [
  "processing",
  "sent",
  "confirmed",
] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];
/**
 * A collection attempt in these has not settled, so it may still pull funds through its
 * subscription's authority: nothing revokes that authority under it (HOO-2339).
 */
export const IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES = [
  "pending",
  "processing",
  "sent",
] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];
export const FAILED_COLLECTION_ATTEMPT_STATUSES = [
  "failed",
] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];
/**
 * The statuses a collection failure's write settles an attempt from, by its outcome: `confirmed`
 * when the attempt's transfer turned out to have landed, else `failed`. Each outcome also rewrites
 * itself, as a recovery re-settling the same attempt does.
 */
export const COLLECTION_ATTEMPT_STATUSES_SETTLING_TO = {
  confirmed: ["pending", "processing", "sent", "confirmed"],
  failed: ["pending", "processing", "sent", "failed"],
} as const satisfies Record<string, readonly PaymentSubscriptionCollectionAttemptStatus[]>;
/** A direct subscription SDP collects from: running, or canceled by its subscriber but not ended. */
export const DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES = [
  "active",
  "canceling",
] as const satisfies readonly PaymentSubscriptionStatus[];

/** Whether SDP collects from a direct subscription in `status`. */
export function isDirectSubscriptionCollectible(status: PaymentSubscriptionStatus): boolean {
  return DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES.some((candidate) => candidate === status);
}
export const COLLECTION_ATTEMPT_INITIAL_STATUSES = [
  "processing",
  "failed",
] as const satisfies readonly PaymentSubscriptionCollectionAttemptStatus[];
export type PaymentSubscriptionCollectionAttemptInitialStatus =
  (typeof COLLECTION_ATTEMPT_INITIAL_STATUSES)[number];
export const IN_FLIGHT_RECURRING_PAYMENT_ATTEMPT_STATUSES = [
  "processing",
] as const satisfies readonly PaymentRecurringPaymentAttemptStatus[];
/**
 * The activation, lifecycle and update attempts that answer a keyed request
 * (HOO-1918): every one but a failed attempt, as migration 0135's unique
 * indexes cover. A failed attempt answers nothing, so the same key runs again.
 */
export const RECURRING_PAYMENT_ATTEMPT_STATUSES_ANSWERING_IDEMPOTENCY_KEY = [
  "processing",
  "confirmed",
] as const satisfies readonly PaymentRecurringPaymentAttemptStatus[];
/**
 * A revoke of a wallet's per-mint Subscriptions authority (HOO-2210): the
 * revoke-subscription-authorities cron's row (migration 0153).
 */
export const SUBSCRIPTION_AUTHORITY_REVOCATION_STATUSES = [
  "processing",
  "confirmed",
  "failed",
] as const;
export type SubscriptionAuthorityRevocationStatus =
  (typeof SUBSCRIPTION_AUTHORITY_REVOCATION_STATUSES)[number];
/** A revoke in these holds the wallet: activation, update and resume wait for it. */
export const SUBSCRIPTION_AUTHORITY_REVOCATION_HOLDING_STATUSES = [
  "processing",
] as const satisfies readonly SubscriptionAuthorityRevocationStatus[];
/**
 * A recurring payment in these no longer needs its authority, at once: a
 * cancel is terminal (HOO-2339) and nothing resumes an expired schedule. Every
 * other status needs it, or may again; `paused` keeps it for its resume.
 */
export const RECURRING_PAYMENT_STATUSES_RELEASING_AUTHORITY = [
  "canceled",
  "expired",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
/**
 * A subscription in these no longer needs its authority: a recurring payment's at once, a
 * standalone one once its last billing period is over, since its subscriber can still resume it
 * until then.
 */
export const PAYMENT_SUBSCRIPTION_STATUSES_RELEASING_AUTHORITY = [
  "canceled",
  "expired",
] as const satisfies readonly PaymentSubscriptionStatus[];
/**
 * A subscription in these was recorded before its authorization was sent. It stops holding its
 * authority once nothing can still authorize it: no live recurring payment names it and no update
 * in flight is creating it (a failed attempt has proven its authorization never landed).
 */
export const PAYMENT_SUBSCRIPTION_STATUSES_AWAITING_AUTHORIZATION = [
  "pending_authorization",
] as const satisfies readonly PaymentSubscriptionStatus[];
/**
 * A recurring payment in these may be about to use its wallet's authority before it records the
 * authority on its row, so nothing on that wallet is revoked meanwhile.
 */
export const RECURRING_PAYMENT_STATUSES_CLAIMING_AUTHORITY = [
  "activating",
  "updating",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
export function isInFlightRecurringPaymentAttemptStatus(
  status: PaymentRecurringPaymentAttemptStatus
): boolean {
  return IN_FLIGHT_RECURRING_PAYMENT_ATTEMPT_STATUSES.some((candidate) => candidate === status);
}
/**
 * The status a cancel holds a schedule in while its on-chain cancel is in
 * flight. It is the only lifecycle operation with one: resume is a database
 * transition (HOO-2340), so nothing writes `resuming`, which stays in
 * {@link PAYMENT_RECURRING_PAYMENT_STATUSES} only until a migration drops it
 * from the table's CHECK.
 */
export const RECURRING_PAYMENT_CANCEL_PROCESSING_STATUS =
  "canceling" as const satisfies PaymentRecurringPaymentStatus;
export function isCancelingRecurringPaymentStatus(status: PaymentRecurringPaymentStatus): boolean {
  return status === RECURRING_PAYMENT_CANCEL_PROCESSING_STATUS;
}
export const RECURRING_PAYMENT_STATUSES_RECOVERABLE_BY_CRON = [
  "activating",
  RECURRING_PAYMENT_CANCEL_PROCESSING_STATUS,
] as const satisfies readonly PaymentRecurringPaymentStatus[];
export const RECURRING_PAYMENT_STATUSES_WITH_RECOVERABLE_COLLECTION = [
  "active",
  "canceling",
  "canceled",
] as const satisfies readonly PaymentRecurringPaymentStatus[];
export type RecurringPaymentStatusWithRecoverableCollection =
  (typeof RECURRING_PAYMENT_STATUSES_WITH_RECOVERABLE_COLLECTION)[number];
export function hasRecoverableRecurringPaymentCollection(
  status: PaymentRecurringPaymentStatus
): boolean {
  return RECURRING_PAYMENT_STATUSES_WITH_RECOVERABLE_COLLECTION.some(
    (candidate) => candidate === status
  );
}
/**
 * A cancel is terminal (HOO-2339): nothing claims `canceled`, so a canceled
 * schedule never collects or resumes again. Cancel claims a running or paused
 * schedule and holds it in {@link RECURRING_PAYMENT_CANCEL_PROCESSING_STATUS}
 * while its on-chain cancel lands. Resume only brings back a schedule SDP
 * paused (HOO-2340), whose delegation is still on chain, so it is a database
 * transition with no processing status.
 */
export const RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS = {
  cancel: { claimableStatuses: ["active", "paused"], finalStatus: "canceled" },
  resume: { claimableStatuses: ["paused"], finalStatus: "active" },
} as const satisfies Record<
  PaymentRecurringPaymentLifecycleOperation,
  {
    claimableStatuses: readonly PaymentRecurringPaymentStatus[];
    finalStatus: PaymentRecurringPaymentStatus;
  }
>;

/** A status a lifecycle operation claims from. */
export type RecurringPaymentLifecycleClaimableStatus =
  (typeof RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS)[PaymentRecurringPaymentLifecycleOperation]["claimableStatuses"][number];

/** Whether `operation` may claim a recurring payment in `status`. */
export function isRecurringPaymentLifecycleClaimableStatus(
  operation: PaymentRecurringPaymentLifecycleOperation,
  status: PaymentRecurringPaymentStatus
): status is RecurringPaymentLifecycleClaimableStatus {
  const claimable: readonly PaymentRecurringPaymentStatus[] =
    RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS[operation].claimableStatuses;
  return claimable.some((candidate) => candidate === status);
}

/**
 * The subscription statuses a recurring payment's cancel proceeds from: `active` before its
 * on-chain cancel, and `canceled` when a retried cancel finds it already landed.
 */
export const PAYMENT_SUBSCRIPTION_STATUSES_CANCELABLE_BY_RECURRING_PAYMENT = [
  "active",
  "canceled",
] as const satisfies readonly PaymentSubscriptionStatus[];

/** Whether a recurring payment's cancel may proceed with its subscription in `status`. */
export function isSubscriptionCancelableByRecurringPayment(
  status: PaymentSubscriptionStatus
): boolean {
  return PAYMENT_SUBSCRIPTION_STATUSES_CANCELABLE_BY_RECURRING_PAYMENT.some(
    (candidate) => candidate === status
  );
}

export const RECURRING_PAYMENT_ACTIVATION_TRANSITION = {
  processingStatus: "activating",
  claimableStatus: "pending_activation",
  finalStatus: "active",
} as const satisfies Record<
  "processingStatus" | "claimableStatus" | "finalStatus",
  PaymentRecurringPaymentStatus
>;

export const RECURRING_PAYMENT_UPDATE_TRANSITION = {
  processingStatus: "updating",
  claimableStatuses: EDITABLE_RECURRING_PAYMENT_STATUSES,
} as const satisfies {
  processingStatus: PaymentRecurringPaymentStatus;
  claimableStatuses: readonly PaymentRecurringPaymentStatus[];
};

/**
 * Every status a money route's answer can show for the movement it made: a
 * transfer, a batch, a recurring schedule, a collection attempt, or a
 * private-channel transfer.
 */
export type MoneyMovementStatus =
  | PaymentTransferStatus
  | PaymentTransferBatchStatus
  | PaymentRecurringPaymentStatus
  | PaymentSubscriptionCollectionAttemptStatus
  | PrivateChannelTransferStatus;

const MONEY_MOVEMENT_STATUSES: ReadonlySet<string> = new Set<MoneyMovementStatus>([
  ...PAYMENT_TRANSFER_STATUSES,
  ...PAYMENT_TRANSFER_BATCH_STATUSES,
  ...PAYMENT_RECURRING_PAYMENT_STATUSES,
  ...PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
  ...PRIVATE_CHANNEL_TRANSACTION_STATUSES,
]);

/** Whether a status a response carries is one of {@link MoneyMovementStatus}. */
export function isMoneyMovementStatus(status: string): status is MoneyMovementStatus {
  return MONEY_MOVEMENT_STATUSES.has(status);
}

/**
 * Statuses that mean a money movement is still under way (APE-461): a
 * transfer not yet in a terminal or successful status (pending, processing,
 * awaiting payment, settling; a batch uses the same in-flight names), a
 * collection attempt not yet settled (pending, processing, sent), a recurring schedule mid-transition (the statuses the cron
 * recovers, plus the update's processing status), and a private-channel
 * transfer without a verdict (APE-593). While an answer shows one, a client
 * keeps the request's Idempotency-Key.
 */
export const NON_FINAL_MONEY_MOVEMENT_STATUSES: readonly MoneyMovementStatus[] = [
  ...new Set<MoneyMovementStatus>([
    ...NON_TERMINAL_RAMP_TRANSFER_STATUSES.filter(
      (status) => !isSuccessfulPaymentTransferStatus(status)
    ),
    ...RECURRING_PAYMENT_STATUSES_RECOVERABLE_BY_CRON,
    RECURRING_PAYMENT_UPDATE_TRANSITION.processingStatus,
    ...IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES,
    ...PRIVATE_CHANNEL_TRANSACTION_STATUSES.filter(
      (status) => !isPrivateChannelDepositTerminal(status)
    ),
  ]),
];

/** Whether a money movement in this status is still under way ({@link NON_FINAL_MONEY_MOVEMENT_STATUSES}). */
export function isMoneyMovementInFlight(status: MoneyMovementStatus): boolean {
  return NON_FINAL_MONEY_MOVEMENT_STATUSES.includes(status);
}

export function isCanceledRecurringPaymentStatus(status: PaymentRecurringPaymentStatus): boolean {
  return status === RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS.cancel.finalStatus;
}

export interface PaymentSubscriptionPlan {
  id: string;
  organizationId: string;
  projectId: string;
  ownerWalletId: string;
  ownerAddress: string;
  token: string;
  amount: string;
  periodHours: number;
  programPlanId: string;
  planPda: string | null;
  destinationAddress: string | null;
  pullerWalletId: string | null;
  pullerAddress: string | null;
  metadataUri: string | null;
  status: PaymentSubscriptionPlanStatus;
  /**
   * The address-book entry a direct plan pays into (PRO-2493); null on a plan a recurring
   * payment created, and on a draft with no destination yet.
   */
  destination: PaymentSubscriptionPlanDestination | null;
  /** When SDP read the plan back from chain and turned it `active`. */
  activatedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PaymentSubscriptionPlanDestination =
  | { type: "counterparty_account"; counterpartyAccountId: string }
  | { type: "wallet"; walletId: string };

export interface PaymentSubscription {
  id: string;
  organizationId: string;
  projectId: string;
  planId: string;
  counterpartyId: string;
  subscriberAddress: string;
  subscriberTokenAccount: string | null;
  subscriptionPda: string | null;
  subscriptionAuthorityAddress: string | null;
  authorizationSignature: string | null;
  status: PaymentSubscriptionStatus;
  currentPeriodStartAt: string | null;
  nextCollectionDueAt: string | null;
  cancelAt: string | null;
  canceledAt: string | null;
  /**
   * Why SDP paused a direct subscription: `failed_attempts`, `custody_policy_refused`,
   * `custody_approval_required` or `destination_unavailable`.
   */
  pausedReason: PaymentSubscriptionPauseReason | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentSubscriptionCollectionAttempt {
  id: string;
  organizationId: string;
  projectId: string;
  subscriptionId: string;
  transferId: string | null;
  token: string;
  amount: string;
  dueAt: string;
  attemptedAt: string | null;
  status: PaymentSubscriptionCollectionAttemptStatus;
  signature: string | null;
  error: string | null;
  metadata: PaymentSubscriptionCollectionAttemptMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentRecurringPayment {
  id: string;
  organizationId: string;
  projectId: string;
  sourceCustodyWalletId: string | null;
  sourceProviderWalletId: string;
  sourceAddress: string;
  counterpartyId: string;
  counterpartyAccountId: string;
  destinationAddress: string;
  destinationTokenAccount: string | null;
  token: string;
  amount: string;
  periodHours: number;
  firstCollectionAt: string | null;
  nextCollectionDueAt: string | null;
  planId: string | null;
  subscriptionId: string | null;
  planPda: string | null;
  planCreatedAt: string | null;
  planCreationSignature: string | null;
  subscriptionPda: string | null;
  subscriptionAuthorityAddress: string | null;
  authorizationSignature: string | null;
  status: PaymentRecurringPaymentStatus;
  /** Why SDP paused it; set exactly while `status` is `paused`. */
  pausedReason: RecurringPaymentPauseReason | null;
  metadataUri: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export const PAYMENT_REQUEST_STATUSES = [
  "awaiting_payment",
  "paid",
  "canceled",
  "expired",
] as const;
export type PaymentRequestStatus = (typeof PAYMENT_REQUEST_STATUSES)[number];

/**
 * Whether a payment request in each status can still be paid through its `/pay` link. A payable
 * status is not enough on its own: an `awaiting_payment` request past its `expiresAt` is not
 * payable either.
 */
export const PAYMENT_REQUEST_STATUS_PAYABLE = {
  awaiting_payment: true,
  paid: false,
  canceled: false,
  expired: false,
} as const satisfies Record<PaymentRequestStatus, boolean>;

/** Reports whether a payment request's status still admits a payment through its link. */
export function isPayablePaymentRequestStatus(status: PaymentRequestStatus): boolean {
  return PAYMENT_REQUEST_STATUS_PAYABLE[status];
}

/**
 * Whether a payment request can still be paid at `now`: a payable status, and not past its
 * expiry. `/pay` and the dashboard both decide with it.
 *
 * @param request - The request's status and expiry.
 * @param request.status - Its stored status.
 * @param request.expiresAt - Its expiry, or null for one that never expires.
 * @param now - The time to judge at, in epoch milliseconds.
 * @returns True while the request's link can still be paid.
 */
export function isPaymentRequestPayableAt(
  request: { status: PaymentRequestStatus; expiresAt: string | null },
  now: number
): boolean {
  return (
    isPayablePaymentRequestStatus(request.status) &&
    !isStoredDeadlineReached(request.expiresAt, now)
  );
}

/** The statuses that close a payment request: every status that no longer admits a payment. */
export type ClosedPaymentRequestStatus = {
  [Status in PaymentRequestStatus]: (typeof PAYMENT_REQUEST_STATUS_PAYABLE)[Status] extends true
    ? never
    : Status;
}[PaymentRequestStatus];

/** Reports whether a payment request is closed: paid, or closed without a payment. */
export function isClosedPaymentRequestStatus(
  status: PaymentRequestStatus
): status is ClosedPaymentRequestStatus {
  return !isPayablePaymentRequestStatus(status);
}

export const PAYMENT_REQUEST_CLOSED_STATUSES = PAYMENT_REQUEST_STATUSES.filter(
  isClosedPaymentRequestStatus
);

/**
 * Whether each status closes a payment request without a payment: a payer who signed before it
 * closed can still land the transfer, and the reconciler records that money as a late payment.
 */
export const PAYMENT_REQUEST_STATUS_CLOSED_UNPAID = {
  awaiting_payment: false,
  paid: false,
  canceled: true,
  expired: true,
} as const satisfies Record<PaymentRequestStatus, boolean>;

/** The statuses that close a payment request without a payment. */
export type ClosedUnpaidPaymentRequestStatus = {
  [Status in PaymentRequestStatus]: (typeof PAYMENT_REQUEST_STATUS_CLOSED_UNPAID)[Status] extends true
    ? Status
    : never;
}[PaymentRequestStatus];

/** Reports whether a payment request closed without a payment, so a late one can still settle it. */
export function isClosedUnpaidPaymentRequestStatus(
  status: PaymentRequestStatus
): status is ClosedUnpaidPaymentRequestStatus {
  return PAYMENT_REQUEST_STATUS_CLOSED_UNPAID[status];
}

export interface PaymentRequestLifecycleEvent {
  status: PaymentRequestStatus;
  at: string;
}

/**
 * A payment request as reads return it. It carries no link token: that is a
 * bearer secret, returned only by {@link CreatedPaymentRequest} and
 * {@link PaymentRequestLink} (APE-849).
 */
export interface PaymentRequest {
  id: string;
  organizationId: string;
  projectId: string | null;
  walletId: string;
  destinationAddress: string;
  token: string;
  amount: string;
  reference: string;
  status: PaymentRequestStatus;
  expiresAt: string | null;
  fulfilledByTransferId: string | null;
  paidLate: boolean;
  lastCheckedAt?: string | null;
  /** The API key that canceled it; null when a member did or it is not canceled. */
  canceledByApiKeyId: string | null;
  /** The member who canceled it; null when an API key did or it is not canceled. */
  canceledByUserId: string | null;
  canceledAt: string | null;
  lifecycle: PaymentRequestLifecycleEvent[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The create response: the record plus the token behind its hosted `/pay/{publicToken}` link. */
export interface CreatedPaymentRequest extends PaymentRequest {
  publicToken: string;
}

/**
 * `GET /v1/payments/requests/{id}/link-token` (`payment_requests.manage`): the
 * request's link token.
 */
export interface PaymentRequestLink {
  id: string;
  publicToken: string;
}

export interface ListPaymentRequestsResponse {
  paymentRequests: PaymentRequest[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CreatePaymentSubscriptionPlanRequest {
  ownerWalletId: string;
  token: string;
  amount: string;
  periodHours: number;
  programPlanId?: string;
  planPda?: string;
  destinationAddress?: string;
  pullerWalletId?: string;
  metadataUri?: string;
  status?: PaymentSubscriptionPlanStatus;
}

export interface UpdatePaymentSubscriptionPlanRequest {
  planPda?: string | null;
  destinationAddress?: string | null;
  pullerWalletId?: string | null;
  metadataUri?: string | null;
  status?: PaymentSubscriptionPlanStatus;
}

export interface CreatePaymentSubscriptionRequest {
  planId: string;
  counterpartyId: string;
  subscriberAddress: string;
  subscriberTokenAccount?: string;
  subscriptionPda?: string;
  subscriptionAuthorityAddress?: string;
  authorizationSignature?: string;
  status?: PaymentSubscriptionStatus;
  currentPeriodStartAt?: string;
  nextCollectionDueAt?: string;
}

export interface UpdatePaymentSubscriptionRequest {
  subscriberTokenAccount?: string | null;
  subscriptionPda?: string | null;
  subscriptionAuthorityAddress?: string | null;
  authorizationSignature?: string | null;
  status?: PaymentSubscriptionStatus;
  currentPeriodStartAt?: string | null;
  nextCollectionDueAt?: string | null;
  cancelAt?: string | null;
  canceledAt?: string | null;
}

export interface CreatePaymentSubscriptionCollectionAttemptRequest {
  amount?: string;
  token?: string;
  dueAt?: string;
  attemptedAt?: string;
  status?: PaymentSubscriptionCollectionAttemptStatus;
  transferId?: string;
  signature?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface CreatePaymentRecurringPaymentRequest {
  sourceCustodyWalletId: string;
  counterpartyId: string;
  counterpartyAccountId: string;
  token: string;
  amount: string;
  periodHours: number;
  firstCollectionAt?: string;
  metadataUri?: string;
}

export interface UpdatePaymentRecurringPaymentRequest {
  /** The `updatedAt` of the version the caller reviewed; a stale one answers 409 (HOO-2562). */
  expectedUpdatedAt?: string;
  sourceCustodyWalletId?: string;
  counterpartyId?: string;
  counterpartyAccountId?: string;
  token?: string;
  amount?: string;
  periodHours?: number;
  firstCollectionAt?: string | null;
  nextCollectionDueAt?: string | null;
  metadataUri?: string | null;
}

/**
 * What became of the token approval a canceled recurring payment relied on (HOO-2339). Every
 * recurring payment on one wallet and token shares one approval, to the Subscriptions program's
 * per-mint authority: `revoked` once a revoke of it has confirmed since the cancel, `kept` while
 * other live recurring payments on that wallet and token, in any project, still use it
 * (`sharedWith` names those in the same project),
 * and `revoking` when nothing else uses it but the revoke has not confirmed yet (it waits for a
 * collection in flight, or failed and the hourly sweep retries it).
 */
export const RECURRING_PAYMENT_TOKEN_APPROVAL_STATUSES = ["revoked", "kept", "revoking"] as const;
export type RecurringPaymentTokenApprovalStatus =
  (typeof RECURRING_PAYMENT_TOKEN_APPROVAL_STATUSES)[number];

export interface RecurringPaymentTokenApproval {
  status: RecurringPaymentTokenApprovalStatus;
  /** The approval's delegate: the per-mint subscription authority. */
  delegate: string;
  /**
   * The other live recurring payments in the same project on the same wallet and token, empty
   * unless `kept`. Ones in other projects keep it too but are not named here.
   */
  sharedWith: { id: string; status: PaymentRecurringPaymentStatus }[];
}

export interface PaymentRecurringPaymentResponse {
  recurringPayment: PaymentRecurringPayment;
  /** Set on a canceled recurring payment's cancel and get responses (HOO-2339). */
  tokenApproval?: RecurringPaymentTokenApproval;
}

export interface PaymentRecurringPaymentCollectionResponse {
  recurringPayment: PaymentRecurringPayment;
  collectionAttempt: PaymentSubscriptionCollectionAttempt;
  transfer: PaymentTransferSummary;
}

export interface ListPaymentRecurringPaymentsResponse {
  recurringPayments: PaymentRecurringPayment[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PaymentSubscriptionPlanResponse {
  subscriptionPlan: PaymentSubscriptionPlan;
}

export interface ListPaymentSubscriptionPlansResponse {
  subscriptionPlans: PaymentSubscriptionPlan[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PaymentSubscriptionResponse {
  subscription: PaymentSubscription;
}

/**
 * A transaction SDP built for a direct subscription's subscriber to sign (PRO-2493). Sign
 * `transaction` as it is and submit it: SDP adds the fee-payer signature and broadcasts.
 */
export interface PaymentSubscriptionPreparedTransaction {
  id: string;
  subscriptionId: string;
  operation: PaymentSubscriptionPreparedTransactionOperation;
  status: PaymentSubscriptionPreparedTransactionStatus;
  /** Base64 wire transaction with empty signature slots. */
  transaction: string;
  /** The block height after which the transaction can no longer land. */
  lastValidBlockHeight: string;
  /** The subscriber, who signs, and SDP's fee payer, who signs at submit. */
  requiredSigners: string[];
  signature: string | null;
  error: string | null;
  submittedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface PaymentSubscriptionPreparedTransactionResponse {
  subscription: PaymentSubscription;
  preparedTransaction: PaymentSubscriptionPreparedTransaction;
}

export interface ListPaymentSubscriptionsResponse {
  subscriptions: PaymentSubscription[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PaymentSubscriptionCollectionAttemptResponse {
  collectionAttempt: PaymentSubscriptionCollectionAttempt;
}

/**
 * What a direct subscription's collect did (PRO-2493), the one list the service, the OpenAPI
 * document and the dashboard read:
 * - `collected`: one period's amount was pulled into the plan's destination.
 * - `already_collected`: the chain says this period was already pulled; the due time moved on.
 * - `skipped`: money admission refused it; the period is skipped, never caught up.
 * - `ended`: the subscription ends before this period starts; the reconciler records the end.
 * - `failed`: the pull failed; the period is retried, and the subscription pauses after too many.
 */
export const PAYMENT_SUBSCRIPTION_COLLECT_OUTCOMES = [
  "collected",
  "already_collected",
  "skipped",
  "ended",
  "failed",
] as const;
export type PaymentSubscriptionCollectOutcome =
  (typeof PAYMENT_SUBSCRIPTION_COLLECT_OUTCOMES)[number];

/** A direct subscription's collect (PRO-2493): what happened, and the attempt it wrote. */
export interface PaymentSubscriptionCollectionResponse {
  subscription: PaymentSubscription;
  /**
   * Null when nothing was attempted: the subscription ended, or an unkeyed collect found the period
   * already collected. A keyed collect that finds it already collected records a `skipped` attempt.
   */
  collectionAttempt: PaymentSubscriptionCollectionAttempt | null;
  outcome: PaymentSubscriptionCollectOutcome;
}

export interface ListPaymentSubscriptionCollectionAttemptsResponse {
  collectionAttempts: PaymentSubscriptionCollectionAttempt[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CryptoDepositPaymentRampInstruction {
  provider: RampProviderId;
  kind: "crypto_deposit";
  /** Solana address the user should send crypto to. */
  destinationAddress: Address;
  /** SDP-supported crypto asset to send. */
  cryptoCurrency: CryptoAssetSymbol;
  /** SDP-supported blockchain network for the destination address. */
  network: CryptoRailNetwork;
  /** Provider-side reference or memo required to match the deposit, when applicable. */
  reference?: string;
  instructionsNotes?: string;
}

export type PaymentRampInstruction = never;

export const RAMP_DIRECTIONS = ["onramp", "offramp"] as const;

export type RampDirection = (typeof RAMP_DIRECTIONS)[number];

export interface PaymentRampEstimateFees {
  currency: RampFiatCurrency | CryptoAssetSymbol;
  total: string;
  network?: string;
  networkCurrency?: RampFiatCurrency | CryptoAssetSymbol;
  provider?: string;
  providerCurrency?: RampFiatCurrency | CryptoAssetSymbol;
}

export interface PaymentRampEstimate {
  provider: RampProviderId;
  direction: RampDirection;
  fiatCurrency: RampFiatCurrency;
  assetRail: CryptoRailId;
  /** On-ramp: the fiat that buys the crypto, the provider's fees apart. Off-ramp: the payout. */
  fiatAmount: string;
  cryptoAmount: string;
  /** What one unit of the crypto costs in the fiat, in both directions. */
  exchangeRate: string;
  /** On-ramp only: what the customer pays in all, `fiatAmount` plus the provider's fees. */
  totalFiatAmount?: string;
  fees: PaymentRampEstimateFees;
  minFiatAmount?: string;
  maxFiatAmount?: string;
  expiresAt?: string;
}

export interface RampProviderEstimateSuccess {
  provider: RampProviderId;
  status: "ok";
  estimate: PaymentRampEstimate;
}

/** The provider supports this pair, but the rate is only known at quote time. */
export interface RampProviderEstimateUnsupported {
  provider: RampProviderId;
  status: "unsupported";
}

/** The provider's estimate call failed. */
export interface RampProviderEstimateFailure {
  provider: RampProviderId;
  status: "error";
  error: string;
}

/**
 * The staged-provider rule refused the provider for the project, so it was
 * never called: a refusal outcome, not a fault. `reason` is the rule's
 * machine-readable verdict, the same one its 403 carries as `details.reason`.
 */
export interface RampProviderEstimateRefusal {
  provider: RampProviderId;
  status: "error";
  error: string;
  reason: StagedProviderRefusalReason;
}

/** Why a provider refuses an amount for a pair. */
export const RAMP_AMOUNT_LIMIT_REASONS = ["amount_below_minimum", "amount_above_maximum"] as const;
export type RampAmountLimitReason = (typeof RAMP_AMOUNT_LIMIT_REASONS)[number];

/** The bound an amount crossed, in the currency the amount was given in. */
export interface RampAmountLimit {
  amount: string;
  currency: string;
}

/** The provider takes no such amount for this pair: a refusal with its bound, not a fault. */
export interface RampProviderEstimateOutOfRange {
  provider: RampProviderId;
  status: "error";
  error: string;
  reason: RampAmountLimitReason;
  limit: RampAmountLimit;
}

export type RampProviderEstimateResult =
  | RampProviderEstimateSuccess
  | RampProviderEstimateUnsupported
  | RampProviderEstimateFailure
  | RampProviderEstimateRefusal
  | RampProviderEstimateOutOfRange;

export interface PaymentRampEstimateEnvelope {
  data?: {
    estimates?: RampProviderEstimateResult[];
  };
  error?: {
    message?: string;
  };
}

export const RAMPS_MEMO_LIMITS = {
  maxEntries: 20,
  maxKeyLength: 64,
  maxValueLength: 256,
} as const satisfies Record<string, number>;

export interface PaymentOnrampQuoteRequest {
  provider: RampProviderId;
  counterpartyId: string;
  destinationCustodyWalletId: string;
  assetRail: CryptoRailId;
  fiatCurrency: RampFiatCurrency;
  fiatAmount: string;
  rampsMemo?: Record<string, string>;
}

interface PaymentOfframpQuoteRequestBase {
  counterpartyId: string;
  sourceCustodyWalletId: string;
  assetRail: CryptoRailId;
  cryptoAmount: string;
  rampsMemo?: Record<string, string>;
}

export type PaymentOfframpQuoteRequest = PaymentOfframpQuoteRequestBase & {
  provider: RampProviderId;
  fiatCurrency?: RampFiatCurrency;
};

export type PaymentRampQuoteDeliveryMode = "manual_instructions" | "hosted" | "session_widget";

interface BasePaymentRampQuote {
  id: string;
  provider: RampProviderId;
  /** Every provider's quote opens its transfer before the customer pays. */
  status: "pending";
  deliveryMode: PaymentRampQuoteDeliveryMode;
}

export type PaymentRampQuote =
  | (BasePaymentRampQuote & {
      provider: "moonpay";
      deliveryMode: "hosted";
      hostedUrl: string;
    })
  | (BasePaymentRampQuote & {
      provider: "stripe";
      deliveryMode: "session_widget";
      clientSecret: string;
      sessionId: string;
      publishableKey: string;
      redirectUrl?: string;
    });
