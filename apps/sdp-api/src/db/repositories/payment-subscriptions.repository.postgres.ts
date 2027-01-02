import {
  COLLECTION_ATTEMPT_STATUSES_ANSWERING_IDEMPOTENCY_KEY,
  COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE,
  DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES,
  IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES,
  isPaymentSubscriptionCollectionAttemptTransition,
  isPaymentSubscriptionPlanTransition,
  isPaymentSubscriptionPreparedTransactionTransition,
  isPaymentSubscriptionTransition,
  PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
  PAYMENT_SUBSCRIPTION_PAUSE_REASONS,
  PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_OPERATIONS,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES,
  PAYMENT_SUBSCRIPTION_RUNNING_STATUSES,
  PAYMENT_SUBSCRIPTION_STATUSES,
  type PaymentSubscriptionCollectionAttemptStatus,
  type PaymentSubscriptionPlanStatus,
  type PaymentSubscriptionPreparedTransactionStatus,
  type PaymentSubscriptionStatus,
  paymentSubscriptionCollectionAttemptMetadataSchema,
  paymentSubscriptionCollectionAttemptSourcesOf,
  paymentSubscriptionPlanSourcesOf,
  paymentSubscriptionPreparedTransactionSourcesOf,
  paymentSubscriptionSourcesOf,
} from "@sdp/types/payments";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { appendStoredTimestampRange, storedTimestampCursorUpperDay } from "@/db/postgres-utils";
import { conflict, internalError } from "@/lib/errors";
import type {
  CreatePaymentSubscriptionCollectionAttemptInput,
  CreatePaymentSubscriptionInput,
  CreatePaymentSubscriptionPlanInput,
  GetPaymentSubscriptionCollectionAttemptByDueInput,
  ListPaymentSubscriptionCollectionAttemptsInput,
  ListPaymentSubscriptionCollectionAttemptsResult,
  ListPaymentSubscriptionPlansInput,
  ListPaymentSubscriptionPlansResult,
  ListPaymentSubscriptionsInput,
  ListPaymentSubscriptionsResult,
  ListRecurringPaymentCollectionAttemptsInput,
  PaymentSubscriptionCollectionAttemptRow,
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
  PreparedTransactionKey,
  SubscriptionStatusMove,
  UpdatePaymentSubscriptionCollectionAttemptInput,
  UpdatePaymentSubscriptionInput,
  UpdatePaymentSubscriptionPlanInput,
} from "./payment-subscriptions.repository";

const planRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  owner_wallet_id: z.string(),
  owner_address: z.string(),
  token: z.string(),
  amount: z.string(),
  period_hours: z.number(),
  program_plan_id: z.string(),
  plan_pda: z.string().nullable(),
  destination_address: z.string().nullable(),
  puller_wallet_id: z.string().nullable(),
  puller_address: z.string().nullable(),
  metadata_uri: z.string().nullable(),
  status: z.enum(PAYMENT_SUBSCRIPTION_PLAN_STATUSES),
  destination_counterparty_account_id: z.string().nullable(),
  destination_wallet_id: z.string().nullable(),
  program_plan_created_at: z.string().nullable(),
  activation_signature: z.string().nullable(),
  // NUMERIC comes back from pg as a string.
  activation_last_valid_block_height: z.string().nullable(),
  activation_claimed_at: z.string().nullable(),
  activated_at: z.string().nullable(),
  puller_custody_wallet_id: z.string().nullable(),
  created_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
const subscriptionRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  plan_id: z.string(),
  counterparty_id: z.string(),
  subscriber_address: z.string(),
  subscriber_token_account: z.string().nullable(),
  subscription_pda: z.string().nullable(),
  subscription_authority_address: z.string().nullable(),
  authorization_signature: z.string().nullable(),
  status: z.enum(PAYMENT_SUBSCRIPTION_STATUSES),
  current_period_start_at: z.string().nullable(),
  next_collection_due_at: z.string().nullable(),
  cancel_at: z.string().nullable(),
  canceled_at: z.string().nullable(),
  paused_reason: z.enum(PAYMENT_SUBSCRIPTION_PAUSE_REASONS).nullable(),
  failed_collection_attempts: z.number().int(),
  last_reconciled_at: z.string().nullable(),
  created_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
const attemptRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  subscription_id: z.string(),
  transfer_id: z.string().nullable(),
  token: z.string(),
  amount: z.string(),
  due_at: z.string(),
  attempted_at: z.string().nullable(),
  status: z.enum(PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES),
  signature: z.string().nullable(),
  // NUMERIC comes back from pg as a string.
  last_valid_block_height: z.string().nullable(),
  error: z.string().nullable(),
  metadata: paymentSubscriptionCollectionAttemptMetadataSchema,
  created_at: z.string(),
  updated_at: z.string(),
});

// Explicit projections: a `*` statement cached on a connection fails with
// "cached plan must not change result type" once a migration adds a column. A timestamptz column
// is read back as UTC text with milliseconds (`sdp_format_timestamp`), as the API emits it.
const PLAN_COLUMNS = `id, organization_id, project_id, owner_wallet_id, owner_address, token,
       amount, period_hours, program_plan_id, plan_pda, destination_address, puller_wallet_id,
       puller_address, metadata_uri, status, destination_counterparty_account_id,
       destination_wallet_id, program_plan_created_at, activation_signature,
       activation_last_valid_block_height, sdp_format_timestamp(activation_claimed_at) AS activation_claimed_at,
       sdp_format_timestamp(activated_at) AS activated_at, puller_custody_wallet_id, created_by,
       created_at, updated_at`;
const SUBSCRIPTION_COLUMNS = `id, organization_id, project_id, plan_id, counterparty_id,
       subscriber_address, subscriber_token_account, subscription_pda,
       subscription_authority_address, authorization_signature, status, current_period_start_at,
       next_collection_due_at, cancel_at, canceled_at, paused_reason, failed_collection_attempts,
       sdp_format_timestamp(last_reconciled_at) AS last_reconciled_at, created_by, created_at,
       updated_at`;
/**
 * A column list qualified by a table alias, for a query that joins. A projected timestamptz
 * (`sdp_format_timestamp(column) AS column`) qualifies the column inside the call.
 */
function qualified(columns: string, alias: string): string {
  return columns
    .split(",")
    .map((column) => {
      const entry = column.trim();
      const projected = /^sdp_format_timestamp\((\w+)\) AS (\w+)$/.exec(entry);
      return projected
        ? `sdp_format_timestamp(${alias}.${projected[1]}) AS ${projected[2]}`
        : `${alias}.${entry}`;
    })
    .join(", ");
}
const ATTEMPT_COLUMN_NAMES = [
  "id",
  "organization_id",
  "project_id",
  "subscription_id",
  "transfer_id",
  "token",
  "amount",
  "due_at",
  "attempted_at",
  "status",
  "signature",
  "error",
  "metadata",
  "created_at",
  "updated_at",
  "idempotency_key",
  "last_valid_block_height",
] as const;
const ATTEMPT_COLUMNS = ATTEMPT_COLUMN_NAMES.join(", ");
const ATTEMPT_ALIAS_COLUMNS = ATTEMPT_COLUMN_NAMES.map((column) => `attempt.${column}`).join(", ");

type AttemptQueryRow = z.input<typeof attemptRowSchema>;

function mapPlanRow(row: Record<string, unknown>): PaymentSubscriptionPlanRow {
  return planRowSchema.parse(row);
}

function mapSubscriptionRow(row: Record<string, unknown>): PaymentSubscriptionRow {
  return subscriptionRowSchema.parse(row);
}

function mapAttemptRow(row: AttemptQueryRow): PaymentSubscriptionCollectionAttemptRow {
  return attemptRowSchema.parse(row);
}

/**
 * The awaiting subscriptions the reconciler reads (alias `s`, bound to
 * `PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES`): a pending or authorizing one whose
 * authorize build saved its delegation's address. It filters on evidence that an authorization
 * may exist on chain, which a subscriber can broadcast from their own wallet outside SDP, not on
 * a state: the row stays in its status until the delegation read settles it.
 */
const EXTERNAL_AUTHORIZATION_EVIDENCE =
  "(s.status = ANY(?::text[]) AND s.subscription_pda IS NOT NULL)";

/**
 * Whether a direct plan's destination is still live in its project (alias `plan`): an active
 * counterparty and account still at the plan's address, or an active wallet still at the plan's
 * address. Collection checks it before signing and again as the saved send's guard, so an
 * archive that commits while custody signs stops the pull.
 */
