import type { ApiKeyStatus } from "@sdp/types/api-keys";
import { parseStoredTimestamp } from "@sdp/types/timestamps";

export function isRotationDeadlineReached(
  rotationDeadline: string | null | undefined,
  now: number
): boolean {
  if (!rotationDeadline) {
    return false;
  }

  const deadline = parseStoredTimestamp(rotationDeadline);
  // Rotation deadlines are generated internally as ISO timestamps. Fail closed
  // if persisted data is malformed rather than silently keeping the key active.
  return !Number.isFinite(deadline) || deadline <= now;
}

/** The live `api_keys` columns that decide whether a key may still authenticate. */
export interface ApiKeyLifecycleColumns {
  status: ApiKeyStatus;
  expires_at: string | null;
  rotation_deadline: string | null;
}

/**
 * Why a key's live row can no longer authenticate, or null while it can: it
 * must be `active`, not past its expiry, and not past its rotation grace
 * period (a rotated key stays `active` in the row and is retired by the
 * deadline alone). Every live re-check of a key applies this one predicate.
 */
export function apiKeyRowRefusal(
  row: ApiKeyLifecycleColumns,
  now: number
): "revoked" | "expired" | null {
  if (row.status === "expired") {
    return "expired";
  }
  if (row.status !== "active") {
    return "revoked";
  }
  if (row.expires_at !== null) {
    // Like the rotation deadline below: a malformed expiry fails closed.
    const expiresAt = parseStoredTimestamp(row.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt < now) {
      return "expired";
    }
  }
  if (isRotationDeadlineReached(row.rotation_deadline, now)) {
    return "expired";
  }
  return null;
}

/**
 * A key's status as the lifecycle reads it: a stored `active` key past its
 * expiry or rotation deadline is `expired`.
 */
export function apiKeyLifecycleStatus(row: ApiKeyLifecycleColumns, now: number): ApiKeyStatus {
  return row.status === "active" && apiKeyRowRefusal(row, now) === "expired"
    ? "expired"
    : row.status;
}
