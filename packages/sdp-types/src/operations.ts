import { z } from "zod";
import { SDP_ENVIRONMENTS } from "./api-keys";
import {
  EARN_MOVEMENT_STATUSES,
  EARN_SWAP_MAX_SLIPPAGE_BPS,
  EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
} from "./earn";
import { EARN_WITHDRAWAL_SETTLEMENTS } from "./earn-withdrawal-routes";
import { normalizeDecimalString } from "./idempotency";
import { parseStoredTimestamp } from "./timestamps";
import { activityWalletSchema } from "./unified-transactions";
import { SOLANA_CLUSTERS } from "./well-known-tokens";

/** A tab advertises the operation fields and actions it supports. */
export const OPERATION_FEATURES_HEADER = "sdp-operation-features";
export const OPERATION_FEATURES = {
  custodyDeadline: "custody-deadline",
  payoutTerms: "payout-terms",
  payoutMovement: "payout-movement",
  requestAmount: "request-amount",
  withdrawalCancellation: "withdrawal-cancellation",
} as const satisfies Record<string, Lowercase<string>>;

/** A capability the dashboard can advertise. */
export type OperationFeature = (typeof OPERATION_FEATURES)[keyof typeof OPERATION_FEATURES];

/** Keep only known, whole tokens in a stable order across the dashboard proxy. */
export function operationFeatures(header: string | null | undefined): OperationFeature[] {
  const requested = new Set(header?.split(",").map((token) => token.trim()));
  return Object.values(OPERATION_FEATURES).filter((feature) => requested.has(feature));
}

/** The reconciliation verdict recorded with a failed Earn transaction. */
export const earnTransactionFailureCodeSchema = z.enum([
  "TRANSACTION_EXPIRED",
  "TRANSACTION_FAILED",
]);
export type EarnTransactionFailureCode = z.infer<typeof earnTransactionFailureCodeSchema>;

/** Lifecycle states included in movement history. */
export const MOVEMENT_OPERATION_STATUSES = [
  "queued",
  "awaiting_signature",
  "submitted",
  "settling",
  "completed",
  "failed",
  "cancelled",
] as const;

/** Lifecycle of one economic intent, independent of its transaction attempts. */
export const OPERATION_STATUSES = ["prepared", ...MOVEMENT_OPERATION_STATUSES] as const;

/** A lifecycle state included in movement history. */
export type MovementOperationStatus = (typeof MOVEMENT_OPERATION_STATUSES)[number];

const MOVEMENT_STATUS_SET = new Set<OperationStatus>(MOVEMENT_OPERATION_STATUSES);

/** Whether an operation belongs in movement history. */
export function isMovementOperationStatus(
  status: OperationStatus
): status is MovementOperationStatus {
  return MOVEMENT_STATUS_SET.has(status);
}

/** The complement keeps the SQL query compatible with the partial movement-history index. */
export const NON_MOVEMENT_OPERATION_STATUSES = OPERATION_STATUSES.filter(
  (status) => !isMovementOperationStatus(status)
);

/** Terminal observations never regress to an executable state. */
export const TERMINAL_OPERATION_STATUSES = ["completed", "failed", "cancelled"] as const;

const TERMINAL_OPERATION_STATUS_SET = new Set<OperationStatus>(TERMINAL_OPERATION_STATUSES);

/** Whether an operation status is terminal. */
export function isTerminalOperationStatus(status: OperationStatus): boolean {
  return TERMINAL_OPERATION_STATUS_SET.has(status);
}

/** Operations that ended without completing their intent. */
export const UNSUCCESSFUL_OPERATION_STATUSES = [
  "failed",
  "cancelled",
] as const satisfies readonly OperationStatus[];

const UNSUCCESSFUL_OPERATION_STATUS_SET = new Set<OperationStatus>(UNSUCCESSFUL_OPERATION_STATUSES);

/** Whether an operation ended without completing its intent. */
export function isUnsuccessfulOperationStatus(status: OperationStatus): boolean {
  return UNSUCCESSFUL_OPERATION_STATUS_SET.has(status);
}

/** Work is accepted but submission to the chain is still unconfirmed. */
export const PRE_SUBMISSION_OPERATION_STATUSES = [
  "queued",
  "awaiting_signature",
] as const satisfies readonly OperationStatus[];