const DIRECT_PLAN_DESTINATION_LIVE = `(
  (plan.destination_counterparty_account_id IS NOT NULL AND EXISTS (
     SELECT 1 FROM counterparty_accounts account
       JOIN counterparties counterparty
         ON counterparty.id = account.counterparty_id
        AND counterparty.organization_id = account.organization_id
        AND counterparty.project_id = account.project_id
      WHERE account.id = plan.destination_counterparty_account_id
        AND account.organization_id = plan.organization_id
        AND account.project_id = plan.project_id
        AND account.status = 'active'
        AND counterparty.status = 'active'
        AND COALESCE(account.address, account.details ->> 'address') = plan.destination_address))
  OR (plan.destination_wallet_id IS NOT NULL AND EXISTS (
     SELECT 1 FROM custody_wallets destination_wallet
      WHERE destination_wallet.wallet_id = plan.destination_wallet_id
        AND destination_wallet.organization_id = plan.organization_id
        AND destination_wallet.project_id = plan.project_id
        AND destination_wallet.status = 'active'
        AND destination_wallet.public_key = plan.destination_address)))`;

/**
 * The compare-and-swap guard for a move to `to` from each of `from`, as `status = ANY(?)`. Every
 * source must be a move its lifecycle's transition table lists; an unlisted one is a programming
 * error, thrown before any SQL runs.
 */
function statusMoveGuard<Status extends string>(
  lifecycle: string,
  isMove: (from: Status, to: Status) => boolean,
  from: readonly Status[],
  to: Status,
  column = "status"
): { sql: string; values: unknown[] } {
  for (const source of from) {
    if (!isMove(source, to)) {
      throw internalError(`A ${lifecycle} cannot move from ${source} to ${to}`);
    }
  }
  return { sql: `${column} = ANY(?::text[])`, values: [[...from]] };
}

/** The guard for a plan move to `to` from `from`, or from every status its table lists. */
function planMoveTo(
  to: PaymentSubscriptionPlanStatus,
  from: readonly PaymentSubscriptionPlanStatus[] = paymentSubscriptionPlanSourcesOf(to)
) {
  return statusMoveGuard(
    "subscription plan",
    isPaymentSubscriptionPlanTransition,
    from,
    to,
    "plan.status"
  );
}

/** The plan statuses an activation holds in flight, which the reconciler recovers. */
const IN_FLIGHT_PLAN_STATUSES = Object.keys(
  PAYMENT_SUBSCRIPTION_PLAN_IN_FLIGHT_STATUSES
) as PaymentSubscriptionPlanStatus[];

/** The guard for a prepared-transaction move to `to` from `from`, or from every listed source. */
function preparedMoveTo(
  to: PaymentSubscriptionPreparedTransactionStatus,
  from: readonly PaymentSubscriptionPreparedTransactionStatus[] = paymentSubscriptionPreparedTransactionSourcesOf(
    to
  )
) {
  return statusMoveGuard(
    "prepared transaction",
    isPaymentSubscriptionPreparedTransactionTransition,
    from,
    to
  );
}

/** The live-build statuses as SQL literals, for the live index's `ON CONFLICT` inference. */
const LIVE_PREPARED_TRANSACTION_STATUS_LIST =
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES.map((status) => `'${status}'`).join(", ");

/**
 * The statuses an update may write `to` over: every listed source, plus `to` itself, since
 * rewriting a row's current status is not a move.
 */
function subscriptionWritableFrom(to: PaymentSubscriptionStatus): PaymentSubscriptionStatus[] {
  return [...paymentSubscriptionSourcesOf(to), to];
}

/** Throws before any SQL when the subscription table does not list the move. */
function assertSubscriptionMove(from: PaymentSubscriptionStatus, to: PaymentSubscriptionStatus) {
  if (from !== to && !isPaymentSubscriptionTransition(from, to)) {
    throw internalError(`A subscription cannot move from ${from} to ${to}`);
  }
}

/**
 * The statuses an attempt update may write `to` over: `expected` when the caller names the status
 * it read, which must be a listed move, else every listed source plus `to` itself.
 */
function collectionAttemptWritableFrom(
  to: PaymentSubscriptionCollectionAttemptStatus,
  expected: PaymentSubscriptionCollectionAttemptStatus | undefined
): PaymentSubscriptionCollectionAttemptStatus[] {
  if (expected === undefined) return [...paymentSubscriptionCollectionAttemptSourcesOf(to), to];
  if (expected !== to && !isPaymentSubscriptionCollectionAttemptTransition(expected, to)) {
    throw internalError(`A collection attempt cannot move from ${expected} to ${to}`);
  }
  return [expected];
}

/** Runs `run` in one database transaction; already in one when built over a transaction. */
function inTransaction<T>(
  db: DatabaseExecutor,
  run: (executor: DatabaseExecutor) => Promise<T>
): Promise<T> {
  // SAFETY: only a DatabaseClient carries `transaction`; a transaction executor has no nested BEGIN.
  return "transaction" in db ? (db as DatabaseClient).transaction(run) : run(db);
}

/**
 * Build statuses past `built` that still answer for an authorize: one in flight holds the
 * subscription `authorizing`, and a confirmed one settled it.
 */
const AUTHORIZE_HOLDING_STATUSES = [
  "submitting",
  "submitted",
  "confirmed",
] as const satisfies readonly PaymentSubscriptionPreparedTransactionStatus[];

/**
 * A subscription's status move from `from` to `to`, compare-and-swap on `from`. A move out of
 * `authorizing` answers for this build only, so it matches nothing once a newer authorize took over.
 */
