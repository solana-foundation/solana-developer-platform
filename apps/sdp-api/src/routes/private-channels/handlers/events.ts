import {
  PRIVATE_CHANNEL_EVENT_DISPLAY_PAYLOAD_KEYS,
  type PrivateChannelEventDto,
  type PrivateChannelEventFamily,
  type PrivateChannelEventStatus,
} from "@sdp/types/private-channels";
import { utcTimestampSchema } from "@sdp/types/timestamps";
import type {
  PrivateChannelEventPage,
  PrivateChannelEventRow,
} from "@/db/repositories/private-channel-event.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { badRequest, notFound } from "@/lib/errors";
import { decodeTimestampKeysetCursor, type TimestampKeysetCursor } from "@/lib/keyset-cursor";
import { success } from "@/lib/response";
import { callerMayPerform } from "@/middleware/require-action";
import {
  type AppContext,
  getPrivateChannelEventRepository,
  getPrivateChannelRepository,
} from "@/routes/private-channels/context";
import { resolveEventViewer } from "@/routes/private-channels/event-access";
import { requireActiveInstance } from "@/routes/private-channels/helpers";
import { privateChannelEventsQuerySchema } from "@/routes/private-channels/schemas";

function displayEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const displayPayload: Record<string, unknown> = {};
  for (const key of PRIVATE_CHANNEL_EVENT_DISPLAY_PAYLOAD_KEYS) {
    // Optional read so a hand-written JSON `null` in the column can't 500 the feed.
    const value = payload?.[key];
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      displayPayload[key] = value;
    }
  }
  return displayPayload;
}

function mapPrivateChannelEventRow(
  row: PrivateChannelEventRow,
  includeRawPayload: boolean
): PrivateChannelEventDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    instanceId: row.instance_id,
    channelId: row.channel_id,
    sdpUserId: row.sdp_user_id,
    family: row.family,
    type: row.type,
    status: row.status,
    payload: includeRawPayload ? row.payload : displayEventPayload(row.payload),
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  };
}

interface ParsedEventsQuery {
  family?: PrivateChannelEventFamily;
  type?: string;
  status?: PrivateChannelEventStatus;
  limit: number;
  cursor?: TimestampKeysetCursor;
}

function parseEventsQuery(c: AppContext): ParsedEventsQuery {
  const parsed = privateChannelEventsQuerySchema.safeParse({
    family: c.req.query("family") || undefined,
    type: c.req.query("type") || undefined,
    status: c.req.query("status") || undefined,
    limit: c.req.query("limit") || undefined,
    before: c.req.query("before") || undefined,
  });
  if (!parsed.success) {
    throw badRequest("Invalid events query");
  }
  const { family, type, status, before } = parsed.data;
  const cursor = before ? decodeTimestampKeysetCursor(before) : undefined;
  if (
    cursor === null ||
    (cursor?.order === "instant" && !utcTimestampSchema.safeParse(cursor.value).success)
  ) {
    throw badRequest("Invalid pagination cursor");
  }
  return { family, type, status, limit: parsed.data.limit ?? 50, cursor };
}

function eventsEnvelope(c: AppContext, { rows, hasMore, nextCursor }: PrivateChannelEventPage) {
  const auth = getAuth(c);
  const includeRawPayload =
    auth.authType !== "api_key" && callerMayPerform(c, "organizations.manage");
  return success(c, {
    events: rows.map((row) => mapPrivateChannelEventRow(row, includeRawPayload)),
    hasMore,
    nextCursor,
  });
}

/** GET /channels/:id/events — paginated activity feed for a channel. */
export async function listChannelEvents(c: AppContext) {
  const instance = await requireActiveInstance(c);
  const channelId = c.req.param("id");
  if (!channelId) {
    throw badRequest("Channel id is required");
  }

  const channel = await getPrivateChannelRepository(c).getChannel({
    channelId,
    instanceId: instance.id,
  });
  if (!channel) {
    throw notFound("Channel");
  }

  const { family, type, status, limit, cursor } = parseEventsQuery(c);
  const viewer = await resolveEventViewer(c);
  if (viewer.scope === "none") {
    return eventsEnvelope(c, { rows: [], hasMore: false, nextCursor: null });
  }
  if (viewer.scope === "member" && !viewer.channelIds.includes(channelId)) {
    return eventsEnvelope(c, { rows: [], hasMore: false, nextCursor: null });
  }
  const page = await getPrivateChannelEventRepository(c).listByChannel({
    channelId,
    instanceId: instance.id,
    family,
    type,
    status,
    viewer,
    limit,
    cursor,
  });

  return eventsEnvelope(c, page);
}

/**
 * GET /events — project-scoped activity feed.
 */
export async function listProjectEvents(c: AppContext) {
  const { organizationId } = getAuth(c);
  const projectId = requireProjectId(c);

  const { family, type, status, limit, cursor } = parseEventsQuery(c);
  const viewer = await resolveEventViewer(c);
  if (viewer.scope === "none") {
    return eventsEnvelope(c, { rows: [], hasMore: false, nextCursor: null });
  }
  const page = await getPrivateChannelEventRepository(c).listByProject({
    organizationId,
    projectId,
    family,
    type,
    status,
    viewer,
    limit,
    cursor,
  });

  return eventsEnvelope(c, page);
}