export function isAwaitingSubmission(status: OperationStatus): boolean {
  return PRE_SUBMISSION_OPERATION_STATUSES.some((value) => value === status);
}

/**
 * Accepted work SDP's own pipeline is moving (queue, custody signature, confirmation), as
 * opposed to waiting on the user (`prepared`) or on a provider (`settling`, which can take days).
 */
export const SDP_PROGRESS_OPERATION_STATUSES = [
  ...PRE_SUBMISSION_OPERATION_STATUSES,
  "submitted",
] as const satisfies readonly OperationStatus[];

const SDP_PROGRESS_OPERATION_STATUS_SET = new Set<OperationStatus>(SDP_PROGRESS_OPERATION_STATUSES);

/** Whether SDP's own pipeline is moving an operation in this status. */
export function isSdpProgressOperationStatus(status: OperationStatus): boolean {
  return SDP_PROGRESS_OPERATION_STATUS_SET.has(status);
}

/** Only these terminal states can carry a delivery, recovery or return of shares. */
export const SETTLEMENT_OPERATION_STATUSES = [
  "completed",
  "cancelled",
] as const satisfies readonly OperationStatus[];

const SETTLEMENT_OPERATION_STATUS_SET = new Set<OperationStatus>(SETTLEMENT_OPERATION_STATUSES);

/** Whether settlement is possible. The result still has to prove what moved. */
export function isSettlementOperationStatus(status: OperationStatus): boolean {
  return SETTLEMENT_OPERATION_STATUS_SET.has(status);
}

/** Whether an execution transition requires an authoritative domain resource reference. */
export function operationTransitionRequiresResourceReference(status: OperationStatus): boolean {
  return isSettlementOperationStatus(status);
}

/** Operator recovery may finish a settling release or replay an existing completion. */
export const REDEMPTION_RELEASE_OPERATOR_RECOVERY_STATUSES = [
  "settling",
  "completed",
] as const satisfies readonly OperationStatus[];

const REDEMPTION_RELEASE_OPERATOR_RECOVERY_STATUS_SET = new Set<OperationStatus>(
  REDEMPTION_RELEASE_OPERATOR_RECOVERY_STATUSES
);

/** Whether a release status permits operator recovery or its idempotent replay. */
export function isRedemptionReleaseOperatorRecoveryStatus(status: OperationStatus): boolean {
  return REDEMPTION_RELEASE_OPERATOR_RECOVERY_STATUS_SET.has(status);
}

/**
 * The status an operation projection reports: live evidence may advance an
 * operation, but never moves one that is already terminal.
 */
export function projectedOperationStatus(
  current: OperationStatus,
  observed: OperationStatus
): OperationStatus {
  return isTerminalOperationStatus(current) ? current : observed;
}

/** Listing can select one exact state, nonterminal work, or movement history. */
export const operationStatusFilterSchema = z.enum([...OPERATION_STATUSES, "active", "movement"]);

/** The shared legal transition matrix; terminal states cannot reopen. */
export const OPERATION_TRANSITIONS = {
  prepared: ["queued", "awaiting_signature", "submitted", "failed", "cancelled"],
  queued: ["awaiting_signature", "submitted", "settling", "completed", "failed", "cancelled"],
  awaiting_signature: ["queued", "submitted", "settling", "completed", "failed", "cancelled"],
  submitted: ["settling", "completed", "failed", "cancelled"],
  settling: ["completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
} as const satisfies Record<(typeof OPERATION_STATUSES)[number], readonly string[]>;

/** The supported initial operation families. */
export const OPERATION_KINDS = ["earn.deposit", "earn.withdraw"] as const;

const identifier = z.string().min(1).max(256);
const decimal = z
  .string()
  .max(128)
  .regex(/^\d+(?:\.\d+)?$/, "Use a decimal amount such as 10.5")
  .transform(normalizeDecimalString);
const positiveDecimal = decimal.refine((value) => /[1-9]/.test(value), "Amount must be positive");

/** Explicit token units; valuation in USD is a separate observation. */
export const operationAmountSchema = z.strictObject({ mint: identifier, value: decimal });

/** The owner's wallet signs; an SDP custody wallet is the optional alternative. */
export const operationSourceSchema = z.union(
  [
    z.strictObject({
      ownerAddress: identifier.describe(
        "The wallet that signs and owns the position. It pays fees unless you name another payer or request SDP sponsorship. A program the transaction invokes cannot pay fees. The wallet doesn't need to be registered with SDP."
      ),
    }),
    z.strictObject({
      walletId: identifier.describe(
        "The custody wallet's SDP `id` (cwlt_…) from `GET /v1/wallets`."
      ),
    }),
  ],
  { error: "Choose either source.ownerAddress or source.walletId" }
);

/** Every withdrawal quantity declares whether it names shares, tokens or held intermediate. */
export const operationWithdrawalAmountSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("all") }),
  z.strictObject({ kind: z.literal("shares"), value: positiveDecimal }),
  z.strictObject({ kind: z.literal("token"), mint: identifier, value: positiveDecimal }),
  z.strictObject({ kind: z.literal("intermediate"), mint: identifier, value: positiveDecimal }),
]);

