/**
 * The #sdp-requests post for a rename SDP committed but Clerk never took, after every retry.
 * SDP's name is the one SDP reads; Clerk's only labels the dashboard's organization switcher,
 * which keeps the old name until someone pushes it again.
 */
import { describeError, logEvent } from "@/runtime/money-path-events";
import {
  contextLine,
  escapeSlackText,
  fieldsSection,
  linkButton,
  mrkdwnSection,
  postSlackMessage,
  requestsSlackWebhookUrl,
  SLACK_COLORS,
  type SlackMessage,
  slackMessage,
  truncate,
} from "@/services/slack-webhook";
import type { Env } from "@/types/env";

const CLERK_DASHBOARD_URL = "https://dashboard.clerk.com";

export interface UnsyncedRename {
  organizationId: string;
  clerkOrganizationId: string;
  /** SDP's name as the last attempt read it; null when no attempt could read it. */
  name: string | null;
}

/** The post, built apart from sending so its escaping is testable. */
export function unsyncedRenameMessage(rename: UnsyncedRename): SlackMessage {
  const summary =
    rename.name === null
      ? "Clerk did not take an organization rename"
      : `Clerk did not take the rename of ${truncate(rename.name, 200)}`;
  const saved =
    rename.name === null
      ? "SDP's name could not be read when it was sent"
      : `SDP held *${escapeSlackText(truncate(rename.name, 200))}* when Clerk last refused it`;
  return slackMessage(summary, SLACK_COLORS.unsynced, [
    mrkdwnSection(
      `:warning: *Clerk did not take an organization rename.* ${saved}; the dashboard's organization switcher still shows an older name.`
    ),
    fieldsSection([
      `*SDP organization*\n\`${escapeSlackText(rename.organizationId)}\``,
      `*Clerk organization*\n\`${escapeSlackText(rename.clerkOrganizationId)}\``,
    ]),
    { type: "actions", elements: [linkButton("Open in Clerk", CLERK_DASHBOARD_URL, "primary")] },
    contextLine(
      "To fix: look up the organization's current name in SDP (it may have changed since), then rename the Clerk organization above to it in the Clerk dashboard. Clerk's webhook never writes a name back into SDP."
    ),
  ]);
}

/**
 * Logs the unsynced rename at error level and posts it to #sdp-requests. Never throws: the rename
 * is committed, and the request answers with Clerk's failure either way.
 */
export async function notifyUnsyncedRename(env: Env, rename: UnsyncedRename): Promise<void> {
  logEvent("error", {
    event: "sdp_api_clerk_rename_unsynced",
    organization_id: rename.organizationId,
  });
  const webhookUrl = requestsSlackWebhookUrl(env);
  if (!webhookUrl) return;
  try {
    await postSlackMessage(webhookUrl, unsyncedRenameMessage(rename));
  } catch (error) {
    logEvent("warn", {
      event: "sdp_api_clerk_rename_slack_post_failed",
      organization_id: rename.organizationId,
      ...describeError(error),
    });
  }
}
