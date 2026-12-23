import { z } from "zod";

const legacyUtcTimestamp = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const explicitOffsetDateTimeSchema = z.iso.datetime({ offset: true });
const earliestTimestampMs = Date.parse("0001-01-01T00:00:00.000Z");
const latestTimestampMs = Date.parse("9999-12-31T23:59:59.999Z");

/** A calendar day whose UTC bounds fit the supported timestamp range. */
export const utcDaySchema = z.iso
  .date()
  .refine((day) => day >= "0001-01-01", "Date must be within years 0001 to 9999.");

/** An explicit-offset timestamp before normalization or request fingerprinting. */
export const offsetTimestampSchema = explicitOffsetDateTimeSchema.refine((value) => {
  const timestampMs = Date.parse(value);
  return timestampMs >= earliestTimestampMs && timestampMs <= latestTimestampMs;
}, "UTC timestamp must be within years 0001 to 9999.");

export const utcTimestampSchema = z.iso.datetime({ precision: 3 });

/** Accepts an explicit offset and serializes the instant at SDP's wire precision. */
export const timestampInputSchema = offsetTimestampSchema.transform((value) =>
  new Date(value).toISOString()
);

/**
 * Parses a known SDP storage value, including legacy UTC strings with no offset.
 * Returns NaN for malformed values. Use timestampInputSchema for caller input.
 */
export function parseStoredTimestamp(value: string): number {
  const timestamp = legacyUtcTimestamp.test(value) ? `${value.replace(" ", "T")}Z` : value;
  const parsed = explicitOffsetDateTimeSchema.safeParse(timestamp);
  return parsed.success ? Date.parse(parsed.data) : Number.NaN;
}

/** Accept stored text and native timestamptz dates. Null has no cutoff. Invalid values fail closed. */
export function isStoredDeadlineReached(value: string | Date | null, nowMs: number): boolean {
  if (value === null) return false;
  const deadline = typeof value === "string" ? parseStoredTimestamp(value) : value.getTime();
  return !(deadline > nowMs);
}

/** Serializes a stored SDP instant in UTC. Throws for malformed data. */
export function normalizeStoredTimestamp(value: string): string {
  return new Date(parseStoredTimestamp(value)).toISOString();
}

export function normalizeNullableStoredTimestamp(value: string | null): string | null {
  return value === null ? null : normalizeStoredTimestamp(value);
}
