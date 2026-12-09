import { normalizeStoredTimestamp } from "@sdp/types/timestamps";
/**
 * Audit Logging Service
 *
 * Records all significant actions for compliance and debugging.
 */

import { scrubAuditMetadata } from "@sdp/redaction/scrub";
import type { Context } from "hono";
import { asTransactionalClient, type DatabaseExecutor, getDb } from "@/db/client";
import {
  currentDatabaseIdentity,
  type DatabaseIdentity,
  databaseIdentityConfigStatements,
  runWithSystemDatabaseIdentity,
  runWithTenantDatabaseIdentity,
} from "@/db/identity";
import { parseOptionalPostgresJson } from "@/db/postgres-utils";
import { getOptionalAuth } from "@/lib/auth";
import { getClientIp, truncateClientIp } from "@/lib/client-ip";
import { forbidden } from "@/lib/errors";
import type { KVStore } from "@/runtime/kv";
import { createAuditLedgerCheckpointStore } from "@/runtime/kv-redis";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import { AUDIT_LEDGER_REDIS_TIMEOUT_MS } from "./audit-ledger-timeout";

// Runtime list is the source of truth for the AuditAction type so callers can
// validate arbitrary input (e.g. an ?action= query filter) at runtime.
const AUDIT_ACTIONS = [
  "create",
  "read",
  "update",
  "delete",
  "revoke",
  "invite",
  "accept_invite",
  "login",
  "logout",
  "api_call",
  "deploy",
  "mint",
  "burn",
  "freeze",
  "unfreeze",
  "seize",
  "force_burn",
  "update_authority",
  "pause",
  "unpause",
  // Money movement actions
  "transfer",
  // Transaction actions
  "submit",
  "submit_failed",
  "sign",
  "sign_requested",
  // BYO credential lifecycle actions
  "validate_failed",
  "check",
  "activate",
  "rotate",
  "rollback",
  "deactivate",
  "blocked_deactivation",
  // Earn money movements (PRO-1866): resourceType "earn_movement", resourceId
  // the ledger movement id, actor matching the row's createdBy/initiatedByKeyId.
  "deposit",
  "withdraw",
  // Asynchronous vault exits: the request escrows shares and cancellation
  // restores them. Neither is the provider's eventual asset payout.
  "withdraw_request",
  "withdraw_cancel",
  // DvP money movements (PRO-1992): resourceType "dvp_trade", resourceId the
  // trade id, the leg's side in the metadata because a leg has no id of its
  // own. Bare verbs like the issuance actions above; the resource type is what
  // distinguishes a DvP settle from anything else that could be said to settle.
  "fund",
  "reclaim",
  "settle",
  "cancel",
  // Privileged audit-ledger operations (verification checkpoints, restore evidence).
  "maintenance",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export function isAuditAction(value: string): value is AuditAction {
  return (AUDIT_ACTIONS as readonly string[]).includes(value);
}

export type ResourceType =
  | "organization"
  | "user"
  | "api_key"
  | "invitation"
  | "allowlist"
  | "member"
  /** A member's own alert email preferences (`muted_alert_topics`). */
  | "alert_email_preferences"
  | "project"
  | "project_member"
  | "token"
  | "token_transaction"
  | "token_allowlist"
  | "frozen_account"
  | "custody_config"
  | "custody_wallet"
  // Transaction resources
  | "transaction"
  | "signing_request"
  | "counterparty"
  | "counterparty_account"
  | "asset_profile"
  | "provider_credential"
  | "custody_connection"
  | "earn_movement"
  | "earn_operation"
  | "earn_vault_withdrawal_request"
  | "earn_provider_action"
  | "dvp_trade"
  | "payment_request"
  | "payment_transfer"
  | "audit_ledger";

export interface AuditLogEntry {
  /**
   * The request comes from someone SDP cannot identify (a `/pay` payer): the
   * record keeps their network, not their address, and no user agent
   * (SDP-022 PA-6, HOO-2345). Set by the writer, never inferred.
   */
  anonymousRequester?: true;
  organizationId?: string;
  userId?: string;
  apiKeyId?: string;
  action: AuditAction;
  resourceType: ResourceType;
  resourceId?: string;
  metadata?: Record<string, unknown>;
  status?: "success" | "failure";
}

export interface SystemAuditLogEntry extends AuditLogEntry {
  /** Correlation id supplied by a scheduled job or other non-request caller. */
  requestId?: string;
}

/**
 * Durable admission evidence written before an irreversible operation starts.
 * The public audit feed continues to expose only the eventual outcome event;
 * intents are maintenance records for operators and integrity monitoring.
 */
export interface AuditIntent {
  id: string;
  entry: AuditLogEntry;
}

export interface AuditLedgerIntegrity {
  valid: boolean;
  checkedEntries: number;
  firstInvalidSequence: number | null;
  headHash: string | null;
  unresolvedCriticalIntents: number;
  externalCheckpointMatches: boolean;
}

export interface CriticalAuditOutcome {
  status: "success" | "failure";
  metadata: Record<string, unknown>;
}

export const AUDIT_LEDGER_CHECKPOINT_KEY = "audit-ledger:checkpoint:v1";
export const AUDIT_LEDGER_SESSION_LOCK_KEY = "sdp:audit-ledger:external-checkpoint";

/** The checkpoint operations the ledger uses. */
type AuditCheckpointStore = Pick<KVStore, "compareAndSet" | "compareAndDelete"> & {
  get(key: string): Promise<string | null>;
};

/**
 * The checkpoint store with each call bounded by
 * {@link AUDIT_LEDGER_REDIS_TIMEOUT_MS}. A call that times out may still run
 * on Redis later, and not as one command: `RedisKVStore.compareAndSet` sends
 * EVALSHA, then EVAL on NOSCRIPT. So nothing may assume a later call runs
 * after it; the witness write waits for its own call to settle before the
 * restore ({@link recoverFailedWitness}). The Redis client bounds each command
 * on its own (`createAuditLedgerCheckpointStore`); this bound also covers an
 * injected store.
 */
function boundedAuditCheckpointStore(store: AuditCheckpointStore): AuditCheckpointStore {
  return {
    get: (key) => withAuditRedisTimeout(store.get(key)),
    compareAndSet: (...args) => withAuditRedisTimeout(store.compareAndSet(...args)),
    compareAndDelete: (...args) => withAuditRedisTimeout(store.compareAndDelete(...args)),
  };
}

function withAuditRedisTimeout<T>(call: Promise<T>): Promise<T> {
  const timeoutMs = AUDIT_LEDGER_REDIS_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Audit-ledger Redis call timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The longest the writer waits for a timed-out witness call to settle. The
 * ledger's Redis client bounds every command by
 * {@link AUDIT_LEDGER_REDIS_TIMEOUT_MS} (`createAuditLedgerCheckpointStore`),
 * so a compare-and-set settles within two of them (EVALSHA, then the NOSCRIPT
 * fallback EVAL); this backstop only fires for a store without that bound.
 */
const WITNESS_SETTLE_BACKSTOP_FACTOR = 3;

/**
 * Restores the predecessor checkpoint after this writer's pending-witness
 * write failed (HOO-2089). The transaction never reaches COMMIT, so a witness
 * that lands late would lock every later write. The restore is sent only once
 * the witness call itself has settled: its EVALSHA and any NOSCRIPT fallback
 * EVAL are then already sent, and the ledger's client never sends a settled
 * command later, so Redis runs the restore after them. If the witness never
 * landed the restore is a no-op. What it cannot repair is never silent: a
 * witness still unsettled after the backstop (no restore is sent then, since
 * it could run ahead of the witness), or a restore that did not put the
 * predecessor back, is logged as the event that locks audit writes until an
 * operator restores the checkpoint.
 */
async function recoverFailedWitness(
  witnessCall: Promise<boolean>,
  checkpointStore: AuditCheckpointStore,
  expectedCheckpoint: string | null,
  pendingCheckpoint: string
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const backstop = new Promise<false>((resolve) => {
    timer = setTimeout(
      () => resolve(false),
      AUDIT_LEDGER_REDIS_TIMEOUT_MS * WITNESS_SETTLE_BACKSTOP_FACTOR
    );
  });
  const witnessSettled = await Promise.race([
    witnessCall.then(
      () => true,
      () => true
    ),
    backstop,
  ]).finally(() => clearTimeout(timer));
  if (!witnessSettled) {
    getLogger().error(
      { event: "audit_ledger_witness_unsettled", pendingCheckpoint },
      "Audit-ledger pending witness did not settle, so it was not restored; if it lands, audit writes stay locked until an operator restores the checkpoint"
    );
    return;
  }
  const restored = await restorePendingWitness(
    checkpointStore,
    expectedCheckpoint,
    pendingCheckpoint
  ).catch((restoreError: unknown) => {
    getLogger().error({ error: restoreError }, "Audit-ledger witness restore failed");
    return false;
  });
  if (!restored) {
    getLogger().error(
      { event: "audit_ledger_witness_restore_failed", pendingCheckpoint },
      "Audit-ledger pending witness was not restored after a failed witness write; audit writes are locked until an operator restores the checkpoint"
    );
  }
}

interface AuditLedgerCheckpoint {
  sequence: number;
  headHash: string;
}

interface PendingAuditLedgerCheckpoint {
  previous: AuditLedgerCheckpoint | null;
  next: AuditLedgerCheckpoint;
}

interface AuditLedgerHead {
  ledger_sequence: number;
  previous_entry_hash: string | null;
  entry_hash: string;
  entry_hash_valid: boolean;
  anchor_matches: boolean;
}

function serializeCheckpoint(checkpoint: AuditLedgerCheckpoint): string {
  return JSON.stringify(checkpoint);
}

function parseCheckpoint(value: string | null): AuditLedgerCheckpoint {
  if (value === null) return { sequence: 0, headHash: "" };
  try {
    const parsed = JSON.parse(value) as Partial<AuditLedgerCheckpoint>;
    if (
      !("pending" in parsed) &&
      Number.isSafeInteger(parsed.sequence) &&
      Number(parsed.sequence) > 0 &&
      typeof parsed.headHash === "string" &&
      /^[0-9a-f]{64}$/.test(parsed.headHash)
    ) {
      return { sequence: Number(parsed.sequence), headHash: parsed.headHash };
    }
  } catch {
    // Invalid external state is represented by an impossible sequence below.
  }
  return { sequence: -1, headHash: "" };
}

function isValidCheckpoint(value: unknown): value is AuditLedgerCheckpoint {
  if (!value || typeof value !== "object") return false;
  const checkpoint = value as Partial<AuditLedgerCheckpoint>;
  return (
    Number.isSafeInteger(checkpoint.sequence) &&
    Number(checkpoint.sequence) > 0 &&
    typeof checkpoint.headHash === "string" &&
    /^[0-9a-f]{64}$/.test(checkpoint.headHash)
  );
}

function parsePendingCheckpoint(value: string | null): PendingAuditLedgerCheckpoint | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as {
      pending?: unknown;
      previous?: unknown;
      next?: unknown;
    };
    if (
      parsed.pending === true &&
      (parsed.previous === null || isValidCheckpoint(parsed.previous)) &&
      isValidCheckpoint(parsed.next) &&
      parsed.next.sequence === (parsed.previous?.sequence ?? 0) + 1
    ) {
      return { previous: parsed.previous, next: parsed.next };
    }
  } catch {
    // Malformed pending state remains fail-closed.
  }
  return null;
}