function moveSubscriptionStatus(
  executor: DatabaseExecutor,
  key: PreparedTransactionKey,
  move: SubscriptionStatusMove
): Promise<PaymentSubscriptionRow | null> {
  return createPostgresPaymentSubscriptionsRepository(executor).updateSubscription({
    subscriptionId: key.subscriptionId,
    organizationId: key.organizationId,
    projectId: key.projectId,
    status: move.to,
    expectedStatus: move.from,
    forAuthorizeBuildId: move.from === "authorizing" ? key.id : undefined,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * A build write, then its subscription move in the same database transaction. The build is
 * written whatever the subscription did meanwhile; the subscription moves only while it still
 * stands at the move's `from`.
 */
function withTrailingSubscriptionMove(
  db: DatabaseExecutor,
  key: PreparedTransactionKey,
  move: SubscriptionStatusMove | null,
  write: (executor: DatabaseExecutor) => Promise<PaymentSubscriptionPreparedTransactionRow | null>
): Promise<PaymentSubscriptionPreparedTransactionRow | null> {
  if (move === null) return write(db);
  return inTransaction(db, async (executor) => {
    const row = await write(executor);
    if (row !== null) await moveSubscriptionStatus(executor, key, move);
    return row;
  });
}

/**
 * One compare-and-swap on a direct plan: `set` applies only while `guard` holds and no recurring
 * payment uses the plan.
 *
 * @returns The plan as written, or null when the guard or the tenant matched nothing.
 */
async function updateDirectPlan(
  db: DatabaseExecutor,
  key: { planId: string; organizationId: string; projectId: string },
  set: string,
  setValues: readonly unknown[],
  guard: string,
  guardValues: readonly unknown[] = []
): Promise<PaymentSubscriptionPlanRow | null> {
  const row = await db.queryOne<Record<string, unknown>>(
    `UPDATE payment_subscription_plans plan
        SET ${set}
      WHERE plan.id = ?
        AND plan.organization_id = ?
        AND plan.project_id = ?
        AND ${guard}
        AND NOT EXISTS (
              SELECT 1 FROM payment_recurring_payments owner
               WHERE owner.plan_id = plan.id
                 AND owner.organization_id = plan.organization_id
                 AND owner.project_id = plan.project_id)
      RETURNING ${qualified(PLAN_COLUMNS, "plan")}`,
    [...setValues, key.planId, key.organizationId, key.projectId, ...guardValues]
  );
  return row === null ? null : mapPlanRow(row);
}

const preparedTransactionRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  subscription_id: z.string(),
  operation: z.enum(PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_OPERATIONS),
  subscriber_address: z.string(),
  fee_payer: z.string(),
  unsigned_transaction: z.string(),
  // NUMERIC comes back from pg as a string.
  last_valid_block_height: z.string(),
  status: z.enum(PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_STATUSES),
  signed_transaction: z.string().nullable(),
  signature: z.string().nullable(),
  request_id: z.string().nullable(),
  error: z.string().nullable(),
  created_by: z.string().nullable(),
  initiated_by_key_id: z.string().nullable(),
  submitted_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const PREPARED_TRANSACTION_COLUMNS = `id, organization_id, project_id, subscription_id, operation,
       subscriber_address, fee_payer, unsigned_transaction, last_valid_block_height, status,
       signed_transaction, signature, request_id, error, created_by, initiated_by_key_id,
       sdp_format_timestamp(submitted_at) AS submitted_at,
       sdp_format_timestamp(finished_at) AS finished_at,
       sdp_format_timestamp(created_at) AS created_at,
       sdp_format_timestamp(updated_at) AS updated_at`;

function mapPreparedTransactionRow(
  row: Record<string, unknown>
): PaymentSubscriptionPreparedTransactionRow {
  return preparedTransactionRowSchema.parse(row);
}

async function updatePreparedTransaction(
  db: DatabaseExecutor,
  key: PreparedTransactionKey,
  set: string,
  setValues: readonly unknown[],
  guard: string,
  guardValues: readonly unknown[] = []
): Promise<PaymentSubscriptionPreparedTransactionRow | null> {
  const row = await db.queryOne<Record<string, unknown>>(
    `UPDATE payment_subscription_prepared_transactions
        SET ${set}
      WHERE id = ? AND organization_id = ? AND project_id = ? AND subscription_id = ?
        AND ${guard}
      RETURNING ${PREPARED_TRANSACTION_COLUMNS}`,
    [...setValues, key.id, key.organizationId, key.projectId, key.subscriptionId, ...guardValues]
  );
  return row === null ? null : mapPreparedTransactionRow(row);
}

async function getPlanByIdInternal(
  db: DatabaseExecutor,
  params: { planId: string; organizationId: string; projectId: string }
): Promise<PaymentSubscriptionPlanRow | null> {
  const row = await db
    .prepare(
      `SELECT ${PLAN_COLUMNS}
         FROM payment_subscription_plans
        WHERE id = ?
          AND organization_id = ?
          AND project_id = ?`
    )
    .bind(params.planId, params.organizationId, params.projectId)
    .first<Record<string, unknown>>();

  return row ? mapPlanRow(row) : null;
}

async function getSubscriptionByIdInternal(
  db: DatabaseExecutor,
  params: { subscriptionId: string; organizationId: string; projectId: string }
): Promise<PaymentSubscriptionRow | null> {
  const row = await db
    .prepare(
      `SELECT ${SUBSCRIPTION_COLUMNS}
         FROM payment_subscriptions
        WHERE id = ?
          AND organization_id = ?
          AND project_id = ?`
    )
    .bind(params.subscriptionId, params.organizationId, params.projectId)
    .first<Record<string, unknown>>();

  return row ? mapSubscriptionRow(row) : null;
}

async function getAttemptByIdInternal(
  db: DatabaseExecutor,
  params: { attemptId: string; organizationId?: string; projectId?: string }
): Promise<PaymentSubscriptionCollectionAttemptRow | null> {
  const clauses = ["id = ?"];
  const values: unknown[] = [params.attemptId];

  if (params.organizationId) {
    clauses.push("organization_id = ?");
    values.push(params.organizationId);
  }
  if (params.projectId) {
    clauses.push("project_id = ?");
    values.push(params.projectId);
  }

  const row = await db
    .prepare(
      `SELECT ${ATTEMPT_COLUMNS} FROM payment_subscription_collection_attempts WHERE ${clauses.join(" AND ")}`
    )
    .bind(...values)
    .first<AttemptQueryRow>();

  return row ? mapAttemptRow(row) : null;
}

/**
 * Whether a recurring payment owns the subscription `ref` names: it was created as one (marked in
 * its insert, before any link exists), it points at it, or an update attempt created or replaced
 * it. The one predicate the direct routes use to leave those rows out of every read, so a
 * recurring record needs `recurring.read`.
 */
function recurringOwnsSubscription(ref: string): string {
  return `(${ref}.recurring_owned
           OR EXISTS (SELECT 1 FROM payment_recurring_payments owner
                    WHERE owner.subscription_id = ${ref}.id
                      AND owner.organization_id = ${ref}.organization_id
                      AND owner.project_id = ${ref}.project_id)
           OR EXISTS (SELECT 1 FROM payment_recurring_payment_update_attempts linked
                       WHERE (linked.new_subscription_id = ${ref}.id
                              OR linked.old_subscription_id = ${ref}.id)
                         AND linked.organization_id = ${ref}.organization_id
                         AND linked.project_id = ${ref}.project_id))`;
}

/**
 * Whether a recurring payment uses the plan `ref` names: it was created as one (marked in its
 * insert), it is the current plan, or the old or new plan of an update attempt that replaced it;
 * see {@link recurringOwnsSubscription}.
 */
function recurringUsesPlan(ref: string): string {
  return `(${ref}.recurring_owned
           OR EXISTS (SELECT 1 FROM payment_recurring_payments owner
                    WHERE owner.plan_id = ${ref}.id
                      AND owner.organization_id = ${ref}.organization_id
                      AND owner.project_id = ${ref}.project_id)
           OR EXISTS (SELECT 1 FROM payment_recurring_payment_update_attempts linked
                       WHERE (linked.new_plan_id = ${ref}.id OR linked.old_plan_id = ${ref}.id)
                         AND linked.organization_id = ${ref}.organization_id
                         AND linked.project_id = ${ref}.project_id))`;
}

export function createPostgresPaymentSubscriptionsRepository(
  db: DatabaseExecutor
): PaymentSubscriptionsRepository {
  return {
    async createPlan(input: CreatePaymentSubscriptionPlanInput) {
      await db
        .prepare(
          `INSERT INTO payment_subscription_plans (
             id,
             organization_id,
             project_id,
             owner_wallet_id,
             owner_address,
             token,
             amount,
             period_hours,
             program_plan_id,
             plan_pda,
             destination_address,
             puller_wallet_id,
             puller_address,
             metadata_uri,
             status,
             destination_counterparty_account_id,
             destination_wallet_id,
             recurring_owned,
             created_by,
             created_at,
             updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`
        )
        .bind(
          input.id,
          input.organizationId,
          input.projectId,
          input.ownerWalletId,
          input.ownerAddress,
          input.token,
          input.amount,
          input.periodHours,
          input.programPlanId,
          input.planPda,
          input.destinationAddress,
          input.pullerWalletId,
          input.pullerAddress,
          input.metadataUri,
          input.status,
          input.destinationCounterpartyAccountId ?? null,
          input.destinationWalletId ?? null,
          input.recurringOwned,
          input.createdBy,
          input.createdAt,
          input.updatedAt
        )
        .run();

      return getPlanByIdInternal(db, {
        planId: input.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
    },

    async updatePlan(input: UpdatePaymentSubscriptionPlanInput) {
      // A status write is a move the table lists, or a rewrite of the current status: a row in
      // any other status matches nothing, as a lost race does.
      const writableFrom =
        input.status === undefined
          ? null
          : [...paymentSubscriptionPlanSourcesOf(input.status), input.status];
      const existing = await getPlanByIdInternal(db, {
        planId: input.planId,
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
      if (!existing) return null;

      const updated = await db
        .prepare(
          `UPDATE payment_subscription_plans
              SET plan_pda = CASE WHEN ?::boolean THEN ? ELSE plan_pda END,
                  destination_address = CASE WHEN ?::boolean THEN ? ELSE destination_address END,
                  puller_wallet_id = CASE WHEN ?::boolean THEN ? ELSE puller_wallet_id END,
                  puller_address = CASE WHEN ?::boolean THEN ? ELSE puller_address END,
                  metadata_uri = CASE WHEN ?::boolean THEN ? ELSE metadata_uri END,
                  status = COALESCE(?, status),
                  updated_at = ?
            WHERE id = ?
              AND organization_id = ?
              AND project_id = ?
              AND (?::text[] IS NULL OR status = ANY(?::text[]))
          RETURNING id`
        )
        .bind(
          input.planPda !== undefined,
          input.planPda ?? null,
          input.destinationAddress !== undefined,
          input.destinationAddress ?? null,
          input.pullerWalletId !== undefined,
          input.pullerWalletId ?? null,
          input.pullerAddress !== undefined,
          input.pullerAddress ?? null,
          input.metadataUri !== undefined,
          input.metadataUri ?? null,
          input.status ?? null,
          input.updatedAt,
          input.planId,
          input.organizationId,
          input.projectId,
          writableFrom,
          writableFrom
        )
        .first<{ id: string }>();
      if (!updated) return null;

      return getPlanByIdInternal(db, {
        planId: input.planId,
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
    },

    getPlanById(params) {
      return getPlanByIdInternal(db, params);
    },

    async getLivePreparedTransaction(params) {
      const row = await db.queryOne<Record<string, unknown>>(
        `SELECT ${PREPARED_TRANSACTION_COLUMNS} FROM payment_subscription_prepared_transactions
          WHERE organization_id = ? AND project_id = ? AND subscription_id = ? AND operation = ?
            AND status = ANY(?::text[])`,
        [
          params.organizationId,
          params.projectId,
          params.subscriptionId,
          params.operation,
          [...PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_LIVE_STATUSES],
        ]
      );
      return row === null ? null : mapPreparedTransactionRow(row);
    },

    async getPreparedTransactionById(params) {
      const row = await db.queryOne<Record<string, unknown>>(
        `SELECT ${PREPARED_TRANSACTION_COLUMNS} FROM payment_subscription_prepared_transactions
          WHERE id = ? AND organization_id = ? AND project_id = ? AND subscription_id = ?`,
        [params.id, params.organizationId, params.projectId, params.subscriptionId]
      );
      return row === null ? null : mapPreparedTransactionRow(row);
    },

    saveAuthorizationBuild({ subscriptionUpdate, preparedTransaction }) {
      const run = async (executor: DatabaseExecutor) => {
        const repo = createPostgresPaymentSubscriptionsRepository(executor);
        let subscription: PaymentSubscriptionRow | null = null;
        if (subscriptionUpdate !== null) {
          subscription = await repo.updateSubscription(subscriptionUpdate);
          if (subscription === null) return null;
        }
        const transaction = await repo.createPreparedTransaction(preparedTransaction);
        return { subscription, transaction };
      };
      return inTransaction(db, run);
    },

    async createPreparedTransaction(input) {
      const row = await db.queryOne<Record<string, unknown>>(
        `INSERT INTO payment_subscription_prepared_transactions (
           id, organization_id, project_id, subscription_id, operation, subscriber_address,
           fee_payer, unsigned_transaction, last_valid_block_height, status, created_by,
           initiated_by_key_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?::numeric, 'built', ?, ?, ?, ?)
         ON CONFLICT (subscription_id, operation)
           WHERE status IN (${LIVE_PREPARED_TRANSACTION_STATUS_LIST}) DO NOTHING
         RETURNING ${PREPARED_TRANSACTION_COLUMNS}`,
        [
          input.id,
          input.organizationId,
          input.projectId,
          input.subscriptionId,
          input.operation,
          input.subscriberAddress,
          input.feePayer,
          input.unsignedTransaction,
          input.lastValidBlockHeight,
          input.createdBy,
          input.initiatedByKeyId,
          input.createdAt,
          input.createdAt,
        ]
      );
      return row === null ? null : mapPreparedTransactionRow(row);
    },

    touchSubmittedPreparedTransaction(params) {
      return updatePreparedTransaction(
        db,
        params,
        "updated_at = ?",
        [params.touchedAt],
        "status = 'submitted'"
      );
    },

    expirePreparedTransaction(params) {
      const guard = preparedMoveTo("expired");
      return updatePreparedTransaction(
        db,
        params,
        "status = 'expired', updated_at = ?",
        [params.updatedAt],
        guard.sql,
        guard.values
      );
    },

    claimPreparedTransactionSubmission(params) {
      const guard = preparedMoveTo("submitting");
      // A claim whose submit died is taken over: still `submitting`, which is not a move.
      return updatePreparedTransaction(
        db,
        params,
        "status = 'submitting', submitted_at = ?, updated_at = ?",
        [params.claimedAt, params.claimedAt],
        `(${guard.sql} OR (status = 'submitting' AND submitted_at < ?))`,
        [...guard.values, params.staleBefore]
      );
    },

    releasePreparedTransactionClaim(params) {
      const guard = preparedMoveTo("built", ["submitting"]);
      return updatePreparedTransaction(
        db,
        params,
        "status = 'built', submitted_at = NULL, updated_at = ?",
        [new Date().toISOString()],
        `${guard.sql} AND submitted_at = ?`,
        [...guard.values, params.claimedAt]
      );
    },

    recordPreparedTransactionSubmission(params) {
      const guard = preparedMoveTo("submitted");
      const record = (executor: DatabaseExecutor) =>
        updatePreparedTransaction(
          executor,
          params,
          `status = 'submitted', signed_transaction = ?, signature = ?, request_id = ?,
           submitted_at = ?, updated_at = ?`,
          [
            params.signedTransaction,
            params.signature,
            params.requestId,
            params.submittedAt,
            params.submittedAt,
          ],
          `${guard.sql} AND submitted_at = ?`,
          [...guard.values, params.claimedAt]
        );
      const move = params.subscriptionMove;
      if (move === null) return record(db);
      // The subscription moves first, so a status that moved on writes nothing; a build another
      // submit recorded meanwhile rolls the move back.
      return inTransaction(db, async (executor) => {
        const moved = await moveSubscriptionStatus(executor, params, move);
        if (moved === null) return null;
        const row = await record(executor);
        if (row === null) throw conflict("This build was submitted concurrently");
        return row;
      });
    },

    async getLatestSentPreparedTransaction(params) {
      const row = await db.queryOne<Record<string, unknown>>(
        `SELECT ${PREPARED_TRANSACTION_COLUMNS} FROM payment_subscription_prepared_transactions
          WHERE organization_id = ? AND project_id = ? AND subscription_id = ? AND operation = ?
            AND signature IS NOT NULL
          ORDER BY submitted_at DESC NULLS LAST, id DESC
          LIMIT 1`,
        [params.organizationId, params.projectId, params.subscriptionId, params.operation]
      );
      return row === null ? null : mapPreparedTransactionRow(row);
    },

    async getConfirmedPreparedTransactionSignature(params) {
      const row = await db.queryOne<{ signature: string | null }>(
        `SELECT signature FROM payment_subscription_prepared_transactions
          WHERE organization_id = ? AND project_id = ? AND subscription_id = ? AND operation = ?
            AND status = 'confirmed'
          ORDER BY finished_at DESC NULLS LAST, id DESC
          LIMIT 1`,
        [params.organizationId, params.projectId, params.subscriptionId, params.operation]
      );
      return row?.signature ?? null;
    },

    async cancelSubscriptionForMerchant(params) {
      assertSubscriptionMove(params.expectedStatus, "canceled");
      const expire = preparedMoveTo("expired");
      const row = await db.queryOne<Record<string, unknown>>(
        `WITH canceled AS (
           UPDATE payment_subscriptions
              SET status = 'canceled', canceled_at = ?, next_collection_due_at = NULL,
                  paused_reason = NULL, updated_at = ?
            WHERE id = ? AND organization_id = ? AND project_id = ? AND status = ?
            RETURNING ${SUBSCRIPTION_COLUMNS}
         ), expired AS (
           UPDATE payment_subscription_prepared_transactions tx
              SET status = 'expired', updated_at = ?
             FROM canceled
            WHERE tx.subscription_id = canceled.id
              AND tx.organization_id = canceled.organization_id
              AND tx.project_id = canceled.project_id
              AND tx.${expire.sql}
         )
         SELECT * FROM canceled`,
        [
          params.canceledAt,
          params.canceledAt,
          params.subscriptionId,
          params.organizationId,
          params.projectId,
          params.expectedStatus,
          params.canceledAt,
          ...expire.values,
        ]
      );
      return row === null ? null : mapSubscriptionRow(row);
    },

    clearPreparedTransactionSubmission(params) {
      const guard = preparedMoveTo("built", ["submitted"]);
      return withTrailingSubscriptionMove(db, params, params.subscriptionMove, (executor) =>
        updatePreparedTransaction(
          executor,
          params,
          `status = 'built', signed_transaction = NULL, signature = NULL, request_id = NULL,
           submitted_at = NULL, updated_at = ?`,
          [params.updatedAt],
          `${guard.sql} AND signature = ?`,
          [...guard.values, params.signature]
        )
      );
    },

    finishPreparedTransaction(params) {
      const guard = preparedMoveTo(params.status, ["submitted"]);
      return withTrailingSubscriptionMove(db, params, params.subscriptionMove, (executor) =>
        updatePreparedTransaction(
          executor,
          params,
          "status = ?, error = ?, finished_at = ?, updated_at = ?",
          [params.status, params.error, params.finishedAt, params.finishedAt],
          guard.sql,
          guard.values
        )
      );
    },

    async listDueDirectSubscriptions({ environment, dueBefore, retryBefore, limit }) {
      // Stored times are compared as instants. The text bound only lets the due index narrow the
      // scan, widened past any stored offset; an unreadable due time is never due, and an
      // unreadable failed attempt still holds its period.
      const dueIndexBound = storedTimestampCursorUpperDay(dueBefore) ?? "9999-12-31";
      const result = await db
        .prepare(
          `SELECT ${qualified(SUBSCRIPTION_COLUMNS, "s")} FROM payment_subscriptions s
             JOIN projects p ON p.id = s.project_id
             JOIN payment_subscription_plans plan
               ON plan.id = s.plan_id AND plan.organization_id = s.organization_id
              AND plan.project_id = s.project_id
            WHERE p.environment = ?
              AND s.status = ANY(?::text[])
              AND s.next_collection_due_at < ?
              AND sdp_try_parse_timestamp(s.next_collection_due_at) <= ?::timestamptz
              AND plan.status = 'active' AND plan.puller_custody_wallet_id IS NOT NULL
              -- Only while the collector is usable, as CustodyRuntimeTargets reads it: an
              -- unusable one would hold its rows at the head of every batch.
              AND EXISTS (
                    SELECT 1 FROM custody_wallets w
                      LEFT JOIN custody_connections conn ON conn.id = w.custody_connection_id
                     WHERE w.id = plan.puller_custody_wallet_id
                       AND w.status = 'active'
                       AND w.organization_id = s.organization_id
                       AND w.project_id = s.project_id
                       AND w.public_key = plan.puller_address
                       -- A Managed wallet has no Connection; a wallet on a Connection needs it active.
                       AND (w.custody_connection_id IS NULL OR conn.status = 'active'))
              AND NOT EXISTS (
                    SELECT 1 FROM payment_recurring_payments owner
                     WHERE owner.subscription_id = s.id
                       AND owner.organization_id = s.organization_id
                       AND owner.project_id = s.project_id)
              AND NOT EXISTS (
                    SELECT 1 FROM payment_subscription_collection_attempts active_attempt
                     WHERE active_attempt.organization_id = s.organization_id
                       AND active_attempt.project_id = s.project_id
                       AND active_attempt.subscription_id = s.id
                       AND active_attempt.due_at = s.next_collection_due_at
                       AND active_attempt.status = ANY(?::text[]))
              AND NOT EXISTS (
                    SELECT 1 FROM payment_subscription_collection_attempts failed_attempt
                     WHERE failed_attempt.organization_id = s.organization_id
                       AND failed_attempt.project_id = s.project_id
                       AND failed_attempt.subscription_id = s.id
                       AND failed_attempt.due_at = s.next_collection_due_at
                       AND failed_attempt.status = 'failed'
                       AND COALESCE(
                             sdp_try_parse_timestamp(failed_attempt.updated_at) > ?::timestamptz,
                             true))
              AND (s.collection_retry_at IS NULL OR s.collection_retry_at <= ?::timestamptz)
            ORDER BY sdp_try_parse_timestamp(s.next_collection_due_at) ASC, s.id ASC
            LIMIT ?`
        )
        .bind(
          environment,
          [...DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES],
          dueIndexBound,
          dueBefore,
          [...COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE],
          retryBefore,
          dueBefore,
          limit
        )
        .all<Record<string, unknown>>();
      return result.rows.map(mapSubscriptionRow);
    },

    async deferDirectCollection({ subscriptionId, organizationId, projectId, retryAt }) {
      // A scheduling write: the subscription's public updated_at stays as it was.
      await db
        .prepare(
          `UPDATE payment_subscriptions SET collection_retry_at = ?::timestamptz
            WHERE id = ? AND organization_id = ? AND project_id = ?`
        )
        .bind(retryAt, subscriptionId, organizationId, projectId)
        .run();
    },

    async listRecoverableDirectCollections({ environment, staleBefore, limit }) {
      const result = await db
        .prepare(
          `SELECT ${qualified(SUBSCRIPTION_COLUMNS, "s")} FROM payment_subscriptions s
             JOIN projects p ON p.id = s.project_id
             JOIN payment_subscription_plans plan
               ON plan.id = s.plan_id AND plan.organization_id = s.organization_id
              AND plan.project_id = s.project_id
             JOIN payment_subscription_collection_attempts held
               ON held.organization_id = s.organization_id AND held.project_id = s.project_id
              AND held.subscription_id = s.id AND held.due_at = s.next_collection_due_at
            WHERE p.environment = ?
              AND s.status = ANY(?::text[])
              AND plan.status = 'active' AND plan.puller_custody_wallet_id IS NOT NULL
              AND NOT EXISTS (
                    SELECT 1 FROM payment_recurring_payments owner
                     WHERE owner.subscription_id = s.id
                       AND owner.organization_id = s.organization_id
                       AND owner.project_id = s.project_id)
              -- An unreadable updated_at is never stale; collection.ts reads it the same way.
              AND ((held.status = ANY(?::text[])
                    AND sdp_try_parse_timestamp(held.updated_at) <= ?::timestamptz)
                   OR held.status = 'confirmed')
            ORDER BY sdp_try_parse_timestamp(held.updated_at) ASC, s.id ASC
            LIMIT ?`
        )
        .bind(
          environment,
          [...DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES],
          [...IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES],
          staleBefore,
          limit
        )
        .all<Record<string, unknown>>();
      return result.rows.map(mapSubscriptionRow);
    },

    async listOrphanedDirectCollectionSends({ environment, staleBefore, limit }) {
      const result = await db
        .prepare(
          `SELECT ${qualified(ATTEMPT_COLUMNS, "held")} FROM payment_subscription_collection_attempts held
             JOIN projects p ON p.id = held.project_id
             JOIN payment_subscriptions s
               ON s.id = held.subscription_id AND s.organization_id = held.organization_id
              AND s.project_id = held.project_id
             JOIN payment_subscription_plans plan
               ON plan.id = s.plan_id AND plan.organization_id = s.organization_id
              AND plan.project_id = s.project_id
            WHERE p.environment = ?
              AND (held.metadata ->> 'direct') = 'true'
              AND held.status = ANY(?::text[])
              AND sdp_try_parse_timestamp(held.updated_at) <= ?::timestamptz
              AND NOT (s.status = ANY(?::text[])
                       AND plan.status = 'active'
                       AND s.next_collection_due_at IS NOT DISTINCT FROM held.due_at)
            ORDER BY sdp_try_parse_timestamp(held.updated_at) ASC, held.id ASC
            LIMIT ?`
        )
        .bind(
          environment,
          [...IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES],
          staleBefore,
          [...DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES],
          limit
        )
        .all<AttemptQueryRow>();
      return result.rows.map(mapAttemptRow);
    },

    async listStaleSubmittingPreparedTransactions({ environment, claimedBefore, limit }) {
      const result = await db
        .prepare(
          `SELECT ${qualified(PREPARED_TRANSACTION_COLUMNS, "tx")} FROM payment_subscription_prepared_transactions tx
             JOIN projects p ON p.id = tx.project_id
            WHERE p.environment = ? AND tx.status = 'submitting' AND tx.submitted_at < ?
            ORDER BY tx.submitted_at ASC, tx.id ASC
            LIMIT ?`
        )
        .bind(environment, claimedBefore, limit)
        .all<Record<string, unknown>>();
      return result.rows.map(mapPreparedTransactionRow);
    },

    async listSubmittedPreparedTransactions({ environment, limit }) {
      const result = await db
        .prepare(
          `SELECT ${qualified(PREPARED_TRANSACTION_COLUMNS, "tx")} FROM payment_subscription_prepared_transactions tx
             JOIN projects p ON p.id = tx.project_id
            WHERE p.environment = ? AND tx.status = 'submitted'
            ORDER BY tx.updated_at ASC, tx.id ASC
            LIMIT ?`
        )
        .bind(environment, limit)
        .all<Record<string, unknown>>();
      return result.rows.map(mapPreparedTransactionRow);
    },

    async listReconcilableDirectSubscriptions({ environment, limit }) {
      const result = await db
        .prepare(
          `SELECT ${qualified(SUBSCRIPTION_COLUMNS, "s")} FROM payment_subscriptions s
             JOIN projects p ON p.id = s.project_id
            WHERE p.environment = ?
              AND (s.status = ANY(?::text[]) OR ${EXTERNAL_AUTHORIZATION_EVIDENCE})
              AND NOT EXISTS (
                    SELECT 1 FROM payment_recurring_payments owner
                     WHERE owner.subscription_id = s.id
                       AND owner.organization_id = s.organization_id
                       AND owner.project_id = s.project_id)
              AND NOT EXISTS (
                    SELECT 1 FROM payment_recurring_payment_update_attempts linked
                     WHERE (linked.new_subscription_id = s.id OR linked.old_subscription_id = s.id)
                       AND linked.organization_id = s.organization_id
                       AND linked.project_id = s.project_id)
            ORDER BY s.last_reconciled_at ASC NULLS FIRST, s.id ASC
            LIMIT ?`
        )
        .bind(
          environment,
          [...PAYMENT_SUBSCRIPTION_RUNNING_STATUSES],
          [...PAYMENT_SUBSCRIPTION_AWAITING_DELEGATION_STATUSES],
          limit
        )
        .all<Record<string, unknown>>();
      return result.rows.map(mapSubscriptionRow);
    },

    updateDraftPlan(input) {
      const destination = input.destination;
      return updateDirectPlan(
        db,
        input,
        `destination_address = CASE WHEN ?::boolean THEN ? ELSE destination_address END,
         destination_counterparty_account_id =
           CASE WHEN ?::boolean THEN ? ELSE destination_counterparty_account_id END,
         destination_wallet_id = CASE WHEN ?::boolean THEN ? ELSE destination_wallet_id END,
         puller_wallet_id = CASE WHEN ?::boolean THEN ? ELSE puller_wallet_id END,
         puller_address = CASE WHEN ?::boolean THEN ? ELSE puller_address END,
         metadata_uri = CASE WHEN ?::boolean THEN ? ELSE metadata_uri END,
         updated_at = ?`,
        [
          destination !== undefined,
          destination?.address ?? null,
          destination !== undefined,
          destination?.counterpartyAccountId ?? null,
          destination !== undefined,
          destination?.walletId ?? null,
          input.pullerWalletId !== undefined,
          input.pullerWalletId ?? null,
          input.pullerAddress !== undefined,
          input.pullerAddress ?? null,
          input.metadataUri !== undefined,
          input.metadataUri ?? null,
          input.updatedAt,
        ],
        // An activation in flight fixed the terms it carries, and holds the plan `activating`.
        "plan.status = 'draft'"
      );
    },

    archivePlan(params) {
      // An `activating` plan may still land on chain: the table lets it leave only once settled.
      const guard = planMoveTo("archived");
      return updateDirectPlan(
        db,
        params,
        "status = 'archived', updated_at = ?",
        [params.updatedAt],
        guard.sql,
        guard.values
      );
    },

    async isDirectPlanDestinationLive(params) {
      const row = await db.queryOne<{ live: boolean }>(
        `SELECT ${DIRECT_PLAN_DESTINATION_LIVE} AS live
           FROM payment_subscription_plans plan
          WHERE plan.id = ? AND plan.organization_id = ? AND plan.project_id = ?`,
        [params.planId, params.organizationId, params.projectId]
      );
      return row?.live === true;
    },

    claimPlanActivation(params) {
      const guard = planMoveTo("activating");
      // A stale `activating` claim died before saving a send, so it is taken over: it stays
      // `activating`, which is not a move. An `activation_sent` plan is never taken over.
      return updateDirectPlan(
        db,
        params,
        "status = 'activating', activation_claimed_at = ?, puller_custody_wallet_id = ?, updated_at = ?",
        [params.claimedAt, params.pullerCustodyWalletId, params.claimedAt],
        `plan.updated_at = ? AND (${guard.sql}
         OR (plan.status = 'activating' AND plan.activation_claimed_at < ?))`,
        [params.expectedUpdatedAt, ...guard.values, params.staleBefore]
      );
    },

    releasePlanActivationClaim(params) {
      // Only a claim with no saved send is released; an `activation_sent` plan may still land.
      const guard = planMoveTo("draft", ["activating"]);
      return updateDirectPlan(
        db,
        params,
        "status = 'draft', activation_claimed_at = NULL, updated_at = ?",
        [new Date().toISOString()],
        `${guard.sql} AND plan.activation_claimed_at = ?`,
        [...guard.values, params.claimedAt]
      );
    },

    recordPlanActivationSend(params) {
      const guard = planMoveTo("activation_sent");
      return updateDirectPlan(
        db,
        params,
        `status = 'activation_sent', activation_signature = ?,
         activation_last_valid_block_height = ?::numeric, updated_at = ?`,
        [params.signature, params.lastValidBlockHeight, params.updatedAt],
        // The destination is checked again here, so one archived while custody signed stops it.
        `${guard.sql} AND plan.activation_claimed_at = ? AND plan.updated_at = ?
         AND ${DIRECT_PLAN_DESTINATION_LIVE}`,
        [...guard.values, params.claimedAt, params.expectedUpdatedAt]
      );
    },

    clearPlanActivationSend(params) {
      // The send is evidence of the `activation_sent` state, so it is cleared with the move.
      const guard = planMoveTo("draft", ["activation_sent"]);
      return updateDirectPlan(
        db,
        params,
        `status = 'draft', activation_signature = NULL, activation_last_valid_block_height = NULL,
         activation_claimed_at = NULL, updated_at = ?`,
        [params.updatedAt],
        `${guard.sql} AND plan.activation_signature = ?`,
        [...guard.values, params.signature]
      );
    },

    markPlanActive(params) {
      const guard = planMoveTo("active");
      return updateDirectPlan(
        db,
        params,
        `status = 'active', plan_pda = ?, program_plan_created_at = ?, puller_custody_wallet_id = ?,
         activated_at = ?, updated_at = ?`,
        [
          params.planPda,
          params.programPlanCreatedAt,
          params.pullerCustodyWalletId,
          params.activatedAt,
          params.activatedAt,
        ],
        `${guard.sql} AND plan.updated_at = ?`,
        [...guard.values, params.expectedUpdatedAt]
      );
    },

    async listStaleActivatingPlans({ environment, claimedBefore, limit }) {
      const result = await db
        .prepare(
          `SELECT ${qualified(PLAN_COLUMNS, "plan")} FROM payment_subscription_plans plan
             JOIN projects p ON p.id = plan.project_id
            WHERE p.environment = ? AND plan.status = ANY(?::text[])
              AND plan.activation_claimed_at < ?
              AND NOT ${recurringUsesPlan("plan")}
            ORDER BY COALESCE(plan.activation_recovery_checked_at, plan.activation_claimed_at) ASC,
                     plan.id ASC
            LIMIT ?`
        )
        .bind(environment, IN_FLIGHT_PLAN_STATUSES, claimedBefore, limit)
        .all<Record<string, unknown>>();
      return result.rows.map(mapPlanRow);
    },

    async markPlanActivationRecoveryChecked(params) {
      // A scheduling stamp: it orders the recovery queue and leaves the claim and updated_at alone.
      await db
        .prepare(
          `UPDATE payment_subscription_plans
              SET activation_recovery_checked_at = ?
            WHERE id = ? AND organization_id = ? AND project_id = ?
              AND status = ANY(?::text[])`
        )
        .bind(
          params.checkedAt,
          params.planId,
          params.organizationId,
          params.projectId,
          IN_FLIGHT_PLAN_STATUSES
        )
        .run();
    },

    async listPlans(params: ListPaymentSubscriptionPlansInput) {
      const clauses = ["organization_id = ?", "project_id = ?"];
      const values: unknown[] = [params.organizationId, params.projectId];

      if (params.status) {
        clauses.push("status = ?");
        values.push(params.status);
      }
      if (params.directOnly) {
        clauses.push(`NOT ${recurringUsesPlan("payment_subscription_plans")}`);
      }

      const whereClause = clauses.join(" AND ");
      const [rows, countRow] = await Promise.all([
        db
          .prepare(
            `SELECT ${PLAN_COLUMNS}
               FROM payment_subscription_plans
              WHERE ${whereClause}
              ORDER BY created_at DESC
              LIMIT ? OFFSET ?`
          )
          .bind(...values, params.limit, params.offset)
          .all<Record<string, unknown>>(),
        db
          .prepare(
            `SELECT COUNT(*)::int AS total
               FROM payment_subscription_plans
              WHERE ${whereClause}`
          )
          .bind(...values)
          .first<{ total: number }>(),
      ]);

      return {
        rows: rows.results.map(mapPlanRow),
        total: countRow?.total ?? 0,
      } satisfies ListPaymentSubscriptionPlansResult;
    },

    async createSubscription(input: CreatePaymentSubscriptionInput) {
      await db
        .prepare(
          `INSERT INTO payment_subscriptions (
             id,
             organization_id,
             project_id,
             plan_id,
             counterparty_id,
             subscriber_address,
             subscriber_token_account,
             subscription_pda,
             subscription_authority_address,
             authorization_signature,
             status,
             current_period_start_at,
             next_collection_due_at,
             recurring_owned,
             created_by,
             created_at,
             updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (organization_id, project_id, plan_id, counterparty_id) DO NOTHING`
        )
        .bind(
          input.id,
          input.organizationId,
          input.projectId,
          input.planId,
          input.counterpartyId,
          input.subscriberAddress,
          input.subscriberTokenAccount,
          input.subscriptionPda,
          input.subscriptionAuthorityAddress,
          input.authorizationSignature,
          input.status,
          input.currentPeriodStartAt,
          input.nextCollectionDueAt,
          input.recurringOwned,
          input.createdBy,
          input.createdAt,
          input.updatedAt
        )
        .run();

      return getSubscriptionByIdInternal(db, {
        subscriptionId: input.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
    },

    async updateSubscription(input: UpdatePaymentSubscriptionInput) {
      // A status write is a move the table lists: checked here when the caller names the status
      // it read, and guarded in SQL otherwise.
      if (input.status !== undefined && input.expectedStatus !== undefined) {
        assertSubscriptionMove(input.expectedStatus, input.status);
      }
      const writableFrom =
        input.status !== undefined && input.expectedStatus === undefined
          ? subscriptionWritableFrom(input.status)
          : null;
      const existing = await getSubscriptionByIdInternal(db, {
        subscriptionId: input.subscriptionId,
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
      if (!existing) return null;

      const row = await db
        .prepare(
          `UPDATE payment_subscriptions
              SET subscriber_token_account =
                    CASE WHEN ?::boolean THEN ? ELSE subscriber_token_account END,
                  subscription_pda = CASE WHEN ?::boolean THEN ? ELSE subscription_pda END,
                  subscription_authority_address =
                    CASE WHEN ?::boolean THEN ? ELSE subscription_authority_address END,
                  authorization_signature =
                    CASE WHEN ?::boolean THEN ? ELSE authorization_signature END,
                  status = COALESCE(?, status),
                  -- A reason is kept only while the subscription stays paused.
                  paused_reason = CASE WHEN COALESCE(?::text, status) <> 'paused' THEN NULL
                                       WHEN ?::boolean THEN ?
                                       ELSE paused_reason END,
                  current_period_start_at =
                    CASE WHEN ?::boolean THEN ? ELSE current_period_start_at END,
                  next_collection_due_at =
                    CASE WHEN ?::boolean THEN ? ELSE next_collection_due_at END,
                  cancel_at = CASE WHEN ?::boolean THEN ? ELSE cancel_at END,
                  canceled_at = CASE WHEN ?::boolean THEN ? ELSE canceled_at END,
                  last_reconciled_at = CASE WHEN ?::boolean THEN ?::timestamptz ELSE last_reconciled_at END,
                  failed_collection_attempts = COALESCE(?::integer, failed_collection_attempts),
                  updated_at = ?
            WHERE id = ?
              AND organization_id = ?
              AND project_id = ?
              AND (?::boolean = false OR next_collection_due_at IS NOT DISTINCT FROM ?)
              AND (?::boolean = false OR status = ?::text)
              AND (?::text[] IS NULL OR status = ANY(?::text[]))
              AND (?::text IS NULL OR NOT EXISTS (
                SELECT 1
                  FROM payment_subscription_prepared_transactions own
                  JOIN payment_subscription_prepared_transactions newer
                    ON newer.subscription_id = own.subscription_id
                   AND newer.organization_id = own.organization_id
                   AND newer.project_id = own.project_id
                 WHERE own.id = ?::text
                   AND own.subscription_id = payment_subscriptions.id
                   AND own.organization_id = payment_subscriptions.organization_id
                   AND own.project_id = payment_subscriptions.project_id
                   AND newer.operation = 'authorize'
                   AND newer.status = ANY(?::text[])
                   AND (newer.created_at, newer.id) > (own.created_at, own.id)
              ))
          RETURNING ${SUBSCRIPTION_COLUMNS}`
        )
        .bind(
          input.subscriberTokenAccount !== undefined,
          input.subscriberTokenAccount ?? null,
          input.subscriptionPda !== undefined,
          input.subscriptionPda ?? null,
          input.subscriptionAuthorityAddress !== undefined,
          input.subscriptionAuthorityAddress ?? null,
          input.authorizationSignature !== undefined,
          input.authorizationSignature ?? null,
          input.status ?? null,
          input.status ?? null,
          input.pausedReason !== undefined,
          input.pausedReason ?? null,
          input.currentPeriodStartAt !== undefined,
          input.currentPeriodStartAt ?? null,
          input.nextCollectionDueAt !== undefined,
          input.nextCollectionDueAt ?? null,
          input.cancelAt !== undefined,
          input.cancelAt ?? null,
          input.canceledAt !== undefined,
          input.canceledAt ?? null,
          input.lastReconciledAt !== undefined,
          input.lastReconciledAt ?? null,
          input.failedCollectionAttempts ?? null,
          input.updatedAt,
          input.subscriptionId,
          input.organizationId,
          input.projectId,
          input.expectedNextCollectionDueAt !== undefined,
          input.expectedNextCollectionDueAt ?? null,
          input.expectedStatus !== undefined,
          input.expectedStatus ?? null,
          writableFrom,
          writableFrom,
          input.forAuthorizeBuildId ?? null,
          input.forAuthorizeBuildId ?? null,
          AUTHORIZE_HOLDING_STATUSES
        )
        .first<Record<string, unknown>>();

      return row ? mapSubscriptionRow(row) : null;
    },

    async isRecurringPaymentSubscription(params) {
      // A subscription that is not there is not a recurring payment's.
      const row = await db.queryOne<{ owned: boolean }>(
        `SELECT ${recurringOwnsSubscription("s")} AS owned
           FROM payment_subscriptions s
          WHERE s.id = ? AND s.organization_id = ? AND s.project_id = ?`,
        [params.subscriptionId, params.organizationId, params.projectId]
      );
      return row?.owned === true;
    },

    async isRecurringPaymentPlan(params) {
      // A plan that is not there is not a recurring payment's.
      const row = await db.queryOne<{ owned: boolean }>(
        `SELECT ${recurringUsesPlan("plan")} AS owned
           FROM payment_subscription_plans plan
          WHERE plan.id = ? AND plan.organization_id = ? AND plan.project_id = ?`,
        [params.planId, params.organizationId, params.projectId]
      );
      return row?.owned === true;
    },

    getSubscriptionById(params) {
      return getSubscriptionByIdInternal(db, params);
    },

    async getCollectionAttemptByDue(params: GetPaymentSubscriptionCollectionAttemptByDueInput) {
      const clauses = [
        "organization_id = ?",
        "project_id = ?",
        "subscription_id = ?",
        "due_at = ?",
      ];
      const values: unknown[] = [
        params.organizationId,
        params.projectId,
        params.subscriptionId,
        params.dueAt,
      ];

      if (params.statuses?.length) {
        clauses.push(`status IN (${params.statuses.map(() => "?").join(", ")})`);
        values.push(...params.statuses);
      }
      if (params.updatedAfterOrUnreadable !== undefined) {
        clauses.push("(sdp_try_parse_timestamp(updated_at) <= ?::timestamptz) IS NOT TRUE");
        values.push(params.updatedAfterOrUnreadable);
      }

      const row = await db
        .prepare(
          `SELECT ${ATTEMPT_COLUMNS}
             FROM payment_subscription_collection_attempts
            WHERE ${clauses.join(" AND ")}
            ORDER BY sdp_try_parse_timestamp(updated_at) DESC NULLS LAST, id DESC
            LIMIT 1`
        )
        .bind(...values)
        .first<AttemptQueryRow>();

      return row ? mapAttemptRow(row) : null;
    },

    getCollectionAttemptById(params) {
      return getAttemptByIdInternal(db, params);
    },

    async listSubscriptions(params: ListPaymentSubscriptionsInput) {
      const clauses = ["organization_id = ?", "project_id = ?"];
      const values: unknown[] = [params.organizationId, params.projectId];

      if (params.planId) {
        clauses.push("plan_id = ?");
        values.push(params.planId);
      }
      if (params.counterpartyId) {
        clauses.push("counterparty_id = ?");
        values.push(params.counterpartyId);
      }
      if (params.subscriberAddress) {
        clauses.push("subscriber_address = ?");
        values.push(params.subscriberAddress);
      }
      if (params.status) {
        clauses.push("status = ?");
        values.push(params.status);
      }
      // An absent or unreadable deadline cannot match an instant cutoff.
      appendStoredTimestampRange(
        "next_collection_due_at",
        { from: undefined, to: params.dueBefore },
        clauses,
        values
      );
      if (params.directOnly) {
        clauses.push(`NOT ${recurringOwnsSubscription("payment_subscriptions")}`);
      }

      const whereClause = clauses.join(" AND ");
      const [rows, countRow] = await Promise.all([
        db
          .prepare(
            `SELECT ${SUBSCRIPTION_COLUMNS}
               FROM payment_subscriptions
              WHERE ${whereClause}
              ORDER BY created_at DESC
              LIMIT ? OFFSET ?`
          )
          .bind(...values, params.limit, params.offset)
          .all<Record<string, unknown>>(),
        db
          .prepare(
            `SELECT COUNT(*)::int AS total
               FROM payment_subscriptions
              WHERE ${whereClause}`
          )
          .bind(...values)
          .first<{ total: number }>(),
      ]);

      return {
        rows: rows.results.map(mapSubscriptionRow),
        total: countRow?.total ?? 0,
      } satisfies ListPaymentSubscriptionsResult;
    },

    async createCollectionAttempt(input: CreatePaymentSubscriptionCollectionAttemptInput) {
      await db
        .prepare(
          `INSERT INTO payment_subscription_collection_attempts (
             id,
             organization_id,
             project_id,
             subscription_id,
             transfer_id,
             token,
             amount,
             due_at,
             attempted_at,
             status,
             signature,
             error,
             metadata,
             created_at,
             updated_at,
             idempotency_key
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`
        )
        .bind(
          input.id,
          input.organizationId,
          input.projectId,
          input.subscriptionId,
          input.transferId,
          input.token,
          input.amount,
          input.dueAt,
          input.attemptedAt,
          input.status,
          input.signature,
          input.error,
          JSON.stringify(input.metadata),
          input.createdAt,
          input.updatedAt,
          input.idempotencyKey ?? null
        )
        .run();

      return getAttemptByIdInternal(db, {
        attemptId: input.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
      });
    },

    async findCollectionAttemptByIdempotencyKey({ organizationId, projectId, idempotencyKey }) {
      const row = await db
        .prepare(
          `SELECT ${ATTEMPT_COLUMNS}
             FROM payment_subscription_collection_attempts
            WHERE organization_id = ?
              AND project_id = ?
              AND idempotency_key = ?
              AND status = ANY(?::text[])
            ORDER BY created_at DESC, id DESC
            LIMIT 1`
        )
        .bind(organizationId, projectId, idempotencyKey, [
          ...COLLECTION_ATTEMPT_STATUSES_ANSWERING_IDEMPOTENCY_KEY,
        ])
        .first<AttemptQueryRow>();

      return row ? mapAttemptRow(row) : null;
    },

    async findDirectCollectionAttemptByIdempotencyKey({
      organizationId,
      projectId,
      idempotencyKey,
    }) {
      // Every status answers: migration 0281 keeps one direct attempt per key.
      const row = await db
        .prepare(
          `SELECT ${ATTEMPT_COLUMNS}
             FROM payment_subscription_collection_attempts
            WHERE organization_id = ?
              AND project_id = ?
              AND idempotency_key = ?
              AND (metadata ->> 'direct') = 'true'
            ORDER BY created_at DESC, id DESC
            LIMIT 1`
        )
        .bind(organizationId, projectId, idempotencyKey)
        .first<AttemptQueryRow>();
      return row ? mapAttemptRow(row) : null;
    },

    async adoptCollectionAttemptIdempotencyKey({
      attemptId,
      organizationId,
      projectId,
      idempotencyKey,
    }) {
      const row = await db
        .prepare(
          `UPDATE payment_subscription_collection_attempts
              SET idempotency_key = ?
            WHERE id = ?
              AND organization_id = ?
              AND project_id = ?
              AND (idempotency_key IS NULL OR idempotency_key = ?)
            RETURNING id`
        )
        .bind(idempotencyKey, attemptId, organizationId, projectId, idempotencyKey)
        .first<{ id: string }>();
      return row !== null;
    },

    async updateCollectionAttempt(input: UpdatePaymentSubscriptionCollectionAttemptInput) {
      // A status write is a move the table lists; a write that keeps the status may still name it.
      const guardedFrom =
        input.status !== undefined
          ? collectionAttemptWritableFrom(input.status, input.expectedStatus)
          : input.expectedStatus !== undefined
            ? [input.expectedStatus]
            : null;
      const row = await db
        .prepare(
          `UPDATE payment_subscription_collection_attempts attempt
              SET transfer_id = CASE WHEN ?::boolean THEN ? ELSE transfer_id END,
                  attempted_at = CASE WHEN ?::boolean THEN ? ELSE attempted_at END,
                  status = COALESCE(?, status),
                  signature = CASE WHEN ?::boolean THEN ? ELSE signature END,
                  last_valid_block_height =
                    CASE WHEN ?::boolean THEN ?::numeric ELSE last_valid_block_height END,
                  error = CASE WHEN ?::boolean THEN ? ELSE error END,
                  metadata = CASE WHEN ?::boolean THEN ?::jsonb ELSE metadata END,
                  due_at = COALESCE(?::text, due_at),
                  updated_at = ?
            WHERE id = ?
              AND organization_id = ?
              AND project_id = ?
              AND (?::text[] IS NULL OR status = ANY(?::text[]))
              AND (
                    ?::text IS NULL
                    OR ?::text = attempt.due_at
                    OR NOT EXISTS (
                         SELECT 1 FROM payment_subscription_collection_attempts held
                          WHERE held.organization_id = attempt.organization_id
                            AND held.project_id = attempt.project_id
                            AND held.subscription_id = attempt.subscription_id
                            AND held.due_at = ?::text
                            AND held.id <> attempt.id
                            AND held.status = ANY(?::text[])
                       )
                  )
          RETURNING ${ATTEMPT_COLUMNS}`
        )
        .bind(
          input.transferId !== undefined,
          input.transferId ?? null,
          input.attemptedAt !== undefined,
          input.attemptedAt ?? null,
          input.status ?? null,
          input.signature !== undefined,
          input.signature ?? null,
          input.lastValidBlockHeight !== undefined,
          input.lastValidBlockHeight ?? null,
          input.error !== undefined,
          input.error ?? null,
          input.metadata !== undefined,
          JSON.stringify(input.metadata ?? {}),
          input.dueAt ?? null,
          input.updatedAt,
          input.attemptId,
          input.organizationId,
          input.projectId,
          guardedFrom,
          guardedFrom,
          input.dueAt ?? null,
          input.dueAt ?? null,
          input.dueAt ?? null,
          [...COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE]
        )
        .first<AttemptQueryRow>();

      return row ? mapAttemptRow(row) : null;
    },

    async recordDirectCollectionSend(params) {
      const guard = statusMoveGuard(
        "collection attempt",
        isPaymentSubscriptionCollectionAttemptTransition,
        paymentSubscriptionCollectionAttemptSourcesOf("sent"),
        "sent",
        "attempt.status"
      );
      const row = await db
        .prepare(
          `UPDATE payment_subscription_collection_attempts attempt
              SET status = 'sent', signature = ?, last_valid_block_height = ?::numeric,
                  updated_at = ?
            WHERE attempt.id = ?
              AND attempt.organization_id = ?
              AND attempt.project_id = ?
              AND attempt.subscription_id = ?
              AND ${guard.sql}
              AND EXISTS (
                    SELECT 1 FROM payment_subscriptions s
                      JOIN payment_subscription_plans plan
                        ON plan.id = s.plan_id AND plan.organization_id = s.organization_id
                       AND plan.project_id = s.project_id
                     WHERE s.id = attempt.subscription_id
                       AND s.organization_id = attempt.organization_id
                       AND s.project_id = attempt.project_id
                       AND s.status = ANY(?::text[])
                       AND plan.status = 'active'
                       AND ${DIRECT_PLAN_DESTINATION_LIVE})
          RETURNING ${ATTEMPT_ALIAS_COLUMNS}`
        )
        .bind(
          params.signature,
          params.lastValidBlockHeight,
          params.updatedAt,
          params.attemptId,
          params.organizationId,
          params.projectId,
          params.subscriptionId,
          ...guard.values,
          [...DIRECT_SUBSCRIPTION_COLLECTIBLE_STATUSES]
        )
        .first<AttemptQueryRow>();
      return row ? mapAttemptRow(row) : null;
    },

    async listCollectionAttempts(params: ListPaymentSubscriptionCollectionAttemptsInput) {
      const clauses = ["organization_id = ?", "project_id = ?", "subscription_id = ?"];
      const values: unknown[] = [params.organizationId, params.projectId, params.subscriptionId];

      if (params.status) {
        clauses.push("status = ?");
        values.push(params.status);
      }

      const whereClause = clauses.join(" AND ");
      const [rows, countRow] = await Promise.all([
        db
          .prepare(
            `SELECT ${ATTEMPT_COLUMNS}
               FROM payment_subscription_collection_attempts
              WHERE ${whereClause}
              ORDER BY created_at DESC
              LIMIT ? OFFSET ?`
          )
          .bind(...values, params.limit, params.offset)
          .all<AttemptQueryRow>(),
        db
          .prepare(
            `SELECT COUNT(*)::int AS total
               FROM payment_subscription_collection_attempts
              WHERE ${whereClause}`
          )
          .bind(...values)
          .first<{ total: number }>(),
      ]);

      return {
        rows: rows.results.map(mapAttemptRow),
        total: countRow?.total ?? 0,
      } satisfies ListPaymentSubscriptionCollectionAttemptsResult;
    },

    async listRecurringPaymentCollectionAttempts(
      params: ListRecurringPaymentCollectionAttemptsInput
    ) {
      // UNION deduplicates the subscription ids, so an attempt is counted and paged once;
      // `id` breaks created_at ties so OFFSET paging is deterministic.
      const subscriptionIds = `WITH payment AS (
             SELECT id, subscription_id
               FROM payment_recurring_payments
              WHERE id = ? AND organization_id = ? AND project_id = ?
           ),
           payment_subscription_ids AS (
             SELECT subscription_id AS id FROM payment WHERE subscription_id IS NOT NULL
             UNION
             SELECT update_attempt.old_subscription_id
               FROM payment_recurring_payment_update_attempts update_attempt
               JOIN payment ON payment.id = update_attempt.recurring_payment_id
              WHERE update_attempt.old_subscription_id IS NOT NULL
             UNION
             SELECT update_attempt.new_subscription_id
               FROM payment_recurring_payment_update_attempts update_attempt
               JOIN payment ON payment.id = update_attempt.recurring_payment_id
              WHERE update_attempt.new_subscription_id IS NOT NULL
           )`;
      const clauses = [
        "attempt.organization_id = ?",
        "attempt.project_id = ?",
        "attempt.subscription_id IN (SELECT id FROM payment_subscription_ids)",
      ];
      const values: unknown[] = [
        params.recurringPaymentId,
        params.organizationId,
        params.projectId,
        params.organizationId,
        params.projectId,
      ];
      if (params.status) {
        clauses.push("attempt.status = ?");
        values.push(params.status);
      }
      const attempts = `FROM payment_subscription_collection_attempts attempt
            WHERE ${clauses.join(" AND ")}`;

      const [rows, countRow] = await Promise.all([
        db
          .prepare(
            `${subscriptionIds}
           SELECT ${ATTEMPT_ALIAS_COLUMNS} ${attempts}
            ORDER BY attempt.created_at DESC, attempt.id DESC
            LIMIT ? OFFSET ?`
          )
          .bind(...values, params.limit, params.offset)
          .all<AttemptQueryRow>(),
        db
          .prepare(`${subscriptionIds}
           SELECT COUNT(*)::int AS total ${attempts}`)
          .bind(...values)
          .first<{ total: number }>(),
      ]);

      if (countRow === null) {
        throw internalError("Collection attempt count query returned no row");
      }
      return {
        rows: rows.results.map(mapAttemptRow),
        total: countRow.total,
      } satisfies ListPaymentSubscriptionCollectionAttemptsResult;
    },
  };
}
