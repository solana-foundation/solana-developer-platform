import type {
  PaymentSubscriptionCollectionAttemptMetadata,
  PaymentSubscriptionCollectionAttemptStatus,
  PaymentSubscriptionPauseReason,
  PaymentSubscriptionPlanStatus,
  PaymentSubscriptionPreparedTransactionOperation,
  PaymentSubscriptionPreparedTransactionStatus,
  PaymentSubscriptionStatus,
} from "@sdp/types/payments";

export interface PaymentSubscriptionPlanRow {
  id: string;
  organization_id: string;
  project_id: string;
  owner_wallet_id: string;
  owner_address: string;
  token: string;
  amount: string;
  period_hours: number;
  program_plan_id: string;
  plan_pda: string | null;
  destination_address: string | null;
  puller_wallet_id: string | null;
  puller_address: string | null;
  metadata_uri: string | null;
  status: PaymentSubscriptionPlanStatus;
  /** Direct plans: the address-book entry the plan pays into (at most one of the two). */
  destination_counterparty_account_id: string | null;
  destination_wallet_id: string | null;
  /** Direct plans: the chain's `terms.createdAt`, read back after `createPlan` lands. */
  program_plan_created_at: string | null;
  activation_signature: string | null;
  activation_last_valid_block_height: string | null;
  activated_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentSubscriptionRow {
  id: string;
  organization_id: string;
  project_id: string;
  plan_id: string;
  counterparty_id: string;
  subscriber_address: string;
  subscriber_token_account: string | null;
  subscription_pda: string | null;
  subscription_authority_address: string | null;
  authorization_signature: string | null;
  status: PaymentSubscriptionStatus;
  current_period_start_at: string | null;
  next_collection_due_at: string | null;
  cancel_at: string | null;
  canceled_at: string | null;
  /** Why SDP paused a direct subscription; null for one a recurring payment owns. */
  paused_reason: PaymentSubscriptionPauseReason | null;
  failed_collection_attempts: number;
  last_reconciled_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** One row of `payment_subscription_prepared_transactions` (migration 0328). */
export interface PaymentSubscriptionPreparedTransactionRow {
  id: string;
  organization_id: string;
  project_id: string;
  subscription_id: string;
  operation: PaymentSubscriptionPreparedTransactionOperation;
  subscriber_address: string;
  fee_payer: string;
  unsigned_transaction: string;
  last_valid_block_height: string;
  status: PaymentSubscriptionPreparedTransactionStatus;
  signed_transaction: string | null;
  signature: string | null;
  request_id: string | null;
  error: string | null;
  created_by: string | null;
  initiated_by_key_id: string | null;
  submitted_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentSubscriptionCollectionAttemptRow {
  id: string;
  organization_id: string;
  project_id: string;
  subscription_id: string;
  transfer_id: string | null;
  token: string;
  amount: string;
  due_at: string;
  attempted_at: string | null;
  status: PaymentSubscriptionCollectionAttemptStatus;
  signature: string | null;
  error: string | null;
  metadata: PaymentSubscriptionCollectionAttemptMetadata;
  created_at: string;
  updated_at: string;
}

export interface CreatePaymentSubscriptionPlanInput {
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
  /** A recurring payment creates it: the direct routes never show or change it. */
  recurringOwned: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpdatePaymentSubscriptionPlanInput {
  planId: string;
  organizationId: string;
  projectId: string;
  planPda?: string | null;
  destinationAddress?: string | null;
  pullerWalletId?: string | null;
  pullerAddress?: string | null;
  metadataUri?: string | null;
  status?: PaymentSubscriptionPlanStatus;
  updatedAt: string;
}

export interface ListPaymentSubscriptionPlansInput {
  organizationId: string;
  projectId: string;
  status?: PaymentSubscriptionPlanStatus;
  /** Leave out plans a recurring payment uses (the direct-subscription routes). */
  directOnly?: boolean;
  limit: number;
  offset: number;
}

export interface CreatePaymentSubscriptionInput {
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
  /** A recurring payment creates it: the direct routes never show or change it. */
  recurringOwned: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpdatePaymentSubscriptionInput {
  subscriptionId: string;
  organizationId: string;
  projectId: string;
  subscriberTokenAccount?: string | null;
  subscriptionPda?: string | null;
  subscriptionAuthorityAddress?: string | null;
  authorizationSignature?: string | null;
  status?: PaymentSubscriptionStatus;
  currentPeriodStartAt?: string | null;
  nextCollectionDueAt?: string | null;
  expectedNextCollectionDueAt?: string | null;
  expectedStatus?: PaymentSubscriptionStatus;
  cancelAt?: string | null;
  canceledAt?: string | null;
  updatedAt: string;
}

export interface ListPaymentSubscriptionsInput {
  organizationId: string;
  projectId: string;
  planId?: string;
  counterpartyId?: string;
  subscriberAddress?: string;
  status?: PaymentSubscriptionStatus;
  dueBefore?: string;
  /** Leave out subscriptions a recurring payment owns (the direct-subscription routes). */
  directOnly?: boolean;
  limit: number;
  offset: number;
}

export interface CreatePaymentSubscriptionCollectionAttemptInput {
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
  /** The Idempotency-Key of the manual collect that created this attempt (HOO-1918), or null. */
  idempotencyKey?: string | null;
}

export interface UpdatePaymentSubscriptionCollectionAttemptInput {
  attemptId: string;
  organizationId: string;
  projectId: string;
  transferId?: string | null;
  attemptedAt?: string | null;
  status?: PaymentSubscriptionCollectionAttemptStatus;
  signature?: string | null;
  error?: string | null;
  metadata?: PaymentSubscriptionCollectionAttemptMetadata;
  updatedAt: string;
}

export interface ListPaymentSubscriptionCollectionAttemptsInput {
  organizationId: string;
  projectId: string;
  subscriptionId: string;
  status?: PaymentSubscriptionCollectionAttemptStatus;
  limit: number;
  offset: number;
}

export interface ListRecurringPaymentCollectionAttemptsInput {
  organizationId: string;
  projectId: string;
  recurringPaymentId: string;
  status?: PaymentSubscriptionCollectionAttemptStatus;
  limit: number;
  offset: number;
}

export interface GetPaymentSubscriptionCollectionAttemptByDueInput {
  organizationId: string;
  projectId: string;
  subscriptionId: string;
  dueAt: string;
  statuses?: readonly PaymentSubscriptionCollectionAttemptStatus[];
  /** Exclude attempts with a readable update time at or before this cutoff. */
  updatedAfterOrUnreadable?: string;
}

export interface ListPaymentSubscriptionPlansResult {
  rows: PaymentSubscriptionPlanRow[];
  total: number;
}

export interface ListPaymentSubscriptionsResult {
  rows: PaymentSubscriptionRow[];
  total: number;
}

export interface ListPaymentSubscriptionCollectionAttemptsResult {
  rows: PaymentSubscriptionCollectionAttemptRow[];
  total: number;
}

export interface PaymentSubscriptionsRepository {
  createPlan(input: CreatePaymentSubscriptionPlanInput): Promise<PaymentSubscriptionPlanRow | null>;
  updatePlan(input: UpdatePaymentSubscriptionPlanInput): Promise<PaymentSubscriptionPlanRow | null>;
  getPlanById(params: {
    planId: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentSubscriptionPlanRow | null>;
  listPlans(params: ListPaymentSubscriptionPlansInput): Promise<ListPaymentSubscriptionPlansResult>;
  createSubscription(input: CreatePaymentSubscriptionInput): Promise<PaymentSubscriptionRow | null>;
  updateSubscription(input: UpdatePaymentSubscriptionInput): Promise<PaymentSubscriptionRow | null>;
  getSubscriptionById(params: {
    subscriptionId: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentSubscriptionRow | null>;
  /**
   * Whether a recurring payment owns the subscription: it names it, or an update attempt created
   * or replaced it. SDP signs for those; the standalone routes do not.
   */
  isRecurringPaymentSubscription(params: {
    subscriptionId: string;
    organizationId: string;
    projectId: string;
  }): Promise<boolean>;
  /** Whether a recurring payment uses the plan; the direct-subscription routes leave it alone. */
  isRecurringPaymentPlan(params: {
    planId: string;
    organizationId: string;
    projectId: string;
  }): Promise<boolean>;
  listSubscriptions(params: ListPaymentSubscriptionsInput): Promise<ListPaymentSubscriptionsResult>;
  getCollectionAttemptByDue(
    params: GetPaymentSubscriptionCollectionAttemptByDueInput
  ): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
  getCollectionAttemptById(params: {
    attemptId: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
  createCollectionAttempt(
    input: CreatePaymentSubscriptionCollectionAttemptInput
  ): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
  /** The live (pending, processing or confirmed) attempt a collect request's key created. */
  findCollectionAttemptByIdempotencyKey(params: {
    organizationId: string;
    projectId: string;
    idempotencyKey: string;
  }): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
  /**
   * Records a keyed collect request's Idempotency-Key on the attempt it adopts
   * (a recovered collection), when the attempt has none (HOO-1918), so its
   * retry is answered from the attempt instead of pulling another period.
   * False when the attempt already carries a different key: another request
   * answers for it, and adopting it would leave this key free to pull the next
   * period.
   */
  adoptCollectionAttemptIdempotencyKey(params: {
    attemptId: string;
    organizationId: string;
    projectId: string;
    idempotencyKey: string;
  }): Promise<boolean>;
  updateCollectionAttempt(
    input: UpdatePaymentSubscriptionCollectionAttemptInput
  ): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
  listCollectionAttempts(
    params: ListPaymentSubscriptionCollectionAttemptsInput
  ): Promise<ListPaymentSubscriptionCollectionAttemptsResult>;
  /**
   * Lists a recurring payment's collection attempts across its whole history: its current
   * subscription and every subscription an edit replaced or created for it, newest first.
   */
  listRecurringPaymentCollectionAttempts(
    params: ListRecurringPaymentCollectionAttemptsInput
  ): Promise<ListPaymentSubscriptionCollectionAttemptsResult>;
}