function serializePendingCheckpoint(
  previousCheckpoint: string | null,
  nextCheckpoint: string
): string {
  return JSON.stringify({
    pending: true,
    previous: previousCheckpoint ? JSON.parse(previousCheckpoint) : null,
    next: JSON.parse(nextCheckpoint),
  });
}

function checkpointForHead(head: AuditLedgerHead | null): string | null {
  return head
    ? serializeCheckpoint({ sequence: head.ledger_sequence, headHash: head.entry_hash })
    : null;
}

function assertValidCurrentHead(head: AuditLedgerHead | null): void {
  if (!head) return;
  const previousHashValid =
    head.ledger_sequence === 1
      ? head.previous_entry_hash === null
      : typeof head.previous_entry_hash === "string" &&
        /^[0-9a-f]{64}$/.test(head.previous_entry_hash);
  if (
    !Number.isSafeInteger(head.ledger_sequence) ||
    head.ledger_sequence < 1 ||
    !/^[0-9a-f]{64}$/.test(head.entry_hash) ||
    !previousHashValid ||
    !head.entry_hash_valid ||
    !head.anchor_matches
  ) {
    throw new Error("Current audit-ledger head failed seal or anchor validation");
  }
}

async function reconcileExternalCheckpoint(
  head: AuditLedgerHead | null,
  checkpointStore: AuditCheckpointStore
): Promise<string | null> {
  assertValidCurrentHead(head);
  const expectedCheckpoint = checkpointForHead(head);
  const externalCheckpoint = await checkpointStore.get(AUDIT_LEDGER_CHECKPOINT_KEY);
  if (externalCheckpoint === expectedCheckpoint) return expectedCheckpoint;

  // A pending witness whose `next` value is the current, valid PostgreSQL
  // head proves that PostgreSQL committed and only the post-commit promotion
  // was interrupted. Finalizing that exact CAS is safe. We deliberately do
  // not roll a stale pending witness back when PostgreSQL matches `previous`:
  // that state is indistinguishable from privileged committed-tail deletion
  // and remains locked for operator investigation. The originating writer
  // may restore its exact witness only while PostgreSQL positively confirms
  // that same transaction rolled back and the session lock is still held.
  const pending = parsePendingCheckpoint(externalCheckpoint);
  const predecessorMatches =
    pending !== null &&
    head !== null &&
    (pending.previous === null
      ? head.ledger_sequence === 1 && head.previous_entry_hash === null
      : pending.previous.sequence === head.ledger_sequence - 1 &&
        pending.previous.headHash === head.previous_entry_hash);
  if (pending && predecessorMatches && serializeCheckpoint(pending.next) === expectedCheckpoint) {
    const finalized = await checkpointStore.compareAndSet(
      AUDIT_LEDGER_CHECKPOINT_KEY,
      externalCheckpoint,
      expectedCheckpoint
    );
    if (finalized) return expectedCheckpoint;
    if ((await checkpointStore.get(AUDIT_LEDGER_CHECKPOINT_KEY)) === expectedCheckpoint) {
      return expectedCheckpoint;
    }
  }

  if (externalCheckpoint === null && expectedCheckpoint !== null) {
    const seeded = await checkpointStore.compareAndSet(
      AUDIT_LEDGER_CHECKPOINT_KEY,
      null,
      expectedCheckpoint
    );
    if (seeded) {
      getLogger().warn(
        { event: "audit_checkpoint_bootstrapped", sequence: head?.ledger_sequence },
        "External audit-ledger checkpoint was absent; bootstrapped from the verified database head"
      );
      return expectedCheckpoint;
    }
    if ((await checkpointStore.get(AUDIT_LEDGER_CHECKPOINT_KEY)) === expectedCheckpoint) {
      return expectedCheckpoint;
    }
  }

  throw new Error("External audit-ledger checkpoint diverged; writes are locked");
}

