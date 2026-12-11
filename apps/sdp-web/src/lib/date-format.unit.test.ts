import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dateTimePickerValue,
  formatCalendarDate,
  formatDate,
  formatDateTime,
  formatDateTimeParts,
  parseBrowserDateTimePickerValue,
} from "./date-format";

const MIDDAY_UTC = "2026-11-04T12:00:00.000Z";
const LATE_EVENING_UTC = "2026-11-05T03:00:00.000Z";

afterEach(() => vi.unstubAllEnvs());

describe("date-format", () => {
  it.each([null, undefined, "", "not-a-date", "2026-02-31T12:00:00.000Z"])(
    "leaves %j to the caller's placeholder",
    (iso) => {
      expect(formatDate("en", "UTC", iso)).toBeNull();
      expect(formatDateTimeParts("en", "UTC", iso)).toBeNull();
    }
  );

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

  it("splits the day and time in the viewer's locale and zone", () => {
    const parts = formatDateTimeParts("en", "America/Chicago", LATE_EVENING_UTC);
    expect(parts?.day).toBe("Nov 4, 2026");
    expect(parts?.time).toMatch(/^9:00\sPM$/);
    expect(formatDateTimeParts("fr", "UTC", LATE_EVENING_UTC)).toEqual({
      day: "5 nov. 2026",
      time: "3:00",
    });
  });
});

describe("dashboard date formatting", () => {
  it.each(["2026-09-08 02:13:36", "2026-09-08T02:13:36.123"])(
    "displays a stored legacy timestamp as UTC (%s)",
    (timestamp) => {
      vi.stubEnv("TZ", "Asia/Tokyo");
      const zone = "America/Toronto";
      expect(formatDate("en-US", zone, timestamp)).toBe("Sep 7, 2026");
      expect(formatDateTime("en-US", zone, timestamp)).toMatch(/^Sep 7, 2026, 10:13\sPM$/);
      expect(formatDateTimeParts("en-US", zone, timestamp)).toEqual({
        day: "Sep 7, 2026",
        time: expect.stringMatching(/^10:13\sPM$/),
      });
      expect(dateTimePickerValue(timestamp, zone)).toBe("2026-09-07T22:13");
      expect(parseBrowserDateTimePickerValue(timestamp)).toBeNull();
    }
  );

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
    expect(parseBrowserDateTimePickerValue("2026-03-08T03:30")).toBe("2026-03-08T07:30:00.000Z");
    expect(parseBrowserDateTimePickerValue("2026-03-08T02:30")).toBeNull();
  });
});
