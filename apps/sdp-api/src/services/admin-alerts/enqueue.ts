/**
 * Writes admin alerts (HOO-2299) from the rows that already record each event, so no request or
 * money path carries an alert hook of its own:
 *
 * - Configuration changes from the audit ledger, read after a cursor on `ledger_sequence`. The
 *   ledger writes under one lock until its COMMIT, so sequences become visible in order and a
 *   cursor never skips one still in flight.
 * - Money movement from the payment rows, as one digest per project per window. Batches and
 *   recurring collections write no audit entry, and a digest keeps a busy project to one email
 *   per window. A movement row is dated by its transaction's start, so a window closes
 *   `MONEY_WINDOW_GRACE_MS` after it ends, for transactions still open at its end.
 * - Custody policy refusals in the same windows, after a cursor of their own (so windows a
 *   revision before them closed are still read), from the rows that record them: a transfer failed
 *   with `CUSTODY_POLICY_REFUSED` (a direct payment, or a recurring collection that paused its
 *   schedule), or an operation failed with it. One alert per wallet, flow and UTC day, so a
 *   flow that keeps failing emails once.
 *
 * - The updated Terms of Use, once per organization and version from the moment they are enforced.
 *
 * Each alert is written once per source (`source_key` is unique) with a delivery row per
 * recipient: every active admin who has not turned its topic off (`ADMIN_ALERT_KIND_TOPICS`), in the transaction that moves its cursor; `deliver.ts` sends them after that commits.
 */