const feePayerDescription =
  "Owner addresses only. This wallet must also sign and pays the network fee and account rent. It cannot be a program the transaction invokes.";
const sponsorFeesDescription =
  "For an eligible owner address, set true to request SDP sponsorship of network fees and eligible rent. Omit feePayer. Sign promptly and return the original message with the sponsor signature empty. If unavailable, preparation fails.";
const operationFeePayer = identifier.optional().describe(feePayerDescription);
const operationSponsorFees = z.boolean().optional().describe(sponsorFeesDescription);
const operationSlippage = z.number().int().min(0).max(EARN_SWAP_MAX_SLIPPAGE_BPS).optional();

const operationDepositSlippage = operationSlippage.describe(
  "Slippage tolerance in basis points (50 means 0.5%), for the deposit floor and any funding swap. When omitted, the deposit uses the strategy's `depositSlippage.defaultToleranceBps` and a funding swap uses 2 basis points. Check `terms.minimum` before signing. `null` means no floor."
);

const operationWithdrawSlippage = operationSlippage.describe(
  "Slippage tolerance in basis points (50 means 0.5%). It sets `terms.minimum`, the payout floor the program enforces on chain. When omitted, the strategy's `withdrawalSlippage.defaultToleranceBps` applies, and a `null` default sets no floor. Routes without an on-chain floor ignore it and return `terms.minimum: null`."
);

/** Immutable caller-authorized economic input; arbitrary JSON is never executable intent. */
export const operationIntentSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("earn.deposit"),
    strategyId: identifier.describe("Use a strategy ID from Earn discovery."),
    source: operationSourceSchema.describe("Choose an owner address or a custody wallet ID."),
    amount: z.strictObject({
      mint: identifier.describe(
        "Funding token mint. Use the strategy's deposit mint on devnet and for delayed settlement. A different supported mint adds a swap on mainnet."
      ),
      value: positiveDecimal.describe(
        "Positive decimal amount in whole tokens, using the funding token's precision. For example, 10.5 means ten and a half tokens."
      ),
    }),
    slippageBps: operationDepositSlippage,
    feePayer: operationFeePayer,
    sponsorFees: operationSponsorFees,
  }),
  z.strictObject({
    kind: z.literal("earn.withdraw"),
    positionId: z
      .string()
      .min(1)
      .max(1024)
      .describe("Identifies the position, its strategy and the wallet that receives the payout."),
    amount: operationWithdrawalAmountSchema.describe(
      "Withdraw all, a number of shares, a value in the deposit token or a held intermediate token."
    ),
    slippageBps: operationWithdrawSlippage,
    feePayer: operationFeePayer,
    sponsorFees: operationSponsorFees,
    // Any id parses here, so a row naming a route a later revision adds still reads; requests
    // take the exit ids.
    route: identifier
      .optional()
      .describe("The exit the withdrawal request named, when it named one."),
    payoutMint: identifier
      .optional()
      .describe(
        "Stablecoin to receive on a mainnet instant withdrawal. Omit it for the deposit token. Another supported stablecoin is swapped to in the same transaction."
      ),
    payoutSlippageBps: operationSlippage.describe(
      "Slippage tolerance for the payout swap, in basis points. Requires payoutMint. Defaults to 2 (0.02%)."
    ),
  }),
]);