/**
 * Puts the predecessor checkpoint back in place of this writer's pending
 * witness. True when the checkpoint now holds the predecessor, whether this
 * call restored it or the witness never landed. Only safe while the writer
 * holds the audit lock and its transaction cannot commit.
 */
async function restorePendingWitness(
  checkpointStore: AuditCheckpointStore,
  expectedCheckpoint: string | null,
  pendingCheckpoint: string
): Promise<boolean> {
  const restored =
    expectedCheckpoint === null
      ? await checkpointStore.compareAndDelete(AUDIT_LEDGER_CHECKPOINT_KEY, pendingCheckpoint)
      : await checkpointStore.compareAndSet(
          AUDIT_LEDGER_CHECKPOINT_KEY,
          pendingCheckpoint,
          expectedCheckpoint
        );
  return (
    restored || (await checkpointStore.get(AUDIT_LEDGER_CHECKPOINT_KEY)) === expectedCheckpoint
  );
}

/**
 * A security-sensitive action must never look successful when its audit record
 * was not persisted. Callers receive this error instead of silently continuing.
 */
export class AuditPersistenceError extends Error {
  constructor(options: { cause?: unknown } = {}) {
    super("Required audit record could not be persisted", options);
    this.name = "AuditPersistenceError";
  }
}

/**
 * An identity value fit to show a human, or null.
 *
 * A misconfigured Clerk token customization passes unknown shortcodes through unsubstituted, so
 * a user row can hold a literal `{{...}}` placeholder where its email or name belongs.
 * Printed verbatim it reads as a rendering bug rather than the data problem it is, so it
 * is treated as absent and the generic actor label stands in instead.
 *
 * Deliberately not an email-shape check: `name` is free-form, and the fault being guarded
 * against is the unsubstituted placeholder, whichever field it landed in.
 */
