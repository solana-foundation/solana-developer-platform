import type { MatcherFunction } from "@testing-library/react";

const REFRESH_FAILED_PREFIX = "Refresh failed. Last updated ";

/**
 * Matches the line a page shows under data it kept through a failed refresh, in the English
 * catalog, for `findByText` and its kin.
 *
 * @param readOn - The day the kept data was read, as the line writes it ("Nov 30, 2026"), for a
 *   suite that sets the clock; leave it out to accept any time.
 */
export function refreshFailedLine(readOn?: string): MatcherFunction {
  const prefix =
    readOn === undefined ? REFRESH_FAILED_PREFIX : `${REFRESH_FAILED_PREFIX}${readOn}, `;
  return (content) =>
    content.startsWith(prefix) &&
    content.endsWith(".") &&
    content.slice(prefix.length, -1).trim() !== "";
}