/** A reference to the existing row that owns build, signing or settlement state. */
export const operationReferenceSchema = z.strictObject({ kind: identifier, id: identifier });

/** Private account binding retained for proposal recovery, never in the public DTO. */
export const operationProposalBindingSchema = z.strictObject({
  provider: z.literal("fireblocks"),
  externalId: identifier,
  connectionId: identifier,
  accountFingerprint: identifier,
  vaultAccountId: identifier,
  assetId: identifier,
  sourceAddress: identifier,
});
export type OperationProposalBinding = z.infer<typeof operationProposalBindingSchema>;

/** Reviewed amounts for the funding swap in an atomic Earn deposit. */
export const operationSwapTermsSchema = z.strictObject({
  quotedOutput: operationAmountSchema.describe(
    "Quoted swap output in the strategy's deposit token."
  ),
  depositAmount: operationAmountSchema.describe(
    "Amount encoded in the deposit instruction, backed by the swap's minimum output."
  ),
});

/** Reviewed amounts for the swap that pays an Earn withdrawal out in another stablecoin. */
export const operationPayoutTermsSchema = z.strictObject({
  swapInput: operationAmountSchema.describe(
    "Deposit-token amount the swap spends. Anything the withdrawal pays above it stays in the deposit token."
  ),
  quotedOutput: operationAmountSchema.describe("Quoted swap output in the payout token."),
  minimumOutput: operationAmountSchema.describe(
    "The least the swap can pay in the payout token. The transaction fails rather than pay less."
  ),
});

/** Network fee kinds identify the payer authorized in the prepared transaction. */
export const OPERATION_NETWORK_FEE_KIND = {
  wallet: "network_wallet",
  partner: "network_partner",
  sponsored: "network_sponsored",
} as const satisfies Record<string, `network_${string}`>;

/** Public metadata only. Never include instruction data, signatures or message bytes. */
export const operationTransactionSummarySchema = z.strictObject({
  walletId: identifier.describe("Custody wallet authorizing this action, by its SDP `id`."),
  network: z.enum(SOLANA_CLUSTERS),
  feePayer: identifier.describe(
    "Solana address that pays the network fee on the reviewed message."
  ),
  feeKind: z.enum(OPERATION_NETWORK_FEE_KIND).describe("Who pays, even when terms.fees is null."),
  providerChanges: z
    .enum(["none", "unknown"])
    .describe(
      "With none, the custody provider signs the reviewed message unchanged. With unknown, the provider controls broadcast and can add a nonce, change compute instructions and set fees. Those changes are unavailable at preparation."
    ),
  lastValidBlockHeight: z
    .string()
    .regex(/^\d+$/)
    .nullable()
    .describe(
      "Last valid Solana block height for the reviewed transaction. Null for provider broadcast. For pending approvals, check nextAction.expiresAt."
    ),
  instructions: z
    .array(
      z.strictObject({
        programAddress: identifier,
        name: identifier
          .nullable()
          .describe("Recognized instruction name, or null when SDP has no decoder for this call."),
        accounts: z
          .array(
            z.strictObject({
              address: identifier,
              signer: z.boolean(),
              writable: z.boolean(),
            })
          )
          .describe(
            "Accounts in instruction order, with transaction-wide permissions. Repeated accounts retain their positions."
          ),
        dataLength: z.number().int().nonnegative().describe("Instruction data length in bytes."),
        dataSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .describe(
            "Lowercase hex SHA-256 of the raw instruction data. Compare with the same instruction in the custody request."
          ),
      })
    )
    .describe(
      "Top-level instructions in execution order, before custody provider changes. Excludes inner calls."
    ),
});

/** Optional details from the quote for the reviewed action only. */
export const operationQuoteDetailsSchema = z.strictObject({
  providerFee: operationAmountSchema
    .optional()
    .describe(
      'Estimated provider fee for this action in deposit tokens. The deposit includes it or the withdrawal estimate already deducts it. A value of "0" means no provider fee for this action. An omitted field means the fee is unknown. Excludes swap costs, queue discounts, network fees, rent and fees built into the rate.'
    ),
  minimumRemainingShares: operationAmountSchema
    .optional()
    .describe(
      "Smallest share balance that clears the selected route's size check at the quoted rate. A smaller positive remainder may be too small to withdraw on this route. This does not guarantee future liquidity."
    ),
});

