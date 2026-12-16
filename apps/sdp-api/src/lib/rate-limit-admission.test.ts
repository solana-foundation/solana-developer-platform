import { describe, expect, it } from "vitest";

import {
  nextAdmissionAt,
  nextAdmissionAtNeverEarlierUnderMoreLoad,
  slidingWindowWeight,
} from "./rate-limit-admission";

describe("slidingWindowWeight", () => {
  it("starts at one and falls to zero across the window", () => {
    expect(slidingWindowWeight(0, 60_000)).toBe(1);
    expect(slidingWindowWeight(30_000, 60_000)).toBe(0.5);
    expect(slidingWindowWeight(60_000, 60_000)).toBe(0);
  });

  it("never goes negative within the window", () => {
    for (let elapsed = 0; elapsed <= 60_000; elapsed += 1_000) {
      expect(slidingWindowWeight(elapsed, 60_000)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("nextAdmissionAt", () => {
  const window = { windowStart: 60_000, windowMs: 60_000, maxRequests: 100 };

  it("waits for the window to end when the current window alone is full", () => {
    expect(nextAdmissionAt({ ...window, admission: { current: 100, previous: 0 } })).toBe(120_000);
  });

  it("admits once the previous window's weighted share leaves room", () => {
    // Room for one: admitted once 100 * weight < 1, i.e. after 99% of the window.
    expect(nextAdmissionAt({ ...window, admission: { current: 99, previous: 100 } })).toBe(
      60_000 + 59_401
    );
  });

  it("admits halfway through when half the previous window must decay", () => {
    expect(nextAdmissionAt({ ...window, admission: { current: 0, previous: 200 } })).toBe(
      60_000 + 30_001
    );
  });

  it("never answers past the window's end", () => {
    expect(
      nextAdmissionAt({ ...window, admission: { current: 99, previous: 1_000_000_000 } })
    ).toBe(120_000);
  });

  it("proves one more admission never moves the answer earlier", () => {
    expect(
      nextAdmissionAtNeverEarlierUnderMoreLoad(
        { windowStart: window.windowStart, windowMs: window.windowMs },
        window.maxRequests,
        40,
        70,
        29
      )
    ).toBe(true);
  });
});
