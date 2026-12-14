import { utcTimestampSchema } from "@sdp/types/timestamps";
import { z } from "zod";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/keyset-cursor";

const durablePositionId = z
  .string()
  .min(1)
  .max(128)
  .refine((id) => id === id.toLowerCase());

export interface VaultPositionCursor {
  createdAt: string;
  id: string;
}

export function encodeVaultPositionCursor(createdAt: string, id: string): string {
  return encodeKeysetCursor(createdAt, id);
}

export function decodeVaultPositionCursor(
  cursor: string,
  isDiscoveredId: (id: string) => boolean
): VaultPositionCursor | null {
  const decoded = decodeKeysetCursor(cursor);
  if (!decoded || !utcTimestampSchema.safeParse(decoded.value).success) return null;
  if (!durablePositionId.safeParse(decoded.id).success && !isDiscoveredId(decoded.id)) return null;
  return { createdAt: decoded.value, id: decoded.id };
}