/** Keep optional quote details separate for older strict operation readers. */
export function splitOperationQuote<T extends z.infer<typeof operationQuoteDetailsSchema>>(
  input: T
) {
  const { providerFee, minimumRemainingShares, ...terms } = input;
  const details =
    providerFee === undefined && minimumRemainingShares === undefined
      ? undefined
      : { providerFee, minimumRemainingShares };
  return { terms, details };
}

/** Quote observations are distinct from enforceable minimums and nullable unknown fees. */
export const operationTermsSchema = z.strictObject({
  ...operationQuoteDetailsSchema.shape,
  transactionSummary: operationTransactionSummarySchema
    .optional()
    .describe(
      "Read-only custody review for this actionId and version. Review it with `inputAmount`, `estimate`, `minimum`, `swap`, `payout` and `fees`. Absent outside the API key’s wallet scope, for owner signing, for actions without a transaction and for older preparations."
    ),
  inputAmount: operationAmountSchema.nullable().optional(),
  description: z.string().min(1).max(512).optional(),
  expiresAt: z.string().datetime().nullable(),
  estimate: operationAmountSchema
    .nullable()
    .describe(
      "Estimated output of this action at quote time. For a payout, use result.settledAmount once the operation settles."
    ),
  minimum: operationAmountSchema.nullable(),
  swap: operationSwapTermsSchema.optional(),
  payout: operationPayoutTermsSchema
    .optional()
    .describe("For a withdrawal paid out in another stablecoin, the payout swap's amounts."),
  fees: z
    .array(operationAmountSchema.extend({ kind: z.enum(OPERATION_NETWORK_FEE_KIND).optional() }))
    .max(32)
    .nullable()
    .describe(
      "Quoted fees for the prepared action. Solana network fees use network_wallet, network_partner or network_sponsored to identify who pays. They exclude account rent. Null means no network fee quote is available."
    ),
  options: z
    .array(
      z.strictObject({
        id: identifier.describe(
          "The route's id. Pass it as `optionId` to `/refresh`. An exit's id also works as `route` on `POST /v1/earn/withdraw`."
        ),
        label: z.string().min(1).max(256),
        settlement: z
          .enum(EARN_WITHDRAWAL_SETTLEMENTS)
          .describe(
            "Instant exits pay in the withdrawal transaction. Delayed exits open a request for later payout. Cancelling a withdrawal is instant and pays nothing out."
          ),
        estimatedSeconds: z
          .number()
          .int()
          .nonnegative()
          .nullable()
          .describe(
            "The soonest a delayed route can start paying out, in seconds, when the provider states it. null when it doesn't."
          ),
        mechanism: identifier
          .optional()
          .describe(
            "The kind of route: direct, provider_order, operator_redemption or solver_queue. An operation that cancels a withdrawal takes recover_expired_escrow or release_current_redemption."
          ),
        amount: operationAmountSchema.optional(),
        minimum: operationAmountSchema.nullable().optional(),
        // Optional: only a queued withdrawal carries them.
        discountBps: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "For a queued withdrawal (solver_queue), the discount a solver takes to fill the request, in basis points: 25 is 0.25%. amount is already net of it. Absent for every other route."
          ),
        fillWindowSeconds: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "For a queued withdrawal, how long solvers have to fill the request once it matures (estimatedSeconds after it lands), in seconds. An unfilled request then expires, and you cancel the withdrawal to get its shares back. Absent for every other route."
          ),
      })
    )
    .max(32)
    .describe(
      "For a withdrawal, every route it can take right now. A prepared withdrawal lists its own route first, then the alternatives you can prepare instead."
    ),
  // Optional: operations prepared before it hold their prepared option alone.
  selectedOptionId: identifier
    .optional()
    .describe("For a prepared withdrawal, the id of the option its transaction takes."),
});

/**
 * The option a prepared withdrawal's transaction takes: the one `terms.selectedOptionId`
 * names, or for an operation prepared before that field, its only option.
 */
