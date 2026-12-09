import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dateTimePickerValue,
  formatCalendarDate,
  formatDate,
  formatDateTime,
  parseBrowserDateTimePickerValue,
} from "./date-format";

const MIDDAY_UTC = "2026-11-04T12:00:00.000Z";
const LATE_EVENING_UTC = "2026-11-05T03:00:00.000Z";

afterEach(() => vi.unstubAllEnvs());

describe("date-format", () => {
  it.each([null, undefined, "", "not-a-date"])("leaves %j to the caller's placeholder", (iso) => {
    expect(formatDate("en", "UTC", iso)).toBeNull();
  });

  it("formats in the locale it is given, each locale and style apart", () => {
    expect(formatDate("en", "UTC", MIDDAY_UTC)).toBe("Nov 4, 2026");
    expect(formatDate("fr", "UTC", MIDDAY_UTC)).toBe("4 nov. 2026");
    expect(formatDateTime("en", "UTC", MIDDAY_UTC)).toMatch(/^Nov 4, 2026, 12:00\sPM$/);
  });

  it("formats in the zone it is given, not the environment's", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    expect(formatDate("en", "America/Chicago", LATE_EVENING_UTC)).toBe("Nov 4, 2026");
    expect(formatDate("en", "UTC", LATE_EVENING_UTC)).toBe("Nov 5, 2026");
    expect(formatDateTime("en", "America/Chicago", MIDDAY_UTC)).toMatch(/^Nov 4, 2026, 6:00\sAM$/);
  });
});

describe("dashboard date formatting", () => {
  it("displays legacy SQL timestamps as UTC instants in another viewer zone", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const legacy = "2026-09-08 02:13:36";
    const current = "2026-09-08T02:13:36.000Z";
    expect(formatDate("en-US", "UTC", legacy)).toBe("Sep 8, 2026");
    expect(formatDate("en-US", "America/Toronto", legacy)).toBe("Sep 7, 2026");
    expect(formatDateTime("en-US", "America/Toronto", legacy)).toBe(
      formatDateTime("en-US", "America/Toronto", current)
    );
  });

  it("preserves offsets, calendar dates and the Unix epoch", () => {
    expect(formatDate("en-US", "America/Toronto", "2026-09-09T01:30:00-04:00")).toBe("Sep 9, 2026");
    expect(formatCalendarDate("en-US", "2026-09-08")).toBe("Sep 8, 2026");
    expect(formatCalendarDate("en-US", "2026-09-31")).toBeNull();
    expect(formatDate("en-US", "UTC", 0)).toBe("Jan 1, 1970");
    expect(formatDate("en-US", "UTC", "not a date")).toBeNull();
  });

  it("round-trips an expiry selected in the browser's zone and rejects a DST gap", () => {
    vi.stubEnv("TZ", "America/Toronto");
    const zone = "America/Toronto";
    expect(dateTimePickerValue("2026-03-08T07:30:00.000Z", zone)).toBe("2026-03-08T03:30");
    expect(parseBrowserDateTimePickerValue("2026-03-08T03:30", zone)).toBe(
      "2026-03-08T07:30:00.000Z"
    );
    expect(parseBrowserDateTimePickerValue("2026-03-08T02:30", zone)).toBeNull();
  });
});