function displayableIdentity(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || /\{\{.*\}\}/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * How a user actor is named in an audit feed.
 *
 * Two failures are deliberately not collapsed into one label. A user with nothing
 * recorded is ordinary; a user whose recorded identity is unusable means the stored data
 * is broken. Labelling both "Team member" makes corruption read as normal and removes the
 * only signal an operator would have — which is how this went unnoticed until a
 * placeholder happened to be visible on screen.
 */
function resolveUserActorLabel(name: string | null, email: string | null): string {
  const displayable = displayableIdentity(name) ?? displayableIdentity(email);
  if (displayable) {
    return displayable;
  }

  const somethingWasRecorded = Boolean(name?.trim()) || Boolean(email?.trim());
  return somethingWasRecorded ? "Unknown user" : "Team member";
}

/** Who an audit record attributes its event to. */
interface AuditActor {
  organizationId: string | null;
  userId: string | null;
  apiKeyId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

/** Longest a row-lock wait inside audited work may hold the ledger lock. */
const AUDITED_WORK_LOCK_TIMEOUT = "5s";

/** The identity every ledger read and write runs under. */
const AUDIT_LEDGER_DATABASE_IDENTITY = { kind: "system", component: "audit-ledger" } as const;

/**
 * Resolve the actor from whichever auth context is present. Dashboard requests
 * carry a Clerk/session context (a user), API requests carry an apiKey
 * context; earlier this only read `apiKey`, so dashboard-driven events were
 * written with a null organization_id/user_id and became invisible to
 * org-scoped queries.
 */
function requestActor(c: Context<{ Bindings: Env }>, entry: AuditLogEntry): AuditActor {
  const auth = c.get("apiKey");
  const clerk = c.get("clerk");
  const anonymous = entry.anonymousRequester === true;
  return {
    organizationId: entry.organizationId || auth?.organizationId || clerk?.organizationId || null,
    userId: entry.userId || clerk?.userId || null,
    apiKeyId: entry.apiKeyId || auth?.id || null,
    ipAddress: anonymous ? truncateClientIp(getClientIp(c)) : getClientIp(c),
    userAgent: anonymous ? null : c.req.header("user-agent") || null,
    requestId: c.get("requestId"),
  };
}

/** The actor of a record written by a job or provider event: who it names, and no request. */
function systemActor(entry: SystemAuditLogEntry): AuditActor {
  return {
    organizationId: entry.organizationId ?? null,
    userId: entry.userId ?? null,
    apiKeyId: entry.apiKeyId ?? null,
    ipAddress: null,
    userAgent: null,
    requestId: entry.requestId ?? null,
  };
}

/**
 * Runs audited work inside the ledger's transaction under the caller's own
 * identity, then hands the transaction back to the ledger for its record.
 */
async function runAuditedWork<T, E extends AuditLogEntry>(
  tx: DatabaseExecutor,
  identity: Exclude<DatabaseIdentity, { kind: "operator" | "none" }>,
  work: (tx: DatabaseClient) => Promise<{ entry: E | null; result: T }>
): Promise<{ entry: E | null; result: T }> {
  // The ledger reads span every organization, so its transaction opens
  // under the system identity; the work itself runs as the caller.
  await stampTransactionIdentity(tx, identity);
  // The work runs while the global ledger lock is held: a row-lock wait
  // inside it must fail rather than stall every audit write.
  await tx.execute(`SET LOCAL lock_timeout = '${AUDITED_WORK_LOCK_TIMEOUT}'`);
  // Inside the work the ambient identity is the caller's too, so a query
  // that reaches past `tx` (a stray `getDb()`) still runs under row-level
  // security rather than the ledger's system grant.
  const runWork = () => work(asTransactionalClient(tx));
  const done = await (identity.kind === "tenant"
    ? runWithTenantDatabaseIdentity(identity, runWork)
    : runWithSystemDatabaseIdentity(identity.component, runWork));
  await tx.execute("SET LOCAL lock_timeout TO DEFAULT");
  await stampTransactionIdentity(tx, AUDIT_LEDGER_DATABASE_IDENTITY);
  return done;
}

/** Switch an open transaction to `identity` for the statements that follow. */
async function stampTransactionIdentity(
  tx: DatabaseExecutor,
  identity: DatabaseIdentity
): Promise<void> {
  for (const statement of databaseIdentityConfigStatements(identity)) {
    await tx.execute(statement);
  }
}

export type CriticalOutcome = Partial<
  Pick<AuditLogEntry, "action" | "resourceType" | "resourceId" | "metadata" | "status">
>;

/**
 * The outcome record that resolves a critical intent. `completeCritical`
 * appends it on its own; a caller whose outcome must commit with the state
 * write it describes returns it from `logWithin` or `logSystemWithin` work.
 */
export function criticalOutcomeEntry(
  intent: AuditIntent,
  outcome: CriticalOutcome = {}
): AuditLogEntry {
  return {
    ...intent.entry,
    ...outcome,
    metadata: {
      ...intent.entry.metadata,
      ...outcome.metadata,
      auditPhase: "outcome",
      auditIntentId: intent.id,
    },
    status: outcome.status ?? "success",
  };
}

/** Refuses an intent filed under an organization other than the authenticated caller's. */
function assertIntentOrganization(c: Context<{ Bindings: Env }>, entry: AuditLogEntry): void {
  const auth = getOptionalAuth(c);
  if (
    auth !== null &&
    entry.organizationId !== undefined &&
    entry.organizationId !== auth.organizationId
  ) {
    throw forbidden("Audit intent names an organization other than the caller's");
  }
}

/** The ledger record that admits the critical operation `entry` describes under `intentId`. */
function criticalIntentRecord(entry: AuditLogEntry, intentId: string): AuditLogEntry {
  return {
    anonymousRequester: entry.anonymousRequester,
    organizationId: entry.organizationId,
    action: "maintenance",
    resourceType: "audit_ledger",
    resourceId: intentId,
    metadata: {
      auditPhase: "intent",
      target: {
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId ?? null,
        metadata: entry.metadata ? scrubAuditMetadata(entry.metadata) : null,
      },
    },
    status: "success",
  };
}

export class AuditService {
  constructor(
    private db: DatabaseClient,
    private checkpointStore?: KVStore
  ) {}

  async log(c: Context<{ Bindings: Env }>, entry: AuditLogEntry): Promise<void> {
    await this.persist(
      async () => ({ entry, result: undefined }),
      (resolvedEntry) => requestActor(c, resolvedEntry),
      this.checkpointStore ??
        createAuditLedgerCheckpointStore(c.env, AUDIT_LEDGER_REDIS_TIMEOUT_MS),
      { tolerateCheckpointAdvanceFailure: false }
    );
  }

  /**
   * For grants of authority (create, rotate, update a key): a grant must not
   * commit unaudited, so it fails closed with the ledger. A reduction of
   * authority (revoke, organization deletion) commits first and logs its
   * record best-effort instead, so it never waits on the ledger or Redis.
   *
   * Run `work` and append its audit record in one database transaction: the
   * ledger's serialized writer opens the transaction, `work` runs in it under
   * the request's own database identity, and the record it returns is sealed
   * into the hash chain before the single COMMIT. A failed audit write rolls
   * the work back with it, so a mutation never commits unaudited and a caller
   * never returns what an unaudited mutation produced (a key secret above all).
   *
   * Work runs while the ledger's writer lock is held, so it must be short and
   * touch only the database; no provider or network call belongs in it.
   *
   * Once the transaction commits, the work and its record are durable
   * together. Advancing the external checkpoint is post-commit: if that fails,
   * the ledger is left locked for operators exactly as a failed `log` leaves
   * it, but the committed work is returned rather than reported as a failure.
   */
  async logWithin<T>(
    c: Context<{ Bindings: Env }>,
    work: (tx: DatabaseClient) => Promise<{ entry: AuditLogEntry | null; result: T }>
  ): Promise<T> {
    const requestIdentity = currentDatabaseIdentity();
    if (!requestIdentity || requestIdentity.kind === "none") {
      throw new AuditPersistenceError({
        cause: new Error("Audited work requires a database identity to run under"),
      });
    }
    // Requests run as a tenant or a registered system workload; the operator
    // identity belongs to the break-glass path alone and is never audited here.
    if (requestIdentity.kind === "operator") {
      throw new AuditPersistenceError({
        cause: new Error("Audited work cannot run under the operator identity"),
      });
    }
    return this.persist(
      (tx) => runAuditedWork(tx, requestIdentity, work),
      (resolvedEntry) => requestActor(c, resolvedEntry),
      this.checkpointStore ??
        createAuditLedgerCheckpointStore(c.env, AUDIT_LEDGER_REDIS_TIMEOUT_MS),
      { tolerateCheckpointAdvanceFailure: true }
    );
  }

  /**
   * `logWithin` for callers without an HTTP context (provider webhooks and
   * jobs): `work` runs under the caller's system database identity, and it
   * and its record commit together or not at all.
   */
  async logSystemWithin<T>(
    work: (tx: DatabaseClient) => Promise<{ entry: SystemAuditLogEntry | null; result: T }>
  ): Promise<T> {
    if (!this.checkpointStore) {
      throw new AuditPersistenceError({
        cause: new Error("System audit writers require the external checkpoint store"),
      });
    }
    const systemIdentity = currentDatabaseIdentity();
    if (systemIdentity?.kind !== "system") {
      throw new AuditPersistenceError({
        cause: new Error("System audited work requires a system database identity"),
      });
    }
    return this.persist(
      (tx) => runAuditedWork(tx, systemIdentity, work),
      systemActor,
      this.checkpointStore,
      { tolerateCheckpointAdvanceFailure: true }
    );
  }

  /**
   * Persist an event from a scheduled job or other caller without an HTTP
   * context. It intentionally shares the exact same fail-closed write path as
   * request audit events.
   */
  async logSystem(entry: SystemAuditLogEntry): Promise<void> {
    if (!this.checkpointStore) {
      throw new AuditPersistenceError({
        cause: new Error("System audit writers require the external checkpoint store"),
      });
    }
    const checkpointStore = this.checkpointStore;
    await this.persist(async () => ({ entry, result: undefined }), systemActor, checkpointStore, {
      tolerateCheckpointAdvanceFailure: false,
    });
  }

  /**
   * Admit an irreversible operation only after its intent is durable.
   *
   * If this write fails, the caller must not invoke the provider/KMS/on-chain
   * side effect. If the later outcome write fails, the immutable unresolved
   * intent remains visible to verification and reconciliation instead of
   * turning an already-completed operation into a misleading 500 response.
   *
   * The intent row carries the entry's organization, so an unauthenticated
   * caller (the public `/pay` route) still files it under its tenant. An
   * authenticated request's organization wins: an entry naming a different one
   * is refused before anything is written.
   *
   * @param c - The request context, for the actor and the authenticated organization.
   * @param entry - The operation the intent admits; its outcome is appended against it.
   * @param options.intentId - A caller-derived id, for an outcome a job appends later
   *   without the request's intent in hand (a batch chunk's chain verdict).
   * @returns The durable intent `completeCritical` resolves.
   * @throws AppError `FORBIDDEN` when the entry names an organization other than the
   *   authenticated caller's.
   */
  async beginCritical(
    c: Context<{ Bindings: Env }>,
    entry: AuditLogEntry,
    options: { intentId?: string } = {}
  ): Promise<AuditIntent> {
    assertIntentOrganization(c, entry);
    const intentId = options.intentId ?? `aint_${crypto.randomUUID()}`;
    await this.log(c, criticalIntentRecord(entry, intentId));
    return { id: intentId, entry };
  }

  /**
   * `beginCritical` whose intent commits in one transaction with `link`, the
   * write that records the intent where a later job finds it to close it
   * (`logWithin` rules apply to `link`). The intent and its link are durable
   * together or not at all, so no crash between them strands an intent.
   *
   * @param c - The request context, for the actor and the authenticated organization.
   * @param entry - The operation the intent admits.
   * @param link - Records the intent id; false when there was nothing to record it on.
   * @returns The durable intent, or null when `link` returned false and nothing was written.
   * @throws AppError `FORBIDDEN` when the entry names an organization other than the
   *   authenticated caller's.
   */
  async beginCriticalWithin(
    c: Context<{ Bindings: Env }>,
    entry: AuditLogEntry,
    link: (tx: DatabaseClient, intentId: string) => Promise<boolean>
  ): Promise<AuditIntent | null> {
    assertIntentOrganization(c, entry);
    const intentId = `aint_${crypto.randomUUID()}`;
    const linked = await this.logWithin(c, async (tx) => {
      const recorded = await link(tx, intentId);
      return { entry: recorded ? criticalIntentRecord(entry, intentId) : null, result: recorded };
    });
    return linked ? { id: intentId, entry } : null;
  }

  /**
   * `beginCritical` for callers without an HTTP context (webhook- or
   * job-driven effects). Shares the fail-closed system write path, so a
   * refused intent aborts the effect it would have admitted.
   */
  async beginCriticalSystem(entry: SystemAuditLogEntry): Promise<AuditIntent> {
    const intentId = `aint_${crypto.randomUUID()}`;
    await this.logSystem({
      organizationId: entry.organizationId,
      requestId: entry.requestId,
      action: "maintenance",
      resourceType: "audit_ledger",
      resourceId: intentId,
      metadata: {
        auditPhase: "intent",
        target: {
          action: entry.action,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId ?? null,
          metadata: entry.metadata ? scrubAuditMetadata(entry.metadata) : null,
        },
      },
      status: "success",
    });
    return { id: intentId, entry };
  }

  /**
   * `completeCritical` for system callers: best-effort like its request-path
   * twin — the durable intent, not the outcome write, is the guarantee.
   */
  async completeCriticalSystem(
    intent: AuditIntent,
    outcome: Partial<
      Pick<AuditLogEntry, "action" | "resourceType" | "resourceId" | "metadata" | "status">
    > = {}
  ): Promise<boolean> {
    try {
      await this.logSystem(criticalOutcomeEntry(intent, outcome));
      return true;
    } catch (error) {
      getLogger().error(
        {
          event: "audit_critical_outcome_persistence_failed",
          auditIntentId: intent.id,
          targetAction: intent.entry.action,
          targetResourceType: intent.entry.resourceType,
          targetResourceId: intent.entry.resourceId ?? null,
          error,
        },
        "Critical operation outcome was not persisted; durable audit intent requires reconciliation"
      );
      return false;
    }
  }

  /**
   * Append the outcome for a previously admitted critical operation.
   *
   * A failed outcome insert is deliberately not rethrown: the provider action
   * may already be irreversible. The durable intent prevents silent omission,
   * while this structured error and the unresolved-intent verification gate
   * page operators for reconciliation.
   */
  async completeCritical(
    c: Context<{ Bindings: Env }>,
    intent: AuditIntent,
    outcome: Partial<
      Pick<AuditLogEntry, "action" | "resourceType" | "resourceId" | "metadata" | "status">
    > = {}
  ): Promise<boolean> {
    try {
      await this.log(c, criticalOutcomeEntry(intent, outcome));
      return true;
    } catch (error) {
      getLogger().error(
        {
          event: "audit_critical_outcome_persistence_failed",
          auditIntentId: intent.id,
          targetAction: intent.entry.action,
          targetResourceType: intent.entry.resourceType,
          targetResourceId: intent.entry.resourceId ?? null,
          error,
        },
        "Critical operation outcome was not persisted; durable audit intent requires reconciliation"
      );
      return false;
    }
  }

  /**
   * Read the durable outcome for a resource whose ordinary state write may
   * have failed after an irreversible effect. Callers use this immutable
   * evidence to repair idempotent replays without repeating the effect.
   */
  async findCriticalOutcome(options: {
    organizationId: string;
    action: AuditAction;
    resourceType: ResourceType;
    resourceId: string;
  }): Promise<CriticalAuditOutcome | null> {
    const row = await this.db
      .prepare(
        `SELECT status, metadata
         FROM audit_logs
         WHERE organization_id = ?
           AND action = ?
           AND resource_type = ?
           AND resource_id = ?
           AND CASE
             WHEN metadata IS NOT NULL AND pg_input_is_valid(metadata, 'jsonb')
             THEN metadata::jsonb ->> 'auditPhase' = 'outcome'
             ELSE false
           END
         ORDER BY ledger_sequence DESC
         LIMIT 1`
      )
      .bind(options.organizationId, options.action, options.resourceType, options.resourceId)
      .first<{ status: "success" | "failure"; metadata: string }>();
    if (!row) return null;
    const metadata = parseOptionalPostgresJson<Record<string, unknown>>(row.metadata);
    return metadata ? { status: row.status, metadata } : null;
  }

  /** Verify every immutable link and return the current externally anchorable head. */
  async verifyIntegrity(): Promise<AuditLedgerIntegrity> {
    if (!this.checkpointStore) {
      throw new AuditPersistenceError({
        cause: new Error("Integrity verification requires the external checkpoint store"),
      });
    }
    const externalCheckpoint = await this.checkpointStore.get(AUDIT_LEDGER_CHECKPOINT_KEY);
    const parsedCheckpoint = parseCheckpoint(externalCheckpoint);
    const result = await this.db
      .prepare(
        `SELECT valid, checked_entries, first_invalid_sequence,
                encode(head_hash, 'hex') AS head_hash,
                unresolved_critical_intents
         FROM sdp_verify_audit_ledger(?, NULLIF(?, ''))`
      )
      .bind(parsedCheckpoint.sequence, parsedCheckpoint.headHash)
      .first<{
        valid: boolean;
        checked_entries: number;
        first_invalid_sequence: number | null;
        head_hash: string | null;
        unresolved_critical_intents: number;
      }>();

    if (!result) {
      throw new AuditPersistenceError();
    }

    const expectedCheckpoint =
      result.checked_entries === 0 || result.head_hash === null
        ? null
        : serializeCheckpoint({
            sequence: result.checked_entries,
            headHash: result.head_hash,
          });
    const externalCheckpointMatches = externalCheckpoint === expectedCheckpoint;

    return {
      valid: result.valid && externalCheckpointMatches,
      checkedEntries: result.checked_entries,
      firstInvalidSequence: result.first_invalid_sequence,
      headHash: result.head_hash,
      unresolvedCriticalIntents: result.unresolved_critical_intents,
      externalCheckpointMatches,
    };
  }

  private async persist<T, E extends AuditLogEntry = AuditLogEntry>(
    prepare: (tx: DatabaseExecutor) => Promise<{ entry: E | null; result: T }>,
    resolveActor: (entry: E) => AuditActor,
    checkpointStore: KVStore,
    options: { tolerateCheckpointAdvanceFailure: boolean }
  ): Promise<T> {
    // The ledger is platform infrastructure: the hash chain's head and anchor
    // reads span every organization, so they run under the system identity
    // regardless of which tenant's request is being audited. The row itself
    // still records the tenant attribution in its columns.
    return runWithSystemDatabaseIdentity(AUDIT_LEDGER_DATABASE_IDENTITY.component, () =>
      this.persistAsLedger(prepare, resolveActor, checkpointStore, options)
    );
  }

  private async persistAsLedger<T, E extends AuditLogEntry = AuditLogEntry>(
    prepare: (tx: DatabaseExecutor) => Promise<{ entry: E | null; result: T }>,
    resolveActor: (entry: E) => AuditActor,
    unboundedCheckpointStore: KVStore,
    options: { tolerateCheckpointAdvanceFailure: boolean }
  ): Promise<T> {
    const checkpointStore = boundedAuditCheckpointStore(unboundedCheckpointStore);
    // Set inside the transaction callbacks; held in objects because control-
    // flow analysis does not follow assignments made in a callback.
    const progress: {
      committed: boolean;
      work: { value: T } | null;
      workError: { error: unknown } | null;
    } = { committed: false, work: null, workError: null };
    try {
      const lockedTransactionWithPostCommit = this.db.lockedTransactionWithPostCommit?.bind(
        this.db
      );
      if (!lockedTransactionWithPostCommit) {
        throw new Error("Database client cannot serialize post-commit audit checkpoints");
      }

      const { result } = await lockedTransactionWithPostCommit(
        AUDIT_LEDGER_SESSION_LOCK_KEY,
        async (tx) => {
          // This transaction awaits Redis (the checkpoint reads and CAS) while
          // it is open. If the pool's idle-in-transaction timeout killed the
          // session there, COMMIT and ROLLBACK would both fail, the rollback
          // restore would be skipped, and the pending witness would lock
          // every later audit write. Lifted for this transaction only.
          await tx.execute("SET LOCAL idle_in_transaction_session_timeout = 0");
          let prepared: { entry: E | null; result: T };
          try {
            prepared = await prepare(tx);
          } catch (error) {
            // The work's own refusal (a 404, a 409) is not an audit failure.
            progress.workError = { error };
            throw error;
          }
          const { entry, result } = prepared;
          progress.work = { value: result };
          if (entry === null) {
            // The work changed nothing worth recording (an idempotent no-op).
            return { checkpoint: null, result };
          }
          const actor = resolveActor(entry);
          const id = `aud_${crypto.randomUUID()}`;
          // The scrubbing boundary for the ledger. Applied before the row is
          // hashed, so what the chain commits to is exactly what a reviewer can
          // read back. Emails are masked rather than dropped: an invitation
          // event whose subject is unnamed is not an audit trail. Everything
          // else identifying — names, phone, date of birth, street, bank
          // instrument, whole identity blobs — goes. `ip_address` and
          // `user_agent` are unaffected: they are dedicated columns and part of
          // the security record, not caller-supplied metadata (an anonymous
          // caller's are already coarsened in requestActor).
          const metadata = entry.metadata ? scrubAuditMetadata(entry.metadata) : null;
          const currentHead = await tx.queryOne<AuditLedgerHead>(
            `SELECT ledger.ledger_sequence,
                    encode(ledger.previous_entry_hash, 'hex') AS previous_entry_hash,
                    encode(ledger.entry_hash, 'hex') AS entry_hash,
                    ledger.entry_hash = sdp_audit_log_hash(
                      ledger.ledger_sequence,
                      ledger.id,
                      ledger.organization_id,
                      ledger.user_id,
                      ledger.api_key_id,
                      ledger.action,
                      ledger.resource_type,
                      ledger.resource_id,
                      ledger.metadata,
                      ledger.ip_address,
                      ledger.user_agent,
                      ledger.request_id,
                      ledger.status,
                      ledger.created_at,
                      ledger.previous_entry_hash
                    ) AS entry_hash_valid,
                    anchor.entry_hash = ledger.entry_hash AS anchor_matches
             FROM audit_logs AS ledger
             LEFT JOIN audit_ledger_anchors AS anchor
               ON anchor.ledger_sequence = ledger.ledger_sequence
             ORDER BY ledger.ledger_sequence DESC
             LIMIT 1`
          );
          const expectedCheckpoint = await reconcileExternalCheckpoint(
            currentHead,
            checkpointStore
          );

          const inserted = await tx.queryOne<{
            ledger_sequence: number;
            previous_entry_hash: string | null;
            entry_hash: string;
          }>(
            `INSERT INTO audit_logs (
               id, organization_id, user_id, api_key_id, action, resource_type,
               resource_id, metadata, ip_address, user_agent, request_id, status, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, sdp_iso_now())
             RETURNING ledger_sequence,
                       encode(previous_entry_hash, 'hex') AS previous_entry_hash,
                       encode(entry_hash, 'hex') AS entry_hash`,
            [
              id,
              actor.organizationId,
              actor.userId,
              actor.apiKeyId,
              entry.action,
              entry.resourceType,
              entry.resourceId || null,
              metadata ? JSON.stringify(metadata) : null,
              actor.ipAddress,
              actor.userAgent,
              actor.requestId,
              entry.status || "success",
            ]
          );

          if (!inserted) {
            throw new Error("Audit insert returned no sealed row");
          }

          const insertedPreviousCheckpoint =
            inserted.ledger_sequence === 1
              ? null
              : serializeCheckpoint({
                  sequence: inserted.ledger_sequence - 1,
                  headHash: inserted.previous_entry_hash ?? "",
                });
          if (insertedPreviousCheckpoint !== expectedCheckpoint) {
            throw new Error("Audit-ledger head changed outside the serialized writer");
          }

          const nextCheckpoint = serializeCheckpoint({
            sequence: inserted.ledger_sequence,
            headHash: inserted.entry_hash,
          });
          const pendingCheckpoint = serializePendingCheckpoint(expectedCheckpoint, nextCheckpoint);
          // Publish the next sealed head before PostgreSQL commits. A verifier
          // that races the commit sees an explicit pending witness and fails
          // closed; deleting the committed tail can no longer restore agreement
          // with the predecessor checkpoint. A confirmed rollback restores this
          // exact witness while the session lock remains held; an ambiguous crash
          // or lost commit outcome remains locked for operator investigation.
          // Sent unbounded so the recovery can wait for this exact call.
          const witnessCall = unboundedCheckpointStore.compareAndSet(
            AUDIT_LEDGER_CHECKPOINT_KEY,
            expectedCheckpoint,
            pendingCheckpoint
          );
          let witnessed: boolean;
          try {
            witnessed = await withAuditRedisTimeout(witnessCall);
          } catch (witnessError) {
            await recoverFailedWitness(
              witnessCall,
              checkpointStore,
              expectedCheckpoint,
              pendingCheckpoint
            );
            throw witnessError;
          }
          if (!witnessed) {
            throw new Error("External audit-ledger pending witness was not established");
          }

          return { checkpoint: { expectedCheckpoint, pendingCheckpoint, nextCheckpoint }, result };
        },
        async ({ checkpoint }) => {
          progress.committed = true;
          if (checkpoint === null) return;
          const { pendingCheckpoint, nextCheckpoint } = checkpoint;
          const advanced = await checkpointStore.compareAndSet(
            AUDIT_LEDGER_CHECKPOINT_KEY,
            pendingCheckpoint,
            nextCheckpoint
          );
          if (!advanced) {
            throw new Error(
              "External audit-ledger checkpoint did not advance after commit; writes are locked"
            );
          }
        },
        async ({ checkpoint }) => {
          if (checkpoint === null) return;
          const { expectedCheckpoint, pendingCheckpoint } = checkpoint;
          if (
            !(await restorePendingWitness(checkpointStore, expectedCheckpoint, pendingCheckpoint))
          ) {
            throw new Error(
              "External audit-ledger pending witness was not restored after rollback; writes are locked"
            );
          }
        }
      );
      return result;
    } catch (err) {
      if (progress.workError && progress.workError.error === err) {
        throw err;
      }
      if (progress.committed && options.tolerateCheckpointAdvanceFailure && progress.work) {
        // The work and its record committed together; only the external
        // checkpoint lags, which locks later ledger writes for operators.
        getLogger().error(
          { event: "sdp_audit_checkpoint_advance_failed", error: err },
          "Audited work committed but the external audit checkpoint did not advance"
        );
        return progress.work.value;
      }
      getLogger().error({ error: err }, "Failed to write audit log");
      throw err instanceof AuditPersistenceError ? err : new AuditPersistenceError({ cause: err });
    }
  }

  async getForOrganization(
    organizationId: string,
    options: {
      limit?: number;
      offset?: number;
      action?: AuditAction;
      resourceType?: ResourceType;
      startDate?: string;
      endDate?: string;
    } = {}
  ) {
    const { limit = 50, offset = 0, action, resourceType, startDate, endDate } = options;

    let query = `
      SELECT id, organization_id, user_id, api_key_id, action, resource_type,
             resource_id, metadata, ip_address, request_id, status, created_at
      FROM audit_logs
      WHERE organization_id = ?
    `;
    const params: (string | number)[] = [organizationId];

    if (action) {
      query += " AND action = ?";
      params.push(action);
    }

    if (resourceType) {
      query += " AND resource_type = ?";
      params.push(resourceType);
    }

    if (startDate) {
      query += " AND created_at >= ?";
      params.push(startDate);
    }

    if (endDate) {
      query += " AND created_at <= ?";
      params.push(endDate);
    }

    query +=
      " ORDER BY sdp_parse_timestamp(created_at) DESC, ledger_sequence DESC LIMIT ? OFFSET ?";
    params.push(limit, offset);

    const results = await this.db
      .prepare(query)
      .bind(...params)
      .all();

    return results.results.map((row) => ({
      id: row.id as string,
      organizationId: row.organization_id as string,
      userId: row.user_id as string | null,
      apiKeyId: row.api_key_id as string | null,
      action: row.action as AuditAction,
      resourceType: row.resource_type as ResourceType,
      resourceId: row.resource_id as string | null,
      metadata: parseOptionalPostgresJson<Record<string, unknown>>(row.metadata),
      ipAddress: row.ip_address as string | null,
      requestId: row.request_id as string | null,
      status: row.status as "success" | "failure",
      createdAt: normalizeStoredTimestamp(row.created_at as string),
    }));
  }

  /**
   * Get count of audit logs for pagination
   */
  async countForOrganization(
    organizationId: string,
    options: {
      action?: AuditAction;
      resourceType?: ResourceType;
    } = {}
  ): Promise<number> {
    const { action, resourceType } = options;

    let query = "SELECT COUNT(*) as count FROM audit_logs WHERE organization_id = ?";
    const params: string[] = [organizationId];

    if (action) {
      query += " AND action = ?";
      params.push(action);
    }

    if (resourceType) {
      query += " AND resource_type = ?";
      params.push(resourceType);
    }

    const result = await this.db
      .prepare(query)
      .bind(...params)
      .first<{ count: number }>();

    return result?.count || 0;
  }

  /**
   * Query audit events for a single asset (issued token). Aggregates every event
   * tied to the token: rows logged directly against the token id, plus child
   * events (transactions, allowlist entries, frozen accounts) which store the
   * owning token id in `metadata.tokenId`. Resolves the actor to a display label.
   */
  async getForAsset(
    organizationId: string,
    tokenId: string,
    options: AssetAuditFilters & { limit?: number; offset?: number } = {}
  ): Promise<AssetAuditRecord[]> {
    const { limit = 50, offset = 0, ...filters } = options;

    // metadata is stored as JSON text. Reading `tokenId` needs a jsonb cast, but a
    // single non-null malformed row would abort the whole org scan (the OR is
    // evaluated per row), so the cast is guarded by pg_input_is_valid (PG16+)
    // inside a CASE — Postgres does not short-circuit AND in a WHERE clause, so a
    // plain `... AND pg_input_is_valid(...) AND (cast)` could still hit the cast.
    let query = `
      SELECT a.id, a.user_id, a.api_key_id, a.action, a.resource_type, a.resource_id,
             a.metadata, a.status, a.created_at,
             ak.name AS api_key_name, u.name AS user_name, u.email AS user_email
      FROM audit_logs a
      LEFT JOIN api_keys ak ON ak.id = a.api_key_id
      LEFT JOIN users u ON u.id = a.user_id
      WHERE a.organization_id = ?
        AND (
          a.resource_id = ?
          OR (
            CASE
              WHEN a.metadata IS NOT NULL AND pg_input_is_valid(a.metadata, 'jsonb')
              THEN (a.metadata::jsonb) ->> 'tokenId' = ?
              ELSE false
            END
          )
        )
    `;
    const params: (string | number)[] = [organizationId, tokenId, tokenId];

    const filter = buildAssetFilterClause(filters);
    query += filter.clause;
    params.push(...filter.params);

    query +=
      " ORDER BY sdp_parse_timestamp(a.created_at) DESC, a.ledger_sequence DESC LIMIT ? OFFSET ?";
    params.push(limit, offset);

    const results = await this.db
      .prepare(query)
      .bind(...params)
      .all();

    return results.results.map((row) => {
      const userId = (row.user_id as string | null) ?? null;
      const apiKeyId = (row.api_key_id as string | null) ?? null;
      const actorType: "user" | "api_key" | "system" = userId
        ? "user"
        : apiKeyId
          ? "api_key"
          : "system";
      const actorLabel = userId
        ? resolveUserActorLabel(row.user_name as string | null, row.user_email as string | null)
        : apiKeyId
          ? (row.api_key_name as string | null) || "API key"
          : "SDP";

      return {
        id: row.id as string,
        action: row.action as AuditAction,
        resourceType: row.resource_type as ResourceType,
        resourceId: (row.resource_id as string | null) ?? null,
        userId,
        apiKeyId,
        actorType,
        actorLabel,
        metadata: parseOptionalPostgresJson<Record<string, unknown>>(row.metadata),
        status: row.status as "success" | "failure",
        createdAt: normalizeStoredTimestamp(row.created_at as string),
      };
    });
  }

  /**
   * Count of audit events for a single asset (for pagination totals).
   */
  async countForAsset(
    organizationId: string,
    tokenId: string,
    options: AssetAuditFilters = {}
  ): Promise<number> {
    let query = `
      SELECT COUNT(*) as count
      FROM audit_logs a
      WHERE a.organization_id = ?
        AND (
          a.resource_id = ?
          OR (
            CASE
              WHEN a.metadata IS NOT NULL AND pg_input_is_valid(a.metadata, 'jsonb')
              THEN (a.metadata::jsonb) ->> 'tokenId' = ?
              ELSE false
            END
          )
        )
    `;
    const params: (string | number)[] = [organizationId, tokenId, tokenId];

    const filter = buildAssetFilterClause(options);
    query += filter.clause;
    params.push(...filter.params);

    const result = await this.db
      .prepare(query)
      .bind(...params)
      .first<{ count: number }>();

    return result?.count || 0;
  }
}

/**
 * Filters for the per-asset activity feed. `actorType` has no stored column —
 * it's derived from which actor id is set, so it maps to id-presence predicates.
 */
export interface AssetAuditFilters {
  action?: AuditAction;
  status?: "success" | "failure";
  actorType?: "user" | "api_key" | "system";
}

/** Build the shared `AND ...` filter clause used by getForAsset/countForAsset. */
function buildAssetFilterClause(filters: AssetAuditFilters): {
  clause: string;
  params: (string | number)[];
} {
  let clause = "";
  const params: (string | number)[] = [];

  if (filters.action) {
    clause += " AND a.action = ?";
    params.push(filters.action);
  }
  if (filters.status) {
    clause += " AND a.status = ?";
    params.push(filters.status);
  }
  // actorType mirrors the actorType derivation in getForAsset: user wins if a
  // user id is set, else api_key, else system (no human/key actor).
  switch (filters.actorType) {
    case "user":
      clause += " AND a.user_id IS NOT NULL";
      break;
    case "api_key":
      clause += " AND a.user_id IS NULL AND a.api_key_id IS NOT NULL";
      break;
    case "system":
      clause += " AND a.user_id IS NULL AND a.api_key_id IS NULL";
      break;
  }

  return { clause, params };
}

/** An audit event scoped to one asset, with the actor resolved to a label. */
export interface AssetAuditRecord {
  id: string;
  action: AuditAction;
  resourceType: ResourceType;
  resourceId: string | null;
  userId: string | null;
  apiKeyId: string | null;
  actorType: "user" | "api_key" | "system";
  actorLabel: string;
  metadata: Record<string, unknown> | null;
  status: "success" | "failure";
  createdAt: string;
}

/** The audit ledger for jobs, provider events and other callers without a request. */
export function createSystemAuditService(env: Env): AuditService {
  return new AuditService(
    getDb(env),
    createAuditLedgerCheckpointStore(env, AUDIT_LEDGER_REDIS_TIMEOUT_MS)
  );
}