export function preparedWithdrawalOption({
  terms,
}: Pick<Operation, "terms">): OperationOption | null {
  if (terms.selectedOptionId !== undefined)
    return terms.options.find((option) => option.id === terms.selectedOptionId) ?? null;
  const [only, ...others] = terms.options;
  return only !== undefined && others.length === 0 ? only : null;
}

/** The next explicit action; preparing or reading it never initiates signing. */
export const operationNextActionSchema = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("sign_transaction"),
      transaction: z.string().min(1).max(1700),
      lastValidBlockHeight: z.string().regex(/^\d+$/),
      expiresAt: z.string().datetime().nullable(),
    })
    .describe(
      "Sign this exact transaction in the owner's wallet, then call /submit with signedTransaction and the current actionId and version."
    ),
  z
    .strictObject({ type: z.literal("submit") })
    .describe(
      "For a custody wallet, review terms.transactionSummary and the quoted amounts before calling /submit with actionId and version. Omit signedTransaction and follow any provider approval instructions."
    ),
  z
    .strictObject({ type: z.literal("refresh") })
    .describe(
      "SDP can safely replace the unsigned transaction. Call /refresh with the current actionId and version, then review the new transaction. Don't use refresh to get around an unresolved timeout."
    ),
  z
    .strictObject({
      type: z.literal("sign_in_provider"),
      provider: identifier,
      providerTransactionId: identifier,
      expiresAt: z
        .string()
        .datetime()
        .optional()
        .describe(
          "Custody approval deadline in UTC. After this time, keep polling the same operation while SDP requests cancellation where possible."
        ),
      instructions: z.string().min(1).max(2000),
      handoffUrl: z.url().nullable(),
    })
    .describe(
      "Custody wallets only. Follow the custody provider's signing instructions, then poll this operation. Don't call /submit again."
    ),
  z
    .strictObject({ type: z.literal("wait"), reason: z.string().min(1).max(512) })
    .describe(
      "Poll this operation. Keep the same attempt, and don't rebuild it or resubmit a different transaction."
    ),
]);

/** Validate retired route choices on reads without allowing new operations to emit them. */
export const readableOperationNextActionSchema = z
  .discriminatedUnion("type", [
    ...operationNextActionSchema.options,
    z.strictObject({ type: z.literal("select_option") }),
  ])
  .transform(
    (action): OperationNextAction =>
      action.type === "select_option" ? { type: "refresh" } : action
  );

/** Recorded progress for a queued withdrawal or an unresolved redemption. */
const operationWithdrawalRequestSchema = z.strictObject({
  status: z
    .enum(EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES)
    .describe(
      "The last recorded request state. pending is waiting, fulfillable is in the solver's payment window, and expired_cancelable went unpaid, so you can cancel it. closed_or_unknown means the outcome remains unresolved."
    ),
  paymentCanStartAt: z
    .string()
    .datetime()
    .nullable()
    .describe("The earliest time the solver can pay, in UTC. Null until SDP observes the request."),
  sharesRecoverableAfter: z
    .string()
    .datetime()
    .nullable()
    .describe(
      "The end of the solver's payment window, in UTC. After it, cancel an unpaid withdrawal to get its shares back. Null until SDP observes the request."
    ),
});

/** A solver's request state and dates, projected independently of operation progress. */
export type OperationWithdrawalRequest = z.infer<typeof operationWithdrawalRequestSchema>;

