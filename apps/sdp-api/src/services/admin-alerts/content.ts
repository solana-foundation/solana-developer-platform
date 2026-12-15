/**
 * What an admin alert email says (HOO-2299). Each email is thin: what happened, in which
 * organization and project, who did it, and a dashboard link. It never carries an address, an
 * amount or a secret; the dashboard shows those to someone signed in.
 */
import type {
  AdminAlertAudience,
  AdminAlertUnsentStatus,
  AlertEmailTopic,
} from "@sdp/types/admin-alerts";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import {
  CUSTODY_PROVIDER_CATALOG_BY_ID,
  CUSTODY_PROVIDERS,
  type CustodyProvider,
} from "@sdp/types/custody";
import { ORGANIZATION_ROLES } from "@sdp/types/roles";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import type { EmailContent, EmailDetail } from "@/services/email-layout";

export const CONFIG_ALERT_KINDS = [
  "member_invited",
  "member_joined",
  "member_role_changed",
  "member_removed",
  "api_key_created",
  "api_key_rotated",
  "api_key_revoked",
  "custody_connected",
  "custody_disconnected",
  "custody_wallet_created",
  "custody_wallet_removed",
  "ip_allowlist_changed",
  "alert_emails_changed",
  "mainnet_entitlement_changed",
] as const;

export const ADMIN_ALERT_KINDS = [
  ...CONFIG_ALERT_KINDS,
  "money_movement",
  "custody_policy_refused",
] as const;

/**
 * The flows a custody wallet's own policy can refuse, as a `custody_policy_refused` alert names
 * them: a direct payment, a recurring payment's collection (which pauses it), or an Earn operation.
 */
export const CUSTODY_POLICY_FLOWS = ["transfer", "recurring_payment", "earn"] as const;

export type CustodyPolicyFlow = (typeof CUSTODY_POLICY_FLOWS)[number];

/**
 * The kinds every revision that can still serve renders: those of the first release. A delivery of
 * any other kind is written `queued` rather than `pending`, and only a revision that claims
 * `queued` renders every kind, so a revision before it (still serving during a rollout, or after a
 * rollback) never claims one. Add a kind here only once no revision without it can serve.
 */
export const KINDS_EVERY_REVISION_RENDERS: ReadonlySet<AdminAlertKind> = new Set([
  ...CONFIG_ALERT_KINDS,
  "money_movement",
]);

/** The status a new delivery of this kind starts in; see `KINDS_EVERY_REVISION_RENDERS`. */
export function initialDeliveryStatus(kind: AdminAlertKind): AdminAlertUnsentStatus {
  return KINDS_EVERY_REVISION_RENDERS.has(kind) ? "pending" : "queued";
}

/**
 * The topic an admin turns each kind off with, or null for a kind every admin always gets:
 * membership, money movement, mainnet access, custody connections and the IP allowlist change who
 * can act or what moves, so no one can mute them. `alert_emails_changed` is no longer raised (the
 * organization-wide switch it reported is gone); it stays a kind so a delivery already written
 * still renders.
 */
export const ADMIN_ALERT_KIND_TOPICS = {
  member_invited: null,
  member_joined: null,
  member_role_changed: null,
  member_removed: null,
  api_key_created: "api_keys",
  api_key_rotated: "api_keys",
  api_key_revoked: "api_keys",
  custody_connected: null,
  custody_disconnected: null,
  custody_wallet_created: "custody_wallets",
  custody_wallet_removed: "custody_wallets",
  ip_allowlist_changed: null,
  alert_emails_changed: null,
  mainnet_entitlement_changed: null,
  money_movement: null,
  custody_policy_refused: "custody_policy",
} as const satisfies Record<AdminAlertKind, AlertEmailTopic | null>;

/** Whether an admin who turned off these topics still gets this kind. */
export function adminWantsAlert(kind: AdminAlertKind, mutedTopics: readonly string[]): boolean {
  const topic: AlertEmailTopic | null = ADMIN_ALERT_KIND_TOPICS[kind];
  return topic === null || !mutedTopics.includes(topic);
}

/** How a note names a topic an admin can turn off. */
const TOPIC_NOTE_LABELS = {
  api_keys: "API key",
  custody_wallets: "wallet",
  custody_policy: "custody policy",
} as const satisfies Record<AlertEmailTopic, string>;

