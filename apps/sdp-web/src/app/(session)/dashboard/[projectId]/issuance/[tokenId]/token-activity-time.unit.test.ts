import { afterEach, describe, expect, it, vi } from "vitest";
import { formatActivityTimestamp, formatDate } from "./token-management-workspace.utils";

afterEach(() => vi.unstubAllEnvs());

describe("issuance activity timestamps", () => {
  it("interprets timezone-less SQL audit timestamps as UTC", () => {
    vi.stubEnv("TZ", "America/Toronto");
    for (const format of [formatActivityTimestamp, formatDate]) {
      expect(format("2026-09-08 02:13:36", "en")).toBe(format("2026-09-08T02:13:36Z", "en"));
    }
    // The same instant, pinned: 02:13:36 UTC reads as Sep 7 on a Toronto
    // clock, one day behind the SQL row's own date. The equivalence above
    // would agree with itself on whatever the formatter prints, so this
    // literal is what fails if the rendering itself breaks.
    expect(formatDate("2026-09-08 02:13:36", "en")).toBe("Sep 07, 2026");
  });

  it("preserves explicit offsets and handles missing or invalid timestamps", () => {
    expect(formatDate("2026-09-08T18:13:36-04:00", "en")).toBe(
      formatDate("2026-09-08T22:13:36Z", "en")
    );
    expect(formatDate(null, "en")).toBe("—");
    expect(formatDate("not a date", "en")).toBe("not a date");
  });
});
