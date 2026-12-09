import { parseStoredTimestamp } from "@sdp/types/timestamps";

export function toTitleCase(value: string): string {
  return value
    .replace(/_/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((segment) => segment[0]?.toUpperCase() + segment.slice(1))
    .join(" ");
}

export function formatRelativeTime(value: string, locale?: string): string {
  const dateMs = parseStoredTimestamp(value);
  if (Number.isNaN(dateMs)) {
    return "—";
  }

  const diffMs = dateMs - Date.now();
  const diffMinutes = Math.round(diffMs / 60_000);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" });

  if (Math.abs(diffMinutes) < 60) {
    return formatter.format(diffMinutes, "minute");
  }

  const diffHours = Math.round(diffMinutes / 60);
  if (Math.abs(diffHours) < 24) {
    return formatter.format(diffHours, "hour");
  }

  const diffDays = Math.round(diffHours / 24);
  return formatter.format(diffDays, "day");
}

export function readTransactionParam(
  params: Record<string, unknown>,
  key: string
): string | number | null {
  const value = params[key];
  return typeof value === "string" || typeof value === "number" ? value : null;
}
