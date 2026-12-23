/*
 * Locale-aware date formatting for display, in the viewer's zone (`useTimeZone` or
 * `getRequestTimeZone`), so the server render and hydration agree. Missing or unparseable input
 * is null, so the caller shows its own translated placeholder. Formatters are cached per locale,
 * zone and style. Known legacy SDP timestamp values are read as UTC.
 */

import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";

type Timestamp = number | string | null | undefined;

const STYLE_OPTIONS = {
  date: { dateStyle: "medium" },
  time: { hour: "numeric", minute: "2-digit" },
  dayAndTime: { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  dateTime: { dateStyle: "medium", timeStyle: "short" },
  dateTimeWithZone: {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

type DateFormatStyle = keyof typeof STYLE_OPTIONS;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(locale: string, timeZone: string, style: DateFormatStyle): Intl.DateTimeFormat {
  const key = `${locale}|${timeZone}|${style}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(locale, { ...STYLE_OPTIONS[style], timeZone });
    formatters.set(key, found);
  }
  return found;
}

function timestampMilliseconds(timestamp: Timestamp): number | null {
  if (timestamp === null || timestamp === undefined) return null;
  const time = typeof timestamp === "number" ? timestamp : parseStoredTimestamp(timestamp);
  return Number.isNaN(new Date(time).getTime()) ? null : time;
}

function format(locale: string, timeZone: string, timestamp: Timestamp, style: DateFormatStyle) {
  const time = timestampMilliseconds(timestamp);
  return time === null ? null : formatter(locale, timeZone, style).format(time);
}

/** The day in the viewer's zone, in the locale's medium form ("Nov 4, 2026"). */
export function formatDate(locale: string, timeZone: string, timestamp: Timestamp): string | null {
  return format(locale, timeZone, timestamp, "date");
}

/** The day and the minute in the viewer's zone ("Nov 4, 2026, 9:36 AM"). */
export function formatDateTime(
  locale: string,
  timeZone: string,
  timestamp: Timestamp
): string | null {
  return format(locale, timeZone, timestamp, "dateTime");
}

/** The day and the minute with no year ("Nov 4, 9:36 AM"), for a moment that is never far off. */
export function formatDayAndTime(
  locale: string,
  timeZone: string,
  timestamp: Timestamp
): string | null {
  return format(locale, timeZone, timestamp, "dayAndTime");
}

/** Local date and time for displays that render the two on separate lines. */
export function formatDateTimeParts(
  locale: string,
  timeZone: string,
  timestamp: Timestamp
): { day: string; time: string } | null {
  const time = timestampMilliseconds(timestamp);
  if (time === null) return null;
  return {
    day: formatter(locale, timeZone, "date").format(time),
    time: formatter(locale, timeZone, "time").format(time),
  };
}

/** The date and time with a zone label, for clocks shown as deadlines. */
export function formatDateTimeWithZone(
  locale: string,
  timeZone: string,
  timestamp: Timestamp
): string | null {
  return format(locale, timeZone, timestamp, "dateTimeWithZone");
}

const calendarDateSchema = z.iso.date();

/** A calendar date has the same day in every time zone. */
export function formatCalendarDate(locale: string, value: string): string | null {
  const date = calendarDateSchema.safeParse(value);
  return date.success ? formatDate(locale, "UTC", `${date.data}T00:00:00.000Z`) : null;
}

/** The local wall time to give a date-time picker for an existing timestamp. */
export function dateTimePickerValue(timestamp: number | string, timeZone: string): string {
  const time = timestampMilliseconds(timestamp);
  if (time === null) return "";
  const parts = new Intl.DateTimeFormat("en-US-u-nu-latn", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(time);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${String(fields.year).padStart(4, "0")}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`;
}

/** Resolves a picker value in the browser's zone at the time the viewer selects it. */
export function parseBrowserDateTimePickerValue(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Date rolls nonexistent wall times forward during a daylight-saving transition.
  return dateTimePickerValue(date.getTime(), timeZone) === value ? date.toISOString() : null;
}