/** Public operation state; credentials, initiating principals and signed bytes stay internal. */
export const operationSchema = z.strictObject({
  id: identifier,
  kind: z.enum(OPERATION_KINDS),
  status: z.enum(OPERATION_STATUSES),
  environment: z.enum(SDP_ENVIRONMENTS),
  intent: operationIntentSchema,
  actionId: identifier,
  version: z.number().int().positive(),
  nextAction: operationNextActionSchema.nullable(),
  terms: operationTermsSchema,
  buildRef: operationReferenceSchema.nullable(),
  resourceRef: operationReferenceSchema.nullable(),
  canCancel: z
    .boolean()
    .describe(
      "Whether `/cancel` works now. True for a custody operation until you submit it or while its provider waits for approval, and for an unpaid withdrawal whose route allows it. Never for a transaction an owner still has to sign. Requires `earn.manage`, plus `earn.execute` once a provider holds it."
    ),
  cancelRequestedAt: z
    .string()
    .datetime()
    .nullable()
    .describe(
      "When cancellation was requested. Wait for status cancelled before treating it as final."
    ),
  error: z
    .strictObject({ code: identifier, message: z.string().min(1).max(2000) })
    .nullable()
    .describe(
      "The latest problem, as `code` and `message`. It's final once `status` is `failed` or `cancelled`. Until then, follow `nextAction`. For `PROVIDER_SETTLEMENT_MISMATCH` or `CUSTODY_EXECUTION_REFUSED`, contact support. See [failure codes](/docs/earn/integration-details#failure-codes)."
    ),
  result: z
    .strictObject({
      positionId: identifier,
      strategyId: identifier.optional(),
      signature: z.string().nullable(),
      source: operationSourceSchema,
      settledAmount: operationAmountSchema.nullable(),
      settledPayout: operationAmountSchema
        .nullable()
        .optional()
        .describe(
          "For a withdrawal paid out in another stablecoin, what the payout swap delivered. settledAmount stays in the deposit token. null until SDP observes it."
        ),
      requestAmount: operationAmountSchema
        .optional()
        .describe(
          "The amount on the solver request once observed. Use it instead of terms.estimate to value a pending request. Only settledAmount confirms a payout."
        ),
      withdrawalRequest: operationWithdrawalRequestSchema
        .optional()
        .describe(
          "Present for solver_queue requests and for operator_redemption while the outcome is unknown. Both dates are null for redemptions. resourceRef.id identifies the request."
        ),
      movementId: identifier
        .optional()
        .describe(
          "For a queued withdrawal, the `id` of the transaction in `GET /v1/transactions` that recorded its payout. Absent until SDP records the payout."
        ),
      settlementOutcome: z
        .enum(["delivered", "cancelled", "recovered"])
        .nullable()
        .describe(
          "`cancelled` means the provider's request was cancelled without paying. `recovered` is how a cancelling operation ends, with held assets back and no payout. `settledAmount` is `null` when SDP can't prove the returned amount."
        ),
    })
    .nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Submission authorizes only the displayed transaction and terms version. */
export const submitOperationSchema = z.strictObject({
  actionId: identifier.describe("The current action ID from the operation you reviewed."),
  version: z
    .number()
    .int()
    .positive()
    .describe("The version paired with that action ID. A refresh changes both."),
  signedTransaction: z
    .string()
    .min(1)
    .max(1700)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, "Use a base64-encoded signed transaction")
    .optional()
    .describe(
      "The prepared transaction, unchanged, signed by the owner and your `feePayer` if you set one, in base64. With `sponsorFees`, leave SDP's signature empty. Omit it for `walletId`. `AQ==` in the example is a placeholder."
    ),
});

/** Preparation stays bound to the current review; route selection never submits. */
export const refreshOperationSchema = submitOperationSchema
  .omit({ signedTransaction: true })
  .extend({
    optionId: identifier
      .optional()
      .describe(
        "The `id` from `terms.options` for the new route. Omit it to keep the current one."
      ),
  });

const heldWithdrawalOnly = "Ignored unless a provider already holds the withdrawal.";

/**
 * Who pays for the transaction that takes back a withdrawal the provider holds. Every other
 * cancellation sends none, so both fields are ignored there.
 */
export const cancelOperationSchema = z.strictObject({
  feePayer: operationFeePayer.describe(`${heldWithdrawalOnly} ${feePayerDescription}`),
  sponsorFees: operationSponsorFees.describe(`${heldWithdrawalOnly} ${sponsorFeesDescription}`),
});

/** Shared response for preparation, submission, refresh and cancellation. */
export const operationResponseSchema = z.strictObject({ operation: operationSchema });

/** Scoped history uses a stable cursor rather than returning an unbounded address book. */
export const operationsPageSchema = z.strictObject({
  operations: z.array(operationSchema),
  nextCursor: z.string().nullable(),
});

/** Read-only ledger records predating the shared operations lifecycle. */
export const legacyEarnMovementSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  positionId: z.string().nullable(),
  direction: z.enum(["deposit", "withdrawal"]),
  status: z.enum(EARN_MOVEMENT_STATUSES.vault_direct),
  mint: z.string().nullable(),
  settled: z.string().nullable(),
});
export type LegacyEarnMovement = z.infer<typeof legacyEarnMovementSchema>;