/** The closing sentence on how to stop this kind of email, or none when it is always sent. */
function optOutSentence(kind: AdminAlertKind): string {
  const topic: AlertEmailTopic | null = ADMIN_ALERT_KIND_TOPICS[kind];
  return topic
    ? ` You can turn off ${TOPIC_NOTE_LABELS[topic]} emails in organization settings.`
    : "";
}

export type ConfigAlertKind = (typeof CONFIG_ALERT_KINDS)[number];
export type AdminAlertKind = (typeof ADMIN_ALERT_KINDS)[number];

/** Movement counts in one project's digest window; a batch counts once, whatever its size. */
export const moneyMovementCountsSchema = z.object({
  transfers: z.number().int().nonnegative(),
  batches: z.number().int().nonnegative(),
  recurringCollections: z.number().int().nonnegative(),
  paymentRequestSettlements: z.number().int().nonnegative(),
  deposits: z.number().int().nonnegative(),
  offramps: z.number().int().nonnegative(),
  onramps: z.number().int().nonnegative(),
});

export type MoneyMovementCounts = z.infer<typeof moneyMovementCountsSchema>;

/** The project an alert is about, as its email names it. */
export const alertProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  environment: z.enum(SDP_ENVIRONMENTS),
});

/** Everything an email renders, snapshotted when the alert is written. */
export const adminAlertDetailsSchema = z.object({
  organizationName: z.string(),
  project: alertProjectSchema.nullable(),
  /** Who did it: a member's name or email, an API key's name, or null for SDP itself. */
  actor: z.string().nullable(),
  /** What it was done to: the member, key or wallet, when the event names one. */
  subject: z.string().nullable(),
  previousRole: z.enum(ORGANIZATION_ROLES).optional(),
  role: z.enum(ORGANIZATION_ROLES).optional(),
  enabled: z.boolean().optional(),
  counts: moneyMovementCountsSchema.optional(),
  windowStart: z.string().optional(),
  windowEnd: z.string().optional(),
  /** A custody policy alert's provider wallet id, which the dashboard's wallet page takes. */
  walletId: z.string().optional(),
  provider: z.enum(CUSTODY_PROVIDERS).optional(),
  flow: z.enum(CUSTODY_POLICY_FLOWS).optional(),
});

export type AdminAlertDetails = z.infer<typeof adminAlertDetailsSchema>;

/** A money digest's details: its counts and window are required, so a partial one fails loudly. */
const moneyAlertDetailsSchema = adminAlertDetailsSchema.extend({
  counts: moneyMovementCountsSchema,
  windowStart: z.string(),
  windowEnd: z.string(),
});

const policyAlertDetailsSchema = adminAlertDetailsSchema.extend({
  project: alertProjectSchema,
  walletId: z.string(),
  provider: z.enum(CUSTODY_PROVIDERS),
  flow: z.enum(CUSTODY_POLICY_FLOWS),
});

type PolicyAlertDetails = z.infer<typeof policyAlertDetailsSchema>;

export interface AdminAlertEmail {
  subject: string;
  content: EmailContent;
}

interface MoneyKindWords {
  /** The detail row's label. */
  label: string;
  /** One of them, capitalized, as a heading starts it: "Transfer". */
  one: string;
  /** Its article in a sentence: "a" or "an". */
  article: "a" | "an";
  /** More than one, mid-sentence: "transfers". */
  many: string;
  /** What happened to it: "sent". */
  verb: string;
  /** How the summary ties it to the project: sent "from" it, received "in" it. */
  preposition: "from" | "in";
}

/** How an email names each kind of payment, in the order it lists them. */
const MONEY_KINDS = [
  [
    "transfers",
    {
      label: "Transfers",
      one: "Transfer",
      article: "a",
      many: "transfers",
      verb: "sent",
      preposition: "from",
    },
  ],
  [
    "batches",
    {
      label: "Batch payouts",
      one: "Batch payout",
      article: "a",
      many: "batch payouts",
      verb: "sent",
      preposition: "from",
    },
  ],
  [
    "recurringCollections",
    {
      label: "Recurring payments",
      one: "Recurring payment",
      article: "a",
      many: "recurring payments",
      verb: "collected",
      preposition: "in",
    },
  ],
  [
    "paymentRequestSettlements",
    {
      label: "Payment requests paid",
      one: "Payment request",
      article: "a",
      many: "payment requests",
      verb: "paid",
      preposition: "in",
    },
  ],
  [
    "deposits",
    {
      label: "Deposits",
      one: "Deposit",
      article: "a",
      many: "deposits",
      verb: "received",
      preposition: "in",
    },
  ],
  [
    "offramps",
    {
      label: "Off-ramps",
      one: "Off-ramp",
      article: "an",
      many: "off-ramps",
      verb: "started",
      preposition: "in",
    },
  ],
  [
    "onramps",
    {
      label: "On-ramps",
      one: "On-ramp",
      article: "an",
      many: "on-ramps",
      verb: "started",
      preposition: "in",
    },
  ],
] as const satisfies readonly (readonly [keyof MoneyMovementCounts, MoneyKindWords])[];

