import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDate } from "./token-management-workspace.utils";

afterEach(() => vi.unstubAllEnvs());

describe("issuance activity timestamps", () => {
  it("interprets timezone-less SQL audit timestamps as UTC", () => {
    vi.stubEnv("TZ", "America/Toronto");
    expect(formatDate("2026-09-08 02:13:36", "en")).toBe(formatDate("2026-09-08T02:13:36Z", "en"));
    // The same instant, pinned: 02:13:36 UTC reads as Sep 7 on a Toronto
    // clock, one day behind the SQL row's own date. The equivalence above
    // would agree with itself on whatever the formatter prints, so this
    // literal is what fails if the rendering itself breaks.
    expect(formatDate("2026-09-08 02:13:36", "en")).toBe("Sep 07, 2026");
  });

  it("preserves explicit offsets and handles missing or invalid timestamps", () => {
    vi.stubEnv("TZ", "America/Toronto");
    // Pinned where an offset moves the date across midnight on a Toronto
    // clock: 01:30 -04:00 is Sep 9 in Toronto, but reads as Sep 8 if the
    // offset is dropped (parsed as UTC) or applied with a flipped sign. The
    // equivalence below alone would agree with itself under both bugs.
    expect(formatDate("2026-09-09T01:30:00-04:00", "en")).toBe("Sep 09, 2026");
    expect(formatDate("2026-09-08T18:13:36-04:00", "en")).toBe(
      formatDate("2026-09-08T22:13:36Z", "en")
    );
    expect(formatDate(null, "en")).toBe("—");
    expect(formatDate("not a date", "en")).toBe("not a date");
  });
});
