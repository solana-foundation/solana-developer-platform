import { parseStoredTimestamp, utcTimestampSchema } from "@sdp/types/timestamps";
import { z } from "zod";
import type {
  EarnPositionPageKey,
  EarnPositionPageOrder,
  EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
import {
  decodeTimestampKeysetCursor,
  encodeTimestampKeysetCursor,
  type TimestampCursorOrder,
} from "@/lib/keyset-cursor";

const UNREADABLE_POSITION_CLOCK = "unknown";
const durablePositionId = z
  .string()
  .min(1)
  .max(128)
  .refine((id) => id === id.toLowerCase());

export interface VaultPositionCursor extends EarnPositionPageKey {
  order: TimestampCursorOrder;
}

export function encodeVaultPositionCursor(
  { createdAt, id }: EarnPositionPageKey,
  order: TimestampCursorOrder
): string {
  return encodeTimestampKeysetCursor(createdAt ?? UNREADABLE_POSITION_CLOCK, id, order);
}

export function decodeVaultPositionCursor(
  cursor: string,
  isDiscoveredId: (id: string) => boolean
): VaultPositionCursor | null {
  const decoded = decodeTimestampKeysetCursor(cursor);
  if (
    !decoded ||
    (!durablePositionId.safeParse(decoded.id).success && !isDiscoveredId(decoded.id))
  ) {
    return null;
  }
  const { value, id, order } = decoded;
  if (order === "legacy") {
    // Older writers could put a noncanonical stored clock in the envelope.
    return { createdAt: value, id, order };
  }
  if (value === UNREADABLE_POSITION_CLOCK) return { createdAt: null, id, order };
  return utcTimestampSchema.safeParse(value).success ? { createdAt: value, id, order } : null;
}

/** Compare page keys so a descending walk reaches unreadable clocks last. */
export function compareEarnPositionKeys(
  left: EarnPositionPageKey,
  right: EarnPositionPageKey
): number {
  if (left.createdAt === right.createdAt) {
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  }
  if (left.createdAt === null) return -1;
  if (right.createdAt === null) return 1;
  return left.createdAt < right.createdAt ? -1 : 1;
}

/** Preserve an unknown creation clock without hiding a holding. */
export function earnPositionTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const instant = parseStoredTimestamp(value);
  if (!Number.isFinite(instant)) return null;
  const formatted = new Date(instant).toISOString();
  return utcTimestampSchema.safeParse(formatted).success ? formatted : null;
}

/** Use the database projection when present, preserving its unknown clock. */
export function earnPositionPageKey(
  row: Pick<EarnReadablePositionRow, "created_at" | "cursor_created_at" | "id">,
  order: EarnPositionPageOrder = "instant"
): EarnPositionPageKey {
  switch (order) {
    case "id":
      return { id: row.id, createdAt: null };
    case "legacy":
      return { id: row.id, createdAt: row.created_at };
    case "instant": {
      const createdAt =
        row.cursor_created_at === undefined
          ? earnPositionTimestamp(row.created_at)
          : row.cursor_created_at;
      return { id: row.id, createdAt };
    }
    default: {
      const exhaustive: never = order;
      throw new Error(`Unknown Earn position page order: ${exhaustive}`);
    }
  }
}