/**
 * A payment digest's heading and summary, naming what happened: "Transfer sent" for one,
 * "3 transfers sent" for several of one kind, and "Payment activity" when kinds are mixed (the
 * detail rows then list each kind).
 */
function describeMoney(
  counts: MoneyMovementCounts,
  place: string
): { heading: string; summary: string } {
  const present = MONEY_KINDS.filter(([key]) => counts[key] > 0);
  const total = present.reduce((sum, [key]) => sum + counts[key], 0);
  if (present.length === 1) {
    const [key, words] = present[0];
    const count = counts[key];
    return count === 1
      ? {
          heading: `${words.one} ${words.verb}`,
          summary: `${capitalize(words.article)} ${words.one.toLowerCase()} was ${words.verb} ${words.preposition} ${place}.`,
        }
      : {
          heading: `${count} ${words.many} ${words.verb}`,
          summary: `${count} ${words.many} were ${words.verb} ${words.preposition} ${place}.`,
        };
  }
  return {
    heading: "Payment activity",
    summary: `${total} new ${total === 1 ? "payment" : "payments"} in ${place}.`,
  };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const ENVIRONMENT_LABELS = {
  production: "Mainnet",
  sandbox: "Devnet",
} as const satisfies Record<SdpEnvironment, string>;

const ROLE_LABELS = {
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
} as const satisfies Record<(typeof ORGANIZATION_ROLES)[number], string>;

const POLICY_FLOW_LABELS = {
  transfer: { noun: "a payment", label: "Direct payment" },
  recurring_payment: { noun: "a recurring payment", label: "Recurring payment" },
  earn: { noun: "an Earn operation", label: "Earn operation" },
} as const satisfies Record<CustodyPolicyFlow, { noun: string; label: string }>;

const POLICY_FLOW_RETRY = {
  transfer: "Then send the payment again with a new Idempotency-Key.",
  recurring_payment: "Then resume the recurring payment, which SDP paused.",
  earn: "Then start the operation again.",
} as const satisfies Record<CustodyPolicyFlow, string>;

function providerLabel(provider: CustodyProvider): string {
  return CUSTODY_PROVIDER_CATALOG_BY_ID[provider].label;
}

/**
 * What to change at the provider. Fireblocks signs a direct payment as a native transfer and
 * every other flow as a program call, and blocks either when no policy rule allows it.
 */
function policyFix(details: PolicyAlertDetails): string {
  if (details.provider === "fireblocks") {
    const rule =
      details.flow === "transfer"
        ? "a Transfer policy rule with the SDP API user as initiator for this wallet's vault"
        : "a Program Call policy rule for the SDP API user and this wallet's vault (Transfer rules do not cover program calls)";
    return `Have an authorized Fireblocks operator add ${rule}, and publish it.`;
  }
  const label = providerLabel(details.provider);
  return `Review this wallet's policy in ${label} so it lets SDP sign ${POLICY_FLOW_LABELS[details.flow].noun}.`;
}

const TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

const CLOCK_FORMAT = new Intl.DateTimeFormat("en-GB", { timeStyle: "short", timeZone: "UTC" });

function utc(iso: string): string {
  return `${TIME_FORMAT.format(parseStoredTimestamp(iso))} UTC`;
}

/** A money window, such as "30 Oct 2026, 10:00 to 10:01 UTC". */
function utcWindow(start: string, end: string): string {
  return `${TIME_FORMAT.format(new Date(start))} to ${CLOCK_FORMAT.format(new Date(end))} UTC`;
}

function role(value: AdminAlertDetails["role"]): string {
  if (!value) throw new Error("A member alert has no role");
  return ROLE_LABELS[value];
}

/** The alert's heading (also its subject) and the one sentence under it. */
function describe(
  kind: AdminAlertKind,
  details: AdminAlertDetails
): { heading: string; summary: string } {
  const subject = details.subject ?? "Someone";
  const organization = details.organizationName;
  switch (kind) {
    case "member_invited":
      return {
        heading: "Member invited",
        summary: `Someone was invited to join ${organization} as ${role(details.role).toLowerCase()}.`,
      };
    case "member_joined":
      return { heading: "Member joined", summary: `${subject} joined ${organization}.` };
    case "member_role_changed":
      return {
        heading: "Member role changed",
        summary: `${subject} is now ${role(details.role).toLowerCase()} in ${organization}.`,
      };
    case "member_removed":
      return {
        heading: "Member removed",
        summary: `${subject} no longer has access to ${organization}.`,
      };
    case "api_key_created":
      return { heading: "API key created", summary: `A new API key, ${subject}, was created.` };
    case "api_key_rotated":
      return {
        heading: "API key rotated",
        summary: `The API key ${subject} was rotated, so a new secret is now in use.`,
      };
    case "api_key_revoked":
      return { heading: "API key revoked", summary: `The API key ${subject} was revoked.` };
    case "custody_connected":
      return {
        heading: "Custody connected",
        summary: `A ${subject} custody connection was added.`,
      };
    case "custody_disconnected":
      return {
        heading: "Custody disconnected",
        summary: `A ${subject} custody connection was deactivated.`,
      };
    case "custody_wallet_created":
      return { heading: "Wallet created", summary: `A new ${subject} custody wallet was created.` };
    case "custody_wallet_removed":
      return { heading: "Wallet removed", summary: `A ${subject} custody wallet was removed.` };
    case "ip_allowlist_changed":
      return {
        heading: "IP allowlist changed",
        summary: `The IP addresses ${organization}'s API keys may be used from changed.`,
      };
    case "alert_emails_changed":
      return details.enabled
        ? {
            heading: "Alert emails on",
            summary: `Alert emails for ${organization} were turned on.`,
          }
        : {
            heading: "Alert emails off",
            summary: `Alert emails for ${organization} were turned off. Admins will no longer be emailed about money movement, custody policy blocks or organization changes.`,
          };
    case "mainnet_entitlement_changed":
      return details.enabled
        ? {
            heading: "Mainnet enabled",
            summary: `${organization} can now use mainnet. Sign in to start with your production project.`,
          }
        : {
            heading: "Mainnet disabled",
            summary: `${organization} can no longer use mainnet projects.`,
          };
    case "money_movement":
      return describeMoney(
        moneyAlertDetailsSchema.parse(details).counts,
        details.project?.name ?? organization
      );
    case "custody_policy_refused":
      throw new Error("A custody policy alert renders through policyAlertEmail");
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled admin alert kind: ${String(unreachable)}`);
    }
  }
}

/** The dashboard page an alert links to, relative to the dashboard origin. */
function dashboardPath(kind: AdminAlertKind, details: AdminAlertDetails): string {
  const projectId = details.project?.id;
  if (kind.startsWith("member_")) {
    return projectId
      ? `/dashboard/${projectId}/settings?tab=members`
      : `/dashboard?return_to=${encodeURIComponent("/dashboard/settings?tab=members")}`;
  }
  if (!projectId) return "/dashboard";
  if (kind === "money_movement") return `/dashboard/${projectId}/payments/transactions`;
  if (kind.startsWith("api_key_")) return `/dashboard/${projectId}/api-keys`;
  if (kind.startsWith("custody_")) return `/dashboard/${projectId}/wallets`;
  return `/dashboard/${projectId}`;
}

function locationRows(details: AdminAlertDetails): EmailDetail[] {
  const rows: EmailDetail[] = [{ label: "Organization", value: details.organizationName }];
  if (details.project) {
    rows.push(
      { label: "Project", value: details.project.name },
      { label: "Network", value: ENVIRONMENT_LABELS[details.project.environment] }
    );
  }
  return rows;
}

/** The labelled rows under the summary: where, who or how much, and when. */
function detailRows(
  kind: AdminAlertKind,
  details: AdminAlertDetails,
  occurredAt: string
): EmailDetail[] {
  const rows = locationRows(details);
  if (kind === "money_movement") {
    const money = moneyAlertDetailsSchema.parse(details);
    for (const [key, { label }] of MONEY_KINDS) {
      if (money.counts[key] > 0) rows.push({ label, value: String(money.counts[key]) });
    }
    rows.push({ label: "When", value: utcWindow(money.windowStart, money.windowEnd) });
    return rows;
  }
  if (kind === "member_role_changed") {
    rows.push({
      label: "Role",
      value: `${role(details.previousRole)} to ${role(details.role)}`,
    });
  }
  rows.push(
    { label: "By", value: details.actor ?? "SDP" },
    { label: "When", value: utc(occurredAt) }
  );
  return rows;
}

/** Why the recipient got the email, and what to do if they did not expect it. */
function alertNote(
  kind: AdminAlertKind,
  audience: AdminAlertAudience,
  organization: string
): string {
  switch (audience) {
    case "admin":
      return `You get this email because you are an admin of ${organization}. If you did not expect ${kind === "money_movement" ? "this activity" : "this change"}, review your organization's members and API keys.${optOutSentence(kind)}`;
    case "affected":
      return `You get this email because this change removed your admin access to ${organization}. If you did not expect it, contact another admin of ${organization}.`;
    default: {
      const unreachable: never = audience;
      throw new Error(`Unhandled admin alert audience: ${String(unreachable)}`);
    }
  }
}

/**
 * The email for one alert. The dashboard link is SDP's own page on its own origin, never built
 * from customer input; every other field is escaped by the layout.
 *
 * @param input.kind - What happened.
 * @param input.audience - An admin, or the person the change took admin access from.
 * @param input.details - The alert's snapshot.
 * @param input.occurredAt - When it happened (ISO 8601).
 * @param input.dashboardOrigin - The dashboard's https origin, for the link.
 */
export function adminAlertEmail(input: {
  kind: AdminAlertKind;
  audience: AdminAlertAudience;
  details: AdminAlertDetails;
  occurredAt: string;
  dashboardOrigin: string;
}): AdminAlertEmail {
  const { kind, details } = input;
  if (kind === "custody_policy_refused") {
    return policyAlertEmail(policyAlertDetailsSchema.parse(details), input);
  }
  const { heading, summary } = describe(kind, details);
  const closing = emailClosing(input);
  return {
    // A payment names its project, where the admin will look; every other alert its organization.
    subject: `${heading} in ${kind === "money_movement" && details.project ? details.project.name : details.organizationName}`,
    content: {
      preheader: summary,
      heading,
      summary,
      details: detailRows(kind, details, input.occurredAt),
      action: {
        label: closing.label,
        url: `${input.dashboardOrigin}${dashboardPath(kind, details)}`,
      },
      note: closing.note,
    },
  };
}

/**
 * A custody policy refusal's email: what was blocked, how to fix it, and the wallet's page. SDP
 * sends at most one a day for each wallet and flow.
 */
function policyAlertEmail(
  policy: PolicyAlertDetails,
  input: { occurredAt: string; dashboardOrigin: string }
): AdminAlertEmail {
  const label = providerLabel(policy.provider);
  const { noun } = POLICY_FLOW_LABELS[policy.flow];
  const wallet = policy.subject ?? policy.walletId;
  const heading = `${label} policy blocked ${noun}`;
  const summary = `${label} refused to sign ${noun} from the wallet ${wallet} in ${policy.project.name}, because the wallet's policy there does not allow it.`;
  return {
    subject: `${heading} in ${policy.organizationName}`,
    content: {
      preheader: summary,
      heading,
      summary,
      details: [
        ...locationRows(policy),
        { label: "Wallet", value: wallet },
        { label: "Provider", value: label },
        { label: "Blocked", value: POLICY_FLOW_LABELS[policy.flow].label },
        { label: "When", value: utc(input.occurredAt) },
      ],
      action: {
        label: "Open wallet",
        url: `${input.dashboardOrigin}/dashboard/${policy.project.id}/wallets/${encodeURIComponent(policy.walletId)}`,
      },
      note: `${policyFix(policy)} ${POLICY_FLOW_RETRY[policy.flow]} You get this email because you are an admin of ${policy.organizationName}; SDP sends it at most once a day for each wallet and flow.${optOutSentence("custody_policy_refused")}`,
    },
  };
}

/** The action's label and the closing note. */
function emailClosing(input: {
  kind: AdminAlertKind;
  audience: AdminAlertAudience;
  details: AdminAlertDetails;
}): { label: string; note: string } {
  const { details } = input;
  // Mainnet turned on answers the organization's request: a welcome, not an alert to review.
  if (input.kind === "mainnet_entitlement_changed" && details.enabled === true) {
    return {
      label: "Open dashboard",
      note: `You get this email because you're an admin of ${details.organizationName}.`,
    };
  }
  return {
    label: "Review in dashboard",
    note: alertNote(input.kind, input.audience, details.organizationName),
  };
}