export const dashboardOperationsPageSchema = operationsPageSchema.extend({
  ownerWallets: z.record(z.string(), activityWalletSchema).optional(),
  legacyMovements: z.array(legacyEarnMovementSchema).optional(),
});

export function compareEarnHistory(
  a: { id: string; createdAt: string },
  b: { id: string; createdAt: string }
) {
  const difference = parseStoredTimestamp(b.createdAt) - parseStoredTimestamp(a.createdAt);
  if (difference) return difference;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

export type Operation = z.infer<typeof operationSchema>;
export type OperationKind = Operation["kind"];
export type OperationStatus = Operation["status"];
/** List filter groupings never become operation lifecycle states. */
export type OperationStatusFilter = z.infer<typeof operationStatusFilterSchema>;
export type OperationIntent = z.infer<typeof operationIntentSchema>;
export type OperationSource = z.infer<typeof operationSourceSchema>;
export type OperationTerms = z.infer<typeof operationTermsSchema>;
export type OperationOption = OperationTerms["options"][number];
export type OperationNextAction = z.infer<typeof operationNextActionSchema>;
export type OperationReference = z.infer<typeof operationReferenceSchema>;
export type SubmitOperation = z.infer<typeof submitOperationSchema>;
export type RefreshOperation = z.infer<typeof refreshOperationSchema>;
export type CancelOperation = z.infer<typeof cancelOperationSchema>;
export type OperationResponse = z.infer<typeof operationResponseSchema>;

/** Whether an operation names a payout swap: a withdrawal paid out in another stablecoin. */
export function operationPayoutMint(operation: Pick<Operation, "intent">): string | undefined {
  return operation.intent.kind === "earn.withdraw" ? operation.intent.payoutMint : undefined;
}

/**
 * Every field the payout swap adds to an operation, by where it sits. Whatever drops them for an
 * older reader (the response projection, a stored body's replay) drops these, so a new field
 * goes here once.
 */
export const OPERATION_PAYOUT_KEYS = {
  intent: ["payoutMint", "payoutSlippageBps"],
  terms: ["payout"],
  result: ["settledPayout"],
} as const;

/** The field a queued withdrawal's recorded payout adds to its operation (`payout-movement`). */
export const OPERATION_PAYOUT_MOVEMENT_KEYS = {
  intent: [],
  terms: [],
  result: ["movementId"],
} as const;

interface OperationKeySet {
  intent: readonly string[];
  terms: readonly string[];
  result: readonly string[];
}

type OperationFields = { intent: object; terms: object; result: object | null };

function withoutKeys<T extends OperationFields>(operation: T, keys: OperationKeySet): T {
  const omit = <V extends object>(value: V, omitted: readonly string[]): V =>
    // SAFETY: these fields are optional in the operation schema and absent
    // from the loose replay schema. Dropping them preserves V.
    Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.includes(key))) as V;
  return {
    ...operation,
    intent: omit(operation.intent, keys.intent),
    terms: omit(operation.terms, keys.terms),
    result: operation.result === null ? null : omit(operation.result, keys.result),
  };
}

/** An operation without {@link OPERATION_PAYOUT_KEYS}; other fields pass through. */
export function withoutPayoutKeys<T extends OperationFields>(operation: T): T {
  return withoutKeys(operation, OPERATION_PAYOUT_KEYS);
}

/**
 * An operation with only the optional fields its reader advertised: strict readers in older
 * tabs reject keys they don't know. Other fields pass through.
 */
export function withAdvertisedKeys<T extends OperationFields>(
  operation: T,
  features: readonly OperationFeature[]
): T {
  const payout = features.includes(OPERATION_FEATURES.payoutTerms)
    ? operation
    : withoutKeys(operation, OPERATION_PAYOUT_KEYS);
  const movement = features.includes(OPERATION_FEATURES.payoutMovement)
    ? payout
    : withoutKeys(payout, OPERATION_PAYOUT_MOVEMENT_KEYS);
  return features.includes(OPERATION_FEATURES.requestAmount)
    ? movement
    : withoutKeys(movement, { intent: [], terms: [], result: ["requestAmount"] });
}
