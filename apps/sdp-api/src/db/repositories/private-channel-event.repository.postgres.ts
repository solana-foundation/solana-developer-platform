import type {
  PrivateChannelEventFamily,
  PrivateChannelEventStatus,
  PrivateChannelEventType,
} from "@sdp/types/private-channels";
import type { DatabaseClient as AppDb } from "@/db/client";
import {
  asPostgresJsonObject,
  storedTimestampCursorUpperDay,
  storedTimestampPageWindowSql,
  storedTimestampWireRangeSql,
} from "@/db/postgres-utils";
import { internalError } from "@/lib/errors";
import { encodeTimestampKeysetCursor } from "@/lib/keyset-cursor";
import type {
  ListPrivateChannelEventsParams,
  ListProjectPrivateChannelEventsParams,
  PrivateChannelEventPage,
  PrivateChannelEventRepository,
  PrivateChannelEventRow,
  PrivateChannelEventWriteInput,
} from "./private-channel-event.repository";

const EVENT_COLUMNS = `id, organization_id, project_id, instance_id, channel_id,
  sdp_user_id, family, type, status, payload`;
const OCCURRED_INSTANT = "sdp_try_parse_timestamp(occurred_at)";
const CREATED_INSTANT = "sdp_try_parse_timestamp(created_at)";

function mapPrivateChannelEventRow(row: Record<string, unknown>): PrivateChannelEventRow {
  return {
    id: row.id as string,
    organization_id: row.organization_id as string,
    project_id: row.project_id as string,
    instance_id: row.instance_id as string,
    channel_id: (row.channel_id as string | null) ?? null,
    sdp_user_id: (row.sdp_user_id as string | null) ?? null,
    family: row.family as PrivateChannelEventFamily,
    type: row.type as PrivateChannelEventType,
    status: row.status as PrivateChannelEventStatus,
    payload: asPostgresJsonObject(row.payload),
    occurred_at: row.occurred_at as string,
    created_at: row.created_at as string,
  };
}

function bindWriteArgs(input: PrivateChannelEventWriteInput) {
  return [
    input.id,
    input.organizationId,
    input.projectId,
    input.instanceId,
    input.channelId,
    input.sdpUserId,
    input.family,
    input.type,
    input.status,
    JSON.stringify(input.payload),
    input.occurredAt,
    input.createdAt,
  ] as const;
}

