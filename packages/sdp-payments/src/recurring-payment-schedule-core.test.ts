import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideCollectionSchedule,
  firstDueBoundaryAfterMs,
} from "./recurring-payment-schedule-core";

/** 2026-07-01T10:00:00.000Z, the examples' period start, in epoch ms. */
const PERIOD_START = Date.parse("2026-07-01T10:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

describe("recurring payment schedule core (verified by lsc, exemplified here)", () => {
  it("returns the first boundary strictly after now, one whole period on", () => {
    assert.equal(
      firstDueBoundaryAfterMs(PERIOD_START, DAY_MS, PERIOD_START),
      PERIOD_START + DAY_MS
    );
    assert.equal(
      firstDueBoundaryAfterMs(PERIOD_START, DAY_MS, PERIOD_START + 1),
      PERIOD_START + DAY_MS
    );
    // Three and a half periods late skips the elapsed ones; on a boundary, that
    // boundary has elapsed too.
    assert.equal(
      firstDueBoundaryAfterMs(PERIOD_START, DAY_MS, PERIOD_START + 3.5 * DAY_MS),
      PERIOD_START + 4 * DAY_MS
    );
    assert.equal(
      firstDueBoundaryAfterMs(PERIOD_START, DAY_MS, PERIOD_START + 2 * DAY_MS),
      PERIOD_START + 3 * DAY_MS
    );
    // Before the first due date, the boundary is still one period past it.
    assert.equal(
      firstDueBoundaryAfterMs(PERIOD_START, DAY_MS, PERIOD_START - DAY_MS),
      PERIOD_START + DAY_MS
    );
  });

  it("never schedules a collection before the minimum eligible boundary", () => {
    const minimumMs = PERIOD_START + DAY_MS;
    assert.equal(decideCollectionSchedule(minimumMs - 1, minimumMs, false), "too_early");
    assert.equal(decideCollectionSchedule(minimumMs - 1, minimumMs, true), "scheduled_minimum");
    assert.equal(decideCollectionSchedule(minimumMs, minimumMs, false), "scheduled_requested");
    assert.equal(
      decideCollectionSchedule(minimumMs + DAY_MS, minimumMs, false),
      "scheduled_requested"
    );
  });
});
