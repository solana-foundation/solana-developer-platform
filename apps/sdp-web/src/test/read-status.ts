import type { MatcherFunction } from "@testing-library/react";
import { vi } from "vitest";

const REFRESH_FAILED_PREFIX = "Refresh failed. Last updated ";

/**
 * Matches the line a page shows under data it kept through a failed refresh, in the English
 * catalog, for `findByText` and its kin.
 *
 * @param readOn - The day the kept data was read, as the line writes it ("Nov 30, 2026"), for a
 *   suite that sets the clock with `pinReadClock`; leave it out to accept any time.
 */
export function refreshFailedLine(readOn?: string): MatcherFunction {
  const prefix =
    readOn === undefined ? REFRESH_FAILED_PREFIX : `${REFRESH_FAILED_PREFIX}${readOn}, `;
  return (content) =>
    content.startsWith(prefix) &&
    content.endsWith(".") &&
    content.slice(prefix.length, -1).trim() !== "";
}

/**
 * Sets the clock to `at` for a viewer in UTC, so the day the line names does not depend on the
 * zone the suite runs in. The caller undoes it with `vi.unstubAllEnvs()` and `vi.restoreAllMocks()`.
 *
 * @returns Moves the clock to a later instant, such as the failed refresh.
 */
export function pinReadClock(at: string): (later: string) => void {
  vi.stubEnv("TZ", "UTC");
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(at));
  return (later) => {
    now.mockReturnValue(Date.parse(later));
  };
}
