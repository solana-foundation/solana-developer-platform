export interface KeysetCursor {
  value: string;
  id: string;
}

export type TimestampCursorOrder = "legacy" | "instant";

export interface TimestampKeysetCursor extends KeysetCursor {
  order: TimestampCursorOrder;
}

// Outside the base64url alphabet so an older reader rejects a new cursor
// instead of applying the legacy text order to it during a rolling deploy.
const INSTANT_CURSOR_PREFIX = "v2.";

/** Encode an ordered value and stable row id as an opaque, URL-safe cursor. */
export function encodeKeysetCursor(value: string, id: string): string {
  return btoa(`${value}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode the shared cursor envelope; callers remain responsible for value validation. */
export function decodeKeysetCursor(cursor: string): KeysetCursor | null {
  try {
    const decoded = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const separator = decoded.indexOf("|");
    if (separator <= 0 || separator === decoded.length - 1) return null;
    return { value: decoded.slice(0, separator), id: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

export function encodeTimestampKeysetCursor(
  value: string,
  id: string,
  order: TimestampCursorOrder
): string {
  const envelope = encodeKeysetCursor(value, id);
  return order === "instant" ? `${INSTANT_CURSOR_PREFIX}${envelope}` : envelope;
}

export function decodeTimestampKeysetCursor(cursor: string): TimestampKeysetCursor | null {
  const instant = cursor.startsWith(INSTANT_CURSOR_PREFIX);
  const envelope = decodeKeysetCursor(
    instant ? cursor.slice(INSTANT_CURSOR_PREFIX.length) : cursor
  );
  return envelope && { ...envelope, order: instant ? "instant" : "legacy" };
}
