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
  /** Direct plans: set while an activation holds the right to ask custody to sign. */
  activation_claimed_at: string | null;
  activated_at: string | null;
  /** The custody wallet that collects, fixed when the plan is activated. */
  puller_custody_wallet_id: string | null;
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

export type PaymentSubscriptionPreparedOperation =
  PaymentSubscriptionPreparedTransactionRow["operation"];

/** A prepared transaction's row, by tenant and the subscription it belongs to. */
/** A subscription status move a prepared-transaction write makes with it. */
export interface SubscriptionStatusMove {
  from: PaymentSubscriptionStatus;
  to: PaymentSubscriptionStatus;
}

export interface PreparedTransactionKey {
  id: string;
  organizationId: string;
  projectId: string;
  subscriptionId: string;
}

export interface CreatePreparedTransactionInput extends PreparedTransactionKey {
  operation: PaymentSubscriptionPreparedOperation;
  subscriberAddress: string;
  feePayer: string;
  unsignedTransaction: string;
  lastValidBlockHeight: string;
  createdBy: string | null;
  initiatedByKeyId: string | null;
  createdAt: string;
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
  /** Direct subscriptions: the expiry of the blockhash `signature` was signed with. */
  last_valid_block_height: string | null;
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
  /** Direct plans only: the address-book entry `destinationAddress` came from. */
  destinationCounterpartyAccountId?: string | null;
  destinationWalletId?: string | null;
  /** A recurring payment creates it: the direct routes never show or change it. */
  recurringOwned: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A direct plan's row, by tenant. */
export interface DirectPlanKey {
  planId: string;
  organizationId: string;
  projectId: string;
}

/**
 * The fields a direct plan may change while it is a `draft`. Undefined leaves a field as it is.
 * The destination moves as one unit: its address and the address-book entry it came from.
 */
export interface UpdateDraftSubscriptionPlanInput extends DirectPlanKey {
  /** Null clears it. */
  destination?: {
    address: string;
    counterpartyAccountId: string | null;
    walletId: string | null;
  } | null;
  pullerWalletId?: string | null;
  pullerAddress?: string | null;
  metadataUri?: string | null;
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
  /** When SDP last read the delegation from chain (direct subscriptions). */
  lastReconciledAt?: string | null;
  /** Direct subscriptions: why SDP paused it, and the current period's failed collections. */
  pausedReason?: PaymentSubscriptionPauseReason | null;
  failedCollectionAttempts?: number;
  /**
   * The authorize build this write answers for. When set, the write matches nothing once a newer
   * authorize build for the subscription is submitting, submitted or confirmed: an older attempt
   * never undoes the one the subscription is waiting on.
   */
  forAuthorizeBuildId?: string;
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
  /**
   * A move the collection-attempt transition table lists; without `expectedStatus` the write
   * applies from any listed source of it, or over it.
   */
  status?: PaymentSubscriptionCollectionAttemptStatus;
  /**
   * The status the caller read: the write applies only while the attempt still has it, and a
   * `status` it names must be a listed move from it, or the write throws before any SQL runs.
   */
  expectedStatus?: PaymentSubscriptionCollectionAttemptStatus;
  signature?: string | null;
  /** Saved and cleared with a direct collection's `signature`. */
  lastValidBlockHeight?: string | null;
  error?: string | null;
  metadata?: PaymentSubscriptionCollectionAttemptMetadata;
  /**
   * Moves the attempt to another period: a direct pull the chain charged to the period after the
   * one it was built for. The write matches nothing while another pending, processing, sent or confirmed
   * attempt of the subscription holds that period, so it never takes another attempt's period.
   */
  dueAt?: string;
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
  /**
   * A `status` must be a move `PAYMENT_SUBSCRIPTION_PLAN_TRANSITIONS` lists, or the current
   * status: a plan in any other status is left as it is and answers null, as a missing one does.
   */
  updatePlan(input: UpdatePaymentSubscriptionPlanInput): Promise<PaymentSubscriptionPlanRow | null>;
  getPlanById(params: {
    planId: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentSubscriptionPlanRow | null>;
  listPlans(params: ListPaymentSubscriptionPlansInput): Promise<ListPaymentSubscriptionPlansResult>;
  createSubscription(input: CreatePaymentSubscriptionInput): Promise<PaymentSubscriptionRow | null>;
  /**
   * Compare-and-swap on `expectedStatus` and `expectedNextCollectionDueAt` when given. A `status`
   * must be a move `PAYMENT_SUBSCRIPTION_TRANSITIONS` lists (or the current status): it throws
   * before any SQL when `expectedStatus` names an unlisted source, and otherwise matches only a
   * row in a listed source.
   */
  updateSubscription(input: UpdatePaymentSubscriptionInput): Promise<PaymentSubscriptionRow | null>;
  getSubscriptionById(params: {
    subscriptionId: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentSubscriptionRow | null>;
  /**
   * Direct plans (PRO-2493). Every write below is a compare-and-swap on the plan's state and
   * refuses a plan a recurring payment uses, returning null when it matched nothing.
   */
  isRecurringPaymentPlan(params: DirectPlanKey): Promise<boolean>;
  updateDraftPlan(
    input: UpdateDraftSubscriptionPlanInput
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /**
   * Archives a plan from a status its table lets it leave for `archived`. An `activating` plan is
   * left as it is: its send may still land on chain.
   */
  archivePlan(
    params: DirectPlanKey & { updatedAt: string }
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /**
   * Whether a direct plan's destination is still live: an active counterparty and account, or an
   * active wallet still at the plan's address. Activation checks it before signing, and
   * collection pauses the subscription when it is not.
   */
  isDirectPlanDestinationLive(params: DirectPlanKey): Promise<boolean>;
  /**
   * `draft` to `activating` before its owner wallet signs, stamping `activation_claimed_at` and
   * the collector custody wallet the activation resolved, while the row is the version the
   * activation read. An `activating` plan (which has no saved send) whose claim is older than
   * `staleBefore` is claimed again; an `activation_sent` one never is.
   */
  claimPlanActivation(
    params: DirectPlanKey & {
      expectedUpdatedAt: string;
      claimedAt: string;
      staleBefore: string;
      pullerCustodyWalletId: string;
    }
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /** `activating` back to `draft` when this activation ends before saving a send. */
  releasePlanActivationClaim(
    params: DirectPlanKey & { claimedAt: string }
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /**
   * Saves `createPlan`'s signature and blockhash window before it is sent, while none is saved,
   * this activation still holds its claim, the row is still the version the send was built
   * from, and its destination is still live: `activating` to `activation_sent`. The claim's time
   * stays as evidence for the reconciler.
   */
  recordPlanActivationSend(
    params: DirectPlanKey & {
      signature: string;
      lastValidBlockHeight: string;
      claimedAt: string;
      expectedUpdatedAt: string;
      updatedAt: string;
    }
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /**
   * `activation_sent` back to `draft`, forgetting the saved `createPlan` send and its claim: one
   * that provably never landed, or one recovery could not settle within its timeout.
   */
  clearPlanActivationSend(
    params: DirectPlanKey & { signature: string; updatedAt: string }
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /**
   * `activating` or `activation_sent` (or a `draft` whose plan account is already on chain) to
   * `active`, once the plan account was read back from chain against the row version the
   * activation read.
   */
  markPlanActive(
    params: DirectPlanKey & {
      expectedUpdatedAt: string;
      planPda: string;
      programPlanCreatedAt: string;
      pullerCustodyWalletId: string;
      activatedAt: string;
    }
  ): Promise<PaymentSubscriptionPlanRow | null>;
  /**
   * Direct plans in an environment left `activating` or `activation_sent` by a claim older than
   * `claimedBefore`, for the reconciler: the plan it tried least recently first, so one the chain
   * cannot decide yet never holds the front of every run.
   */
  listStaleActivatingPlans(params: {
    environment: string;
    claimedBefore: string;
    limit: number;
  }): Promise<PaymentSubscriptionPlanRow[]>;
  /**
   * Stamps when the reconciler last tried to settle an in-flight activation, moving the plan to the
   * back of {@link listStaleActivatingPlans}. Leaves the claim, status and `updated_at` alone.
   */
  markPlanActivationRecoveryChecked(params: {
    planId: string;
    organizationId: string;
    projectId: string;
    checkedAt: string;
  }): Promise<void>;
  /**
   * Transactions SDP built for a direct subscription's subscriber to sign (migration 0328). Each
   * write is a compare-and-swap on the row's status and returns null when it matched nothing.
   */
  /**
   * Direct subscriptions in an environment due a collection: `active` or `canceling`, due by
   * `dueBefore`, with an active plan, no collection in flight for the due period, no failed one
   * since `retryBefore` and no deferral past `dueBefore`. None a recurring payment owns.
   */
  listDueDirectSubscriptions(params: {
    environment: string;
    dueBefore: string;
    retryBefore: string;
    limit: number;
  }): Promise<PaymentSubscriptionRow[]>;
  /**
   * Leaves a due subscription out of the due scan until `retryAt`, after a collection pass failed
   * before recording an attempt. A scheduling write: it leaves `updated_at` alone.
   */
  deferDirectCollection(params: {
    subscriptionId: string;
    organizationId: string;
    projectId: string;
    retryAt: string;
  }): Promise<void>;
  /**
   * Direct subscriptions in an environment whose due period an attempt still holds: one
   * in flight (`processing` or `sent`) since before `staleBefore` (its run may have died), or a `confirmed` one whose
   * due time never moved on. The due list leaves both out, so only recovery reaches them.
   */
  listRecoverableDirectCollections(params: {
    environment: string;
    staleBefore: string;
    limit: number;
  }): Promise<PaymentSubscriptionRow[]>;
  /**
   * Direct collection attempts in an environment left in flight (`processing`, or `sent` with a
   * saved send) since before `staleBefore`, but no longer hold their subscription's due period: the subscription
   * ended, its plan was archived, or its due time moved on. The held-period recovery never
   * reaches them, so these are settled from the chain on their own.
   */
  listOrphanedDirectCollectionSends(params: {
    environment: string;
    staleBefore: string;
    limit: number;
  }): Promise<PaymentSubscriptionCollectionAttemptRow[]>;
  /**
   * Builds in an environment left `submitting` by a claim older than `claimedBefore`, for the
   * reconciler to expire once their blockhash passed.
   */
  listStaleSubmittingPreparedTransactions(params: {
    environment: string;
    claimedBefore: string;
    limit: number;
  }): Promise<PaymentSubscriptionPreparedTransactionRow[]>;
  /** Submitted builds in an environment, oldest first, for the reconciler. */
  listSubmittedPreparedTransactions(params: {
    environment: string;
    limit: number;
  }): Promise<PaymentSubscriptionPreparedTransactionRow[]>;
  /**
   * Direct subscriptions in an environment whose delegation may change on chain, least recently
   * read first. None a recurring payment owns.
   */
  listReconcilableDirectSubscriptions(params: {
    environment: string;
    limit: number;
  }): Promise<PaymentSubscriptionRow[]>;
  getLivePreparedTransaction(params: {
    organizationId: string;
    projectId: string;
    subscriptionId: string;
    operation: PaymentSubscriptionPreparedOperation;
  }): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  getPreparedTransactionById(
    params: PreparedTransactionKey
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /** Null when the subscription already has a live build for the operation. */
  createPreparedTransaction(
    input: CreatePreparedTransactionInput
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * An authorization build's writes, in one database transaction: the subscription's derived
   * addresses (when they changed) and the build. Null, with nothing written, when the subscription
   * update matched nothing; `transaction` is null when another build holds the live slot.
   */
  saveAuthorizationBuild(input: {
    subscriptionUpdate: UpdatePaymentSubscriptionInput | null;
    preparedTransaction: CreatePreparedTransactionInput;
  }): Promise<{
    subscription: PaymentSubscriptionRow | null;
    transaction: PaymentSubscriptionPreparedTransactionRow | null;
  } | null>;
  /**
   * Stamps a `submitted` build the reconciler read without a verdict, so it takes its turn at the
   * back of the queue instead of holding its head.
   */
  touchSubmittedPreparedTransaction(
    params: PreparedTransactionKey & { touchedAt: string }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /** `built` or `submitting` to `expired`, once its blockhash can no longer land. */
  expirePreparedTransaction(
    params: PreparedTransactionKey & { updatedAt: string }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * `built` to `submitting` for one submit before its sponsor signs, stamping `submitted_at`. A
   * `submitting` claim older than `staleBefore` (its submit died) is taken over. Null when another
   * submit holds it or it is no longer live.
   */
  claimPreparedTransactionSubmission(
    params: PreparedTransactionKey & { claimedAt: string; staleBefore: string }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * `submitting` back to `built` when its submit saved nothing, so the subscriber can submit again
   * at once.
   */
  releasePreparedTransactionClaim(
    params: PreparedTransactionKey & { claimedAt: string }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * `submitting` to `submitted` under the submit's own claim, saving the fully signed bytes before
   * they are broadcast. `subscriptionMove` moves the subscription in the same database
   * transaction (an authorize's `pending_authorization` to `authorizing`); null, with nothing
   * written, when the subscription moved on.
   */
  recordPreparedTransactionSubmission(
    params: PreparedTransactionKey & {
      subscriptionMove: SubscriptionStatusMove | null;
      claimedAt: string;
      signedTransaction: string;
      signature: string;
      requestId: string | null;
      submittedAt: string;
    }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * `submitted` back to `built`, for a send that was provably refused. `subscriptionMove` (an
   * authorize sends its subscription back from `authorizing`) applies as in
   * {@link finishPreparedTransaction}.
   */
  clearPreparedTransactionSubmission(
    params: PreparedTransactionKey & {
      subscriptionMove: SubscriptionStatusMove | null;
      signature: string;
      updatedAt: string;
    }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * `submitted` to `confirmed` or `failed`. `subscriptionMove` (an authorize that failed sends its
   * subscription back from `authorizing`) applies in the same database transaction, only while
   * the subscription still stands at its `from`.
   */
  finishPreparedTransaction(
    params: PreparedTransactionKey & {
      subscriptionMove: SubscriptionStatusMove | null;
      status: "confirmed" | "failed";
      error: string | null;
      finishedAt: string;
    }
  ): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /**
   * The subscription's latest build for `operation` that recorded a send (its signature saved), in
   * whatever status it is now; null when none did.
   */
  getLatestSentPreparedTransaction(params: {
    organizationId: string;
    projectId: string;
    subscriptionId: string;
    operation: PaymentSubscriptionPreparedOperation;
  }): Promise<PaymentSubscriptionPreparedTransactionRow | null>;
  /** The signature of the subscription's latest confirmed build for `operation`, if any. */
  getConfirmedPreparedTransactionSignature(params: {
    organizationId: string;
    projectId: string;
    subscriptionId: string;
    operation: PaymentSubscriptionPreparedOperation;
  }): Promise<string | null>;
  /**
   * The merchant's stop, in one statement: the subscription turns `canceled` from
   * `expectedStatus` and every build nobody submitted expires with it. Null when the
   * subscription moved on.
   */
  cancelSubscriptionForMerchant(params: {
    subscriptionId: string;
    organizationId: string;
    projectId: string;
    expectedStatus: PaymentSubscriptionStatus;
    canceledAt: string;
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
  /** The live (pending, processing, sent or confirmed) attempt a collect request's key created. */
  findCollectionAttemptByIdempotencyKey(params: {
    organizationId: string;
    projectId: string;
    idempotencyKey: string;
  }): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
  /**
   * A direct subscription's attempt under a collect's Idempotency-Key, in any status: a failed or
   * skipped one answers the key too (migration 0281), so a retry never charges another period.
   */
  findDirectCollectionAttemptByIdempotencyKey(params: {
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
  /**
   * Saves a direct collection's signed send before it is broadcast and moves the attempt
   * `processing` to `sent`, only while it is `processing`, its subscription is still collectible, its plan still
   * `active` and its destination still live: a merchant cancel, a plan archive or a destination
   * archive that landed while it signed stops the broadcast.
   */
  recordDirectCollectionSend(params: {
    attemptId: string;
    organizationId: string;
    projectId: string;
    subscriptionId: string;
    signature: string;
    lastValidBlockHeight: string;
    updatedAt: string;
  }): Promise<PaymentSubscriptionCollectionAttemptRow | null>;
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