import type { AdminAlertAudience } from "@sdp/types/admin-alerts";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { CUSTODY_PROVIDERS } from "@sdp/types/custody";
import { isTermsAcceptanceEnforced, SDP_TERMS } from "@sdp/types/mainnet-access";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@sdp/types/roles";
import { normalizeStoredTimestamp, parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import { type DatabaseExecutor, getDb } from "@/db/client";
import { buildInClause, parsePostgresJson } from "@/db/postgres-utils";
import {
  parseOrganizationEntitlements,
  productionProjectsAllowed,
  sandboxProjectsAllowed,
} from "@/lib/production-entitlement";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import {
  type AdminAlertDetails,
  type AdminAlertKind,
  adminWantsAlert,
  alertProjectSchema,
  type ConfigAlertKind,
  type CustodyPolicyFlow,
  initialDeliveryStatus,
  type MoneyMovementCounts,
} from "./content";

/** Audit entries read per run; a longer backlog drains over the next runs. */
export const AUDIT_ALERT_BATCH = 500;
/** One money digest per project per window: a busy project gets one email a minute at most. */
export const MONEY_WINDOW_MS = 60_000;
/** How long after a window ends its digest is written. */
export const MONEY_WINDOW_GRACE_MS = 30_000;
/** An event older than this when the Worker reaches it emails nobody: it is history, not news. */
export const ADMIN_ALERT_MAX_AGE_MS = 24 * 60 * 60_000;
/**
 * Alerts about a project cover mainnet projects only; devnet is test traffic. Organization-wide
 * changes (members, the allowlist, the entitlement, this setting) have no project and always alert.
 */
const ALERTING_PROJECT_ENVIRONMENT = "production" satisfies SdpEnvironment;

interface AuditRow {
  ledger_sequence: string | number;
  organization_id: string;
  user_id: string | null;
  api_key_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: string | null;
  created_at: string;
}

interface ConfigAlert {
  kind: ConfigAlertKind;
  projectId: string | null;
  /** The member the event is about, named in the email. */
  subjectUserId?: string;
  /**
   * The person a removal or demotion took admin access from. Admin deliveries no longer reach
   * them, so they are emailed too: otherwise an admin could remove another without their knowing.
   */
  affectedUserId?: string;
  subject?: string | null;
  previousRole?: OrganizationRole;
  role?: OrganizationRole;
  enabled?: boolean;
}

const auditMetadataSchema = z
  .object({
    auditPhase: z.string().optional(),
    event: z.string().optional(),
    action: z.string().optional(),
    projectId: z.string().optional(),
    userId: z.string().optional(),
    role: z.enum(ORGANIZATION_ROLES).optional(),
    previousRole: z.enum(ORGANIZATION_ROLES).optional(),
    name: z.string().optional(),
    provider: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
    result: z.string().optional(),
    settings: z
      .object({
        allowedIpAddresses: z.unknown().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

type AuditMetadata = z.infer<typeof auditMetadataSchema>;

/** The audit actions an alert can come from; the rest are never read. */
const ALERTING_AUDIT_ACTIONS = [
  "invite",
  "accept_invite",
  "update",
  "delete",
  "create",
  "check",
  "deactivate",
] as const;

/**
 * An entry's metadata, or null when it is not what its writer is meant to record. That is logged
 * as an error for the entry rather than thrown: the cursor has to move past it, or one bad entry
 * would stop every organization's alerts.
 */
function parseAuditMetadata(row: AuditRow): AuditMetadata | null {
  if (!row.metadata) return {};
  const parsed = auditMetadataSchema.safeParse(parsePostgresJson<unknown>(row.metadata));
  if (parsed.success) return parsed.data;
  getLogger().error(
    {
      event: "sdp_admin_alert_audit_entry_unreadable",
      ledgerSequence: row.ledger_sequence,
      action: row.action,
      resourceType: row.resource_type,
      issues: parsed.error.issues,
    },
    "an audit entry's metadata does not parse, so it raised no admin alert"
  );
  return null;
}

/** An organization update's alerts: the entitlement, or the allowlist it changed. */
function organizationAlerts(metadata: AuditMetadata): ConfigAlert[] {
  if (metadata.event === "production_entitlement_changed") {
    return [{ kind: "mainnet_entitlement_changed", projectId: null, enabled: metadata.enabled }];
  }
  return metadata.settings && "allowedIpAddresses" in metadata.settings
    ? [{ kind: "ip_allowlist_changed", projectId: null }]
    : [];
}

/** The member, when a change took admin access from them (a removal has no new role). */
function lostAdmin(
  previousRole: OrganizationRole | undefined,
  role: OrganizationRole | undefined,
  userId: string | undefined
): string | undefined {
  return previousRole === "admin" && role !== "admin" ? userId : undefined;
}

/**
 * The alerts one audit entry raises; most raise none. An organization update can raise two (an
 * allowlist and the alert-email setting in one request). Entries of critical operations count
 * only as their successful outcome, never as the intent that admitted them; an outcome entry
 * carries its intent's metadata with the outcome's own `event` written over it.
 */
export function configAlertsFromAudit(row: AuditRow): ConfigAlert[] {
  const metadata = parseAuditMetadata(row);
  if (!metadata) return [];
  const projectId = metadata.projectId ?? null;
  const key = `${row.action}:${row.resource_type}`;
  const outcome = metadata.auditPhase === "outcome";
  switch (key) {
    case "invite:invitation":
      return [{ kind: "member_invited", projectId: null, role: metadata.role }];
    case "accept_invite:invitation":
      return [
        {
          kind: "member_joined",
          projectId: null,
          subjectUserId: metadata.userId ?? row.user_id ?? undefined,
          role: metadata.role,
        },
      ];
    case "update:member":
      return metadata.previousRole && metadata.role
        ? [
            {
              kind: "member_role_changed",
              projectId: null,
              subjectUserId: metadata.userId,
              affectedUserId: lostAdmin(metadata.previousRole, metadata.role, metadata.userId),
              previousRole: metadata.previousRole,
              role: metadata.role,
            },
          ]
        : [];
    case "delete:member":
      return [
        {
          kind: "member_removed",
          projectId: null,
          subjectUserId: metadata.userId,
          affectedUserId: lostAdmin(metadata.previousRole, undefined, metadata.userId),
        },
      ];
    case "create:api_key":
      return [{ kind: "api_key_created", projectId, subject: metadata.name ?? row.resource_id }];
    case "update:api_key":
      return metadata.action === "rotate"
        ? [{ kind: "api_key_rotated", projectId, subject: row.resource_id }]
        : [];
    case "delete:api_key":
      return [{ kind: "api_key_revoked", projectId, subject: row.resource_id }];
    case "create:custody_config":
      return [{ kind: "custody_connected", projectId, subject: metadata.provider ?? null }];
    case "check:custody_connection":
      return outcome && metadata.event === "provider_credential_installation_completed"
        ? [{ kind: "custody_connected", projectId, subject: metadata.provider ?? null }]
        : [];
    case "deactivate:custody_connection":
      return outcome && metadata.event === "custody_connection_deactivated"
        ? [{ kind: "custody_disconnected", projectId, subject: metadata.provider ?? null }]
        : [];
    case "create:custody_wallet":
      // An idempotent replay writes a second outcome (`already_recorded`) for the same wallet.
      return outcome && metadata.result === "created"
        ? [{ kind: "custody_wallet_created", projectId, subject: metadata.provider ?? null }]
        : [];
    case "delete:custody_wallet":
      return [{ kind: "custody_wallet_removed", projectId, subject: metadata.provider ?? null }];
    case "update:organization":
      return organizationAlerts(metadata);
    default:
      return [];
  }
}

interface Recipient {
  user_id: string;
  email: string;
  audience: AdminAlertAudience;
}

interface Admin extends Recipient {
  /** The topics this admin turned off for this organization. */
  muted_alert_topics: string[];
}

/** Every active admin of the organization, with the topics each turned off. */
async function organizationAdmins(db: DatabaseExecutor, organizationId: string) {
  return db.queryMany<Admin>(
    `SELECT u.id AS user_id, u.email, 'admin' AS audience, om.muted_alert_topics
       FROM organization_members om
       JOIN users u ON u.id = om.user_id
      WHERE om.organization_id = ? AND om.role = 'admin' AND om.status = 'active'
        AND u.status = 'active'
      ORDER BY u.id`,
    [organizationId]
  );
}

/** The person a change took admin access from, while their account is active. */
async function affectedRecipient(db: DatabaseExecutor, userId: string): Promise<Recipient | null> {
  return db.queryOne<Recipient>(
    `SELECT id AS user_id, email, 'affected' AS audience
       FROM users WHERE id = ? AND status = 'active'`,
    [userId]
  );
}

/** The admins who get this kind: those who have not turned its topic off. */
function adminsFor(kind: AdminAlertKind, admins: readonly Admin[]): Recipient[] {
  return admins
    .filter((admin) => adminWantsAlert(kind, admin.muted_alert_topics))
    .map(({ user_id, email, audience }) => ({ user_id, email, audience }));
}

/** The organization's name, or null when it no longer exists. */
async function organizationAlerting(db: DatabaseExecutor, organizationId: string) {
  return db.queryOne<{ name: string }>("SELECT name FROM organizations WHERE id = ?", [
    organizationId,
  ]);
}

/** The table whose row names the project of an entry's resource, for the resources that have one. */
function projectOwnerTable(resourceType: string): "api_keys" | "custody_connections" | null {
  switch (resourceType) {
    case "api_key":
      return "api_keys";
    case "custody_connection":
      return "custody_connections";
    default:
      return null;
  }
}

/**
 * The project an entry is about when its metadata does not name it: an API key's or a custody
 * connection's own row says.
 */
async function resolveProjectId(
  db: DatabaseExecutor,
  row: AuditRow,
  alert: ConfigAlert
): Promise<string | null> {
  if (alert.projectId || !row.resource_id) return alert.projectId;
  const table = projectOwnerTable(row.resource_type);
  if (!table) return null;
  const owner = await db.queryOne<{ project_id: string | null }>(
    `SELECT project_id FROM ${table} WHERE id = ? AND organization_id = ?`,
    [row.resource_id, row.organization_id]
  );
  return owner?.project_id ?? null;
}

/** A person as an email names them: their name, else their email. */
async function userLabel(db: DatabaseExecutor, userId: string): Promise<string | null> {
  const user = await db.queryOne<{ name: string | null; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [userId]
  );
  return user ? (user.name?.trim() ? `${user.name} (${user.email})` : user.email) : null;
}

async function actorLabel(db: DatabaseExecutor, row: AuditRow): Promise<string | null> {
  if (row.user_id) return userLabel(db, row.user_id);
  if (row.api_key_id) {
    const key = await db.queryOne<{ name: string }>(
      "SELECT name FROM api_keys WHERE id = ? AND organization_id = ?",
      [row.api_key_id, row.organization_id]
    );
    return `API key ${key?.name ?? row.api_key_id}`;
  }
  return null;
}

async function projectOf(
  db: DatabaseExecutor,
  organizationId: string,
  projectId: string | null
): Promise<AdminAlertDetails["project"]> {
  if (!projectId) return null;
  const project = await db.queryOne<Record<string, unknown>>(
    "SELECT id, name, environment FROM projects WHERE id = ? AND organization_id = ?",
    [projectId, organizationId]
  );
  return project ? alertProjectSchema.parse(project) : null;
}

/**
 * Writes one alert and a delivery per recipient, unless its source already has one.
 *
 * @returns Whether the alert is new.
 */
async function insertAlert(
  db: DatabaseExecutor,
  alert: {
    organizationId: string;
    projectId: string | null;
    kind: AdminAlertKind;
    sourceKey: string;
    details: AdminAlertDetails;
    occurredAt: string;
  },
  recipients: readonly Recipient[]
): Promise<boolean> {
  const inserted = await db.queryOne<{ id: string }>(
    `INSERT INTO admin_alerts (id, organization_id, project_id, kind, source_key, details, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?::jsonb, ?)
     ON CONFLICT (source_key) DO NOTHING
     RETURNING id`,
    [
      `aalt_${crypto.randomUUID()}`,
      alert.organizationId,
      alert.projectId,
      alert.kind,
      alert.sourceKey,
      JSON.stringify(alert.details),
      normalizeStoredTimestamp(alert.occurredAt),
    ]
  );
  if (!inserted) return false;
  for (const recipient of recipients) {
    await db.execute(
      `INSERT INTO admin_alert_deliveries (alert_id, organization_id, user_id, email, audience, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        inserted.id,
        alert.organizationId,
        recipient.user_id,
        recipient.email,
        recipient.audience,
        initialDeliveryStatus(alert.kind),
      ]
    );
  }
  return true;
}

type AlertCursor = "audit_ledger" | "money" | "custody_policy";

async function lockCursor(db: DatabaseExecutor, source: AlertCursor): Promise<number> {
  const cursor = await db.queryOne<{ position: string | number }>(
    "SELECT position FROM admin_alert_cursors WHERE source = ? FOR UPDATE",
    [source]
  );
  if (!cursor) throw new Error(`Admin alert cursor ${source} is missing`);
  return Number(cursor.position);
}

async function moveCursor(db: DatabaseExecutor, source: AlertCursor, position: number) {
  await db.execute(
    "UPDATE admin_alert_cursors SET position = ?, updated_at = sdp_iso_now() WHERE source = ?",
    [position, source]
  );
}

/**
 * Who one alert goes to: every admin who has not turned its topic off, and the person it took
 * admin access from, unless they made the change themselves.
 */
async function configAlertRecipients(
  tx: DatabaseExecutor,
  row: AuditRow,
  alert: ConfigAlert,
  admins: readonly Admin[]
): Promise<Recipient[]> {
  const wanting = adminsFor(alert.kind, admins);
  if (!alert.affectedUserId || alert.affectedUserId === row.user_id) return wanting;
  const affected = await affectedRecipient(tx, alert.affectedUserId);
  if (!affected) return wanting;
  // Someone made admin again before this run is an admin too; their copy stays `affected`, so
  // no preference of theirs can suppress it.
  return [...wanting.filter((admin) => admin.user_id !== affected.user_id), affected];
}

/**
 * Writes the alerts one audit entry raises, to the admins of its organization and anyone a change
 * took admin access from.
 *
 * @returns How many alerts were new.
 */
async function writeConfigAlerts(tx: DatabaseExecutor, row: AuditRow): Promise<number> {
  const raised = configAlertsFromAudit(row);
  if (raised.length === 0) return 0;
  const organization = await organizationAlerting(tx, row.organization_id);
  if (!organization) return 0;
  const admins = await organizationAdmins(tx, row.organization_id);
  const actor = await actorLabel(tx, row);
  let written = 0;
  for (const [index, alert] of raised.entries()) {
    const recipients = await configAlertRecipients(tx, row, alert, admins);
    if (recipients.length === 0) continue;
    const project = await projectOf(
      tx,
      row.organization_id,
      await resolveProjectId(tx, row, alert)
    );
    if (project && project.environment !== ALERTING_PROJECT_ENVIRONMENT) continue;
    const details: AdminAlertDetails = {
      organizationName: organization.name,
      project,
      actor,
      subject: alert.subjectUserId
        ? await userLabel(tx, alert.subjectUserId)
        : (alert.subject ?? null),
      previousRole: alert.previousRole,
      role: alert.role,
      enabled: alert.enabled,
    };
    const inserted = await insertAlert(
      tx,
      {
        organizationId: row.organization_id,
        projectId: project?.id ?? null,
        kind: alert.kind,
        sourceKey: `audit:${row.ledger_sequence}:${index}`,
        details,
        occurredAt: row.created_at,
      },
      recipients
    );
    if (inserted) written += 1;
  }
  return written;
}

/**
 * Reads the audit entries after the cursor and writes their alerts, in one transaction.
 *
 * @returns How many alerts were written, and whether entries remain for the next run.
 */
export async function enqueueConfigAlerts(
  env: Env,
  now: Date = new Date()
): Promise<{ alerts: number; more: boolean }> {
  return getDb(env).transaction(async (tx) => {
    const cursor = await lockCursor(tx, "audit_ledger");
    // The head is read first: an entry committed after it waits for the next run.
    const head = await tx.queryOne<{ head: string | number | null }>(
      "SELECT max(ledger_sequence) AS head FROM audit_logs"
    );
    const headSequence = Number(head?.head ?? 0);
    if (headSequence <= cursor) return { alerts: 0, more: false };
    const rows = await tx.queryMany<AuditRow>(
      `SELECT ledger_sequence, organization_id, user_id, api_key_id, action, resource_type,
              resource_id, metadata, created_at
         FROM audit_logs
        WHERE ledger_sequence > ? AND ledger_sequence <= ?
          AND organization_id IS NOT NULL AND status = 'success'
          AND action IN (${buildInClause(ALERTING_AUDIT_ACTIONS.length)})
        ORDER BY ledger_sequence
        LIMIT ?`,
      [cursor, headSequence, ...ALERTING_AUDIT_ACTIONS, AUDIT_ALERT_BATCH]
    );
    const oldest = now.getTime() - ADMIN_ALERT_MAX_AGE_MS;
    let alerts = 0;
    for (const row of rows) {
      if (parseStoredTimestamp(row.created_at) >= oldest)
        alerts += await writeConfigAlerts(tx, row);
    }
    const more = rows.length === AUDIT_ALERT_BATCH;
    const last = rows.at(-1);
    await moveCursor(
      tx,
      "audit_ledger",
      more && last ? Number(last.ledger_sequence) : headSequence
    );
    return { alerts, more };
  });
}

interface MoneyCountRow {
  organization_id: string;
  project_id: string;
  kind: keyof MoneyMovementCounts;
  count: string | number;
}

/**
 * Counts the window's movements per project and kind. A transfer's kind follows the dashboard's
 * (`unified_transactions`); batch chunks are left to the batch row. A transfer that failed
 * without a signature never reached the chain, and a failed batch none of whose chunks did moved
 * nothing, so neither counts. A movement counts when it starts, not when it settles: the email
 * is the early signal of a key moving money, and the dashboard shows how each one ended.
 */
async function moneyCounts(
  db: DatabaseExecutor,
  windowStart: string,
  windowEnd: string
): Promise<MoneyCountRow[]> {
  return db.queryMany<MoneyCountRow>(
    `SELECT organization_id, project_id, kind, count(*) AS count FROM (
       SELECT pt.organization_id, pt.project_id,
              CASE
                WHEN pt.type = 'onramp' THEN 'onramps'
                WHEN pt.type = 'offramp' THEN 'offramps'
                WHEN EXISTS (SELECT 1 FROM payment_subscription_collection_attempts psca
                              WHERE psca.transfer_id = pt.id) THEN 'recurringCollections'
                WHEN EXISTS (SELECT 1 FROM payment_requests pr
                              WHERE pr.fulfilled_by_transfer_id = pt.id) THEN 'paymentRequestSettlements'
                WHEN pt.direction = 'inbound' THEN 'deposits'
                ELSE 'transfers'
              END AS kind
         FROM payment_transfers pt
        WHERE pt.created_at >= ? AND pt.created_at < ?
          AND pt.project_id IS NOT NULL AND pt.type <> 'transfer_batch'
          AND NOT (pt.status = 'failed' AND pt.signature IS NULL)
       UNION ALL
       SELECT b.organization_id, b.project_id, 'batches' AS kind
         FROM payment_transfer_batches b
        WHERE b.created_at >= ? AND b.created_at < ?
          AND NOT (b.status = 'failed' AND NOT EXISTS (
                SELECT 1 FROM payment_transfer_recipients r
                  JOIN payment_transfers chunk ON chunk.id = r.transfer_id
                 WHERE r.batch_id = b.id AND chunk.signature IS NOT NULL))
     ) movements
     GROUP BY organization_id, project_id, kind`,
    [windowStart, windowEnd, windowStart, windowEnd]
  );
}

interface PolicyRefusalRow {
  organization_id: string;
  project_id: string;
  custody_wallet_id: string;
  flow: CustodyPolicyFlow;
  day: string;
  refused_at: string;
}

/**
 * The window's custody policy refusals, one row per wallet, flow and UTC day, dated by the first.
 * A row is dated by its last update, which the refusal wrote. A recurring payment's refusal is
 * read from its collection's failed transfer, which names the wallet that signed: never from the
 * pause, which a resume clears, or the schedule's wallet, which an edit changes.
 */
async function policyRefusals(
  db: DatabaseExecutor,
  windowStart: string,
  windowEnd: string
): Promise<PolicyRefusalRow[]> {
  return db.queryMany<PolicyRefusalRow>(
    `SELECT organization_id, project_id, custody_wallet_id, flow, substr(refused_at, 1, 10) AS day,
            min(refused_at) AS refused_at
       FROM (
         SELECT pt.organization_id, pt.project_id, pt.custody_wallet_id,
                CASE WHEN EXISTS (SELECT 1 FROM payment_subscription_collection_attempts psca
                                   WHERE psca.transfer_id = pt.id)
                     THEN 'recurring_payment' ELSE 'transfer' END AS flow,
                pt.updated_at AS refused_at
           FROM payment_transfers pt
          WHERE pt.status = 'failed'
            AND (pt.provider_data -> 'executionFailure' ->> 'code') = 'CUSTODY_POLICY_REFUSED'
            AND pt.updated_at >= ? AND pt.updated_at < ?
            AND pt.custody_wallet_id IS NOT NULL AND pt.project_id IS NOT NULL
         UNION ALL
         SELECT o.organization_id, o.project_id, o.source ->> 'walletId', 'earn', o.updated_at
           FROM operations o
          WHERE o.status = 'failed' AND (o.error ->> 'code') = 'CUSTODY_POLICY_REFUSED'
            AND o.updated_at >= ? AND o.updated_at < ?
            AND o.source ->> 'walletId' IS NOT NULL
       ) refusals
      GROUP BY organization_id, project_id, custody_wallet_id, flow, substr(refused_at, 1, 10)`,
    [windowStart, windowEnd, windowStart, windowEnd]
  );
}

const policyWalletSchema = z.object({
  wallet_id: z.string(),
  label: z.string().nullable(),
  provider: z.enum(CUSTODY_PROVIDERS),
});

/**
 * The wallet as a policy alert names it, its provider wallet id (the dashboard's), label and
 * provider, or null when the organization
 * has no such wallet. A row that does not parse is logged as an error and raises no alert rather
 * than throwing: the policy cursor has to move past it, or one bad wallet row would stop every
 * organization's digests and alerts (as `parseAuditMetadata` does for the audit ledger).
 */
async function policyWallet(db: DatabaseExecutor, refusal: PolicyRefusalRow) {
  const wallet = await db.queryOne<Record<string, unknown>>(
    "SELECT wallet_id, label, provider FROM custody_wallets WHERE id = ? AND organization_id = ?",
    [refusal.custody_wallet_id, refusal.organization_id]
  );
  if (!wallet) {
    getLogger().warn(
      {
        event: "sdp_admin_alert_policy_wallet_missing",
        organizationId: refusal.organization_id,
        custodyWalletId: refusal.custody_wallet_id,
        flow: refusal.flow,
      },
      "a custody policy refusal names no wallet of its organization, so it raised no admin alert"
    );
    return null;
  }
  const parsed = policyWalletSchema.safeParse(wallet);
  if (parsed.success) return parsed.data;
  getLogger().error(
    {
      event: "sdp_admin_alert_policy_wallet_unreadable",
      organizationId: refusal.organization_id,
      custodyWalletId: refusal.custody_wallet_id,
      flow: refusal.flow,
      issues: parsed.error.issues,
    },
    "a custody policy refusal's wallet row does not parse, so it raised no admin alert"
  );
  return null;
}

/**
 * Writes one alert per custody policy refusal in the window, unless its wallet, flow and day
 * already have one.
 *
 * @returns How many alerts were new.
 */
async function writePolicyAlerts(
  tx: DatabaseExecutor,
  windowStart: string,
  windowEnd: string
): Promise<number> {
  let alerts = 0;
  for (const refusal of await policyRefusals(tx, windowStart, windowEnd)) {
    const organization = await organizationAlerting(tx, refusal.organization_id);
    if (!organization) continue;
    const project = await projectOf(tx, refusal.organization_id, refusal.project_id);
    if (project?.environment !== ALERTING_PROJECT_ENVIRONMENT) continue;
    const wallet = await policyWallet(tx, refusal);
    if (!wallet) continue;
    const inserted = await insertAlert(
      tx,
      {
        organizationId: refusal.organization_id,
        projectId: project.id,
        kind: "custody_policy_refused",
        sourceKey: `custody_policy:${refusal.custody_wallet_id}:${refusal.flow}:${refusal.day}`,
        details: {
          organizationName: organization.name,
          project,
          actor: null,
          subject: wallet.label?.trim() ? wallet.label : null,
          walletId: wallet.wallet_id,
          provider: wallet.provider,
          flow: refusal.flow,
        },
        occurredAt: refusal.refused_at,
      },
      adminsFor("custody_policy_refused", await organizationAdmins(tx, refusal.organization_id))
    );
    if (inserted) alerts += 1;
  }
  return alerts;
}

/**
 * Writes the custody policy alerts of the windows closed since their own cursor. Not the money
 * cursor: a revision before these alerts moves that one without reading refusals, so refusals in
 * the windows it closed (during a rollout, or after a rollback) are read here once a revision that
 * knows them runs. The same age limit bounds how far back that reaches.
 *
 * @returns How many policy alerts were written.
 */
async function enqueuePolicyAlerts(tx: DatabaseExecutor, closedUntil: number): Promise<number> {
  const cursor = await lockCursor(tx, "custody_policy");
  if (closedUntil <= cursor) return 0;
  const alerts = await writePolicyAlerts(
    tx,
    new Date(Math.max(cursor, closedUntil - ADMIN_ALERT_MAX_AGE_MS)).toISOString(),
    new Date(closedUntil).toISOString()
  );
  await moveCursor(tx, "custody_policy", closedUntil);
  return alerts;
}

/**
 * Writes the money digests of every window closed since the cursor, as one window: after a Worker
 * outage the gap is summarized in one email per project rather than lost. The window reaches back
 * at most `ADMIN_ALERT_MAX_AGE_MS`, so a deployment that turns email on long after this migration
 * does not summarize months of history. Custody policy alerts are written in the same transaction,
 * after their own cursor (`enqueuePolicyAlerts`).
 *
 * @returns How many digests and policy alerts were written.
 */
export async function enqueueMoneyAlerts(
  env: Env,
  now: Date = new Date()
): Promise<{ alerts: number }> {
  return getDb(env).transaction(async (tx) => {
    const cursor = await lockCursor(tx, "money");
    const closedUntil =
      Math.floor((now.getTime() - MONEY_WINDOW_GRACE_MS) / MONEY_WINDOW_MS) * MONEY_WINDOW_MS;
    const policyAlerts = await enqueuePolicyAlerts(tx, closedUntil);
    if (closedUntil <= cursor) return { alerts: policyAlerts };
    const windowStart = new Date(
      Math.max(cursor, closedUntil - ADMIN_ALERT_MAX_AGE_MS)
    ).toISOString();
    const windowEnd = new Date(closedUntil).toISOString();

    const byProject = new Map<string, { organizationId: string; counts: MoneyMovementCounts }>();
    for (const row of await moneyCounts(tx, windowStart, windowEnd)) {
      const entry = byProject.get(row.project_id) ?? {
        organizationId: row.organization_id,
        counts: {
          transfers: 0,
          batches: 0,
          recurringCollections: 0,
          paymentRequestSettlements: 0,
          deposits: 0,
          offramps: 0,
          onramps: 0,
        },
      };
      entry.counts[row.kind] += Number(row.count);
      byProject.set(row.project_id, entry);
    }

    let alerts = policyAlerts;
    for (const [projectId, { organizationId, counts }] of byProject) {
      const organization = await organizationAlerting(tx, organizationId);
      if (!organization) continue;
      const project = await projectOf(tx, organizationId, projectId);
      if (project?.environment !== ALERTING_PROJECT_ENVIRONMENT) continue;
      const inserted = await insertAlert(
        tx,
        {
          organizationId,
          projectId,
          kind: "money_movement",
          sourceKey: `money:${projectId}:${windowStart}`,
          details: {
            organizationName: organization.name,
            project,
            actor: null,
            subject: null,
            counts,
            windowStart,
            windowEnd,
          },
          occurredAt: windowEnd,
        },
        adminsFor("money_movement", await organizationAdmins(tx, organizationId))
      );
      if (inserted) alerts += 1;
    }
    await moveCursor(tx, "money", closedUntil);
    return { alerts };
  });
}

const termsNoticeOrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  settings: z.string().nullable(),
  clerk_organization_id: z.string(),
});

/**
 * Who the updated terms email still has to reach: every admin of an active organization that owes
 * an acceptance and has had no email about this version. An organization created after the terms
 * were enforced is left out, since nothing was updated for it. So is one still waiting for mainnet
 * on a mainnet-only deployment, which accepts them with its request, and a test automation one.
 */
async function termsNoticeRecipients(env: Env, db: DatabaseExecutor) {
  const rows = await db.queryMany<Record<string, unknown>>(
    `SELECT o.id, o.name, o.settings, clerk.provider_org_id AS clerk_organization_id
       FROM organizations o
       JOIN LATERAL (
         SELECT i.provider_org_id FROM auth_organization_identities i
          WHERE i.organization_id = o.id AND i.provider = 'clerk'
          ORDER BY sdp_try_parse_timestamp(i.created_at) DESC NULLS LAST, i.id DESC LIMIT 1
       ) clerk ON TRUE
      WHERE o.status = 'active'
        AND (?::timestamptz IS NULL OR sdp_try_parse_timestamp(o.created_at) < ?::timestamptz)
        AND NOT EXISTS (
          SELECT 1 FROM organization_terms_acceptances a
           WHERE a.organization_id = o.id AND a.terms_version = ? AND a.status = 'accepted'
        )
        AND NOT EXISTS (
          SELECT 1 FROM admin_alerts sent WHERE sent.source_key = 'terms:' || o.id || ':' || ?
        )
      ORDER BY o.id`,
    [SDP_TERMS.enforcedFrom, SDP_TERMS.enforcedFrom, SDP_TERMS.version, SDP_TERMS.version]
  );
  const notices = [];
  for (const row of rows) {
    const organization = termsNoticeOrganizationSchema.parse(row);
    const entitlements = parseOrganizationEntitlements(
      organization.settings,
      productionProjectsAllowed(env)
    );
    if (entitlements.testAutomationOrg) continue;
    if (!sandboxProjectsAllowed(env) && entitlements.enableProductionProject !== true) continue;
    const recipients = adminsFor("terms_updated", await organizationAdmins(db, organization.id));
    if (recipients.length > 0) notices.push({ organization, recipients });
  }
  return notices;
}

/** Aggregate counts, safe for the back-office job's public log. */
export const termsNoticeOutcomeSchema = z.strictObject({
  operation: z.literal("terms-check"),
  termsVersion: z.string(),
  /** When the email goes out by itself; null while no date is set. */
  enforcedFrom: z.string().nullable(),
  /** Organizations with an admin the email has yet to reach. */
  organizations: z.number().int().nonnegative(),
  admins: z.number().int().nonnegative(),
});

/** Counts who the updated terms email has yet to reach, and writes nothing. */
export async function checkTermsNotice(
  env: Env
): Promise<z.infer<typeof termsNoticeOutcomeSchema>> {
  const notices = await termsNoticeRecipients(env, getDb(env));
  return {
    operation: "terms-check",
    termsVersion: SDP_TERMS.version,
    enforcedFrom: SDP_TERMS.enforcedFrom,
    organizations: notices.length,
    admins: notices.reduce((total, { recipients }) => total + recipients.length, 0),
  };
}

/**
 * Writes the updated terms email for each organization that owes an acceptance, once per version,
 * from the moment the terms are enforced (`SDP_TERMS.enforcedFrom`).
 *
 * @returns The organizations it wrote one for.
 */
export async function enqueueTermsNotices(
  env: Env,
  now: Date = new Date()
): Promise<{ alerts: number }> {
  if (!isTermsAcceptanceEnforced(now)) return { alerts: 0 };
  const db = getDb(env);
  let alerts = 0;
  for (const { organization, recipients } of await termsNoticeRecipients(env, db)) {
    const inserted = await db.transaction((tx) =>
      insertAlert(
        tx,
        {
          organizationId: organization.id,
          projectId: null,
          kind: "terms_updated",
          sourceKey: `terms:${organization.id}:${SDP_TERMS.version}`,
          details: {
            organizationName: organization.name,
            project: null,
            actor: null,
            subject: null,
            termsVersion: SDP_TERMS.version,
            clerkOrganizationId: organization.clerk_organization_id,
          },
          occurredAt: now.toISOString(),
        },
        recipients
      )
    );
    if (inserted) alerts += 1;
  }
  return { alerts };
}