async function listEvents(
  db: AppDb,
  params: ListPrivateChannelEventsParams | ListProjectPrivateChannelEventsParams,
  clauses: string[],
  binds: (string | number | string[])[]
): Promise<PrivateChannelEventPage> {
  const { cursor, family, status, type } = params;
  const limit = Math.min(Math.max(params.limit, 1), 100);
  if (family) {
    clauses.push("family = ?");
    binds.push(family);
  }
  if (type) {
    clauses.push("type = ?");
    binds.push(type);
  }
  if (status) {
    clauses.push("status = ?");
    binds.push(status);
  }

  // Keep the original cursor order for pages already started before the rollout.
  const order = cursor?.order ?? "instant";
  const orderKey = order === "legacy" ? "private_channel_events.occurred_at" : OCCURRED_INSTANT;
  // Keep unreadable dates and dates outside the four-digit wire year range
  // in storage. Filter them before LIMIT so they cannot break another page.
  const instantClauses = [
    storedTimestampWireRangeSql("occurred_at"),
    storedTimestampWireRangeSql("created_at"),
  ];
  if (cursor) {
    if (cursor.order === "instant") {
      const upperDay = storedTimestampCursorUpperDay(cursor.value);
      if (upperDay !== undefined) {
        clauses.push("occurred_at < ?");
        binds.push(upperDay);
      }
      instantClauses.push(`(${orderKey}, id) < (sdp_parse_timestamp(?), ?)`);
    } else {
      clauses.push(`(${orderKey}, id) < (?, ?)`);
    }
    binds.push(cursor.value, cursor.id);
  }

  // Estimating the parsed predicates independently can steer the seed toward
  // a bitmap scan and sort. Keep them together so the raw index supplies order.
  clauses.push(`COALESCE(${instantClauses.join(" AND ")}, false)`);

  const where = clauses.join(" AND ");
  const fetchLimit = limit + 1;
  const lowerBound =
    order === "instant"
      ? storedTimestampPageWindowSql("private_channel_events", "occurred_at", where)
      : "";

  const result = await db
    .prepare(
      `SELECT ${EVENT_COLUMNS},
              sdp_format_timestamp(${OCCURRED_INSTANT}) AS occurred_at,
              sdp_format_timestamp(${CREATED_INSTANT}) AS created_at,
              private_channel_events.occurred_at AS raw_occurred_at
       FROM private_channel_events
       WHERE ${where} ${lowerBound}
       ORDER BY ${orderKey} DESC, id DESC
       LIMIT ?`
    )
    .bind(...binds, ...(order === "instant" ? [...binds, fetchLimit] : []), fetchLimit)
    .all<Record<string, unknown> & { id: string; occurred_at: string; raw_occurred_at: string }>();

  const hasMore = result.results.length > limit;
  const page = result.results.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page.map(mapPrivateChannelEventRow),
    nextCursor:
      hasMore && last
        ? encodeTimestampKeysetCursor(
            order === "legacy" ? last.raw_occurred_at : last.occurred_at,
            last.id,
            order
          )
        : null,
    hasMore,
  };
}

export function createPostgresPrivateChannelEventRepository(
  db: AppDb
): PrivateChannelEventRepository {
  return {
    async insert(input) {
      const row = await db
        .prepare(
          `INSERT INTO private_channel_events (
             id, organization_id, project_id, instance_id, channel_id, sdp_user_id,
             family, type, status, payload, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
           RETURNING ${EVENT_COLUMNS}, occurred_at, created_at`
        )
        .bind(...bindWriteArgs(input))
        .first<Record<string, unknown>>();
      if (!row) {
        throw internalError("private_channel_events INSERT ... RETURNING returned no row");
      }
      return mapPrivateChannelEventRow(row);
    },

    async listByChannel(params: ListPrivateChannelEventsParams) {
      // Channel-less rows carry instance-wide context. Lifecycle stays visible to
      // everyone in the channel; anything else (member/error) is only the author's
      // to see, and transfers never belong to a single channel.
      const channelScope =
        params.viewer.scope === "member"
          ? "(channel_id = ? OR (channel_id IS NULL AND (family = 'lifecycle' OR (family <> 'transfer' AND sdp_user_id = ?))))"
          : "(channel_id = ? OR (channel_id IS NULL AND family <> 'transfer'))";
      const clauses = ["instance_id = ?", channelScope];
      const binds: (string | number | string[])[] = [params.instanceId, params.channelId];
      if (params.viewer.scope === "member") {
        binds.push(params.viewer.userId);
      }

      return listEvents(db, params, clauses, binds);
    },

    async listByProject(params: ListProjectPrivateChannelEventsParams) {
      const clauses = ["organization_id = ?", "project_id = ?"];
      const binds: (string | number | string[])[] = [params.organizationId, params.projectId];

      if (params.viewer.scope === "member") {
        // Instance lifecycle context comes with channel membership; a viewer who
        // belongs to no channel only keeps the channel-less events they authored.
        const channelLessScope = params.viewer.channelIds.length
          ? "(family = 'lifecycle' OR sdp_user_id = ?)"
          : "sdp_user_id = ?";
        clauses.push(
          `(channel_id = ANY(?::text[]) OR (channel_id IS NULL AND ${channelLessScope}))`
        );
        binds.push(params.viewer.channelIds, params.viewer.userId);
      }
      return listEvents(db, params, clauses, binds);
    },
  };
}
