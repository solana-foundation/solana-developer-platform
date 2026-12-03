import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  firstCollectionDueAfterMs,
  minimumCollectionDueAtMs,
  resolveCollectionScheduleMs,
} from "./recurring-collection-timing";
import {
  firstRecurringPaymentDueAfter,
  nextRecurringPaymentCollectionDueAt,
  resolveRecurringPaymentCollectionSchedule,
} from "./recurring-payment-lifecycle";

const PERIOD_START = "2026-07-01T10:00:00.000Z";
const PERIOD_START_MS = Date.parse(PERIOD_START);
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The universal properties of these functions are *proved* with LemmaScript
 * (see recurring-collection-timing.ts and VERIFICATION.md); these are example
 * cases only — pins for the wrappers' fallback behavior and readable anchors
 * for the verified contracts.
 */
describe("verified collection timing core (examples)", () => {
  it("puts the minimum exactly one period after the period start", () => {
    assert.equal(minimumCollectionDueAtMs(PERIOD_START_MS, DAY_MS), PERIOD_START_MS + DAY_MS);
  });

  it("lands the first boundary after now on the period grid", () => {
    // Three and a half periods late: after now, still on the anchor's grid.
    const now = PERIOD_START_MS + (3.5 * DAY_MS);
    const due = firstCollectionDueAfterMs(PERIOD_START_MS, DAY_MS, now);
    assert.equal(due > now, true);
    assert.equal((due - PERIOD_START_MS) % DAY_MS, 0);
    // Exactly due now: the next boundary, one period on.
    assert.equal(firstCollectionDueAfterMs(PERIOD_START_MS, DAY_MS, PERIOD_START_MS), PERIOD_START_MS + DAY_MS);
  });

  it("never admits a collection before the minimum", () => {
    const minimumDueAtMs = PERIOD_START_MS + DAY_MS;
    assert.deepEqual(resolveCollectionScheduleMs({ requestedDueAtMs: minimumDueAtMs - 1, clampToMinimum: false }, minimumDueAtMs), {
      admitted: false,
      nextCollectionDueAtMs: minimumDueAtMs,
      minimumDueAtMs,
      clamped: false,
    });
    assert.deepEqual(resolveCollectionScheduleMs({ requestedDueAtMs: minimumDueAtMs - 1, clampToMinimum: true }, minimumDueAtMs), {
      admitted: true,
      nextCollectionDueAtMs: minimumDueAtMs,
      minimumDueAtMs,
      clamped: true,
    });
    assert.deepEqual(resolveCollectionScheduleMs({ requestedDueAtMs: null, clampToMinimum: false }, minimumDueAtMs), {
      admitted: true,
      nextCollectionDueAtMs: minimumDueAtMs,
      minimumDueAtMs,
      clamped: false,
    });
    assert.deepEqual(resolveCollectionScheduleMs({ requestedDueAtMs: minimumDueAtMs, clampToMinimum: false }, minimumDueAtMs), {
      admitted: true,
      nextCollectionDueAtMs: minimumDueAtMs,
      minimumDueAtMs,
      clamped: false,
    });
  });
});

describe("wrapper fallback behavior (outside the verified contracts)", () => {
  it("keeps non-positive and fractional periods on the pre-verification arithmetic", () => {
    // A zero period leaves the anchor unchanged; a negative one moves back;
    // a fractional one rounds through the legacy formula rather than the
    // verified integer core.
    assert.equal(nextRecurringPaymentCollectionDueAt(PERIOD_START, 0), PERIOD_START);
    assert.equal(
      nextRecurringPaymentCollectionDueAt(PERIOD_START, -24),
      "2026-06-30T10:00:00.000Z"
    );
    const fractionalPeriodMs = 1e-7 * 60 * 60 * 1000;
    assert.equal(
      nextRecurringPaymentCollectionDueAt(PERIOD_START, 1e-7),
      new Date(PERIOD_START_MS + fractionalPeriodMs).toISOString()
    );
    assert.equal(
      firstRecurringPaymentDueAfter(PERIOD_START, 1e-7, new Date(PERIOD_START)),
      new Date(PERIOD_START_MS + fractionalPeriodMs).toISOString()
    );
  });

  it("throws on an unparseable date, as before the verified core", () => {
    assert.throws(() => nextRecurringPaymentCollectionDueAt("not-a-date", 24), RangeError);
    assert.throws(() => firstRecurringPaymentDueAfter("not-a-date", 24, new Date()), RangeError);
  });

  it("keeps a zero period on the pre-verification schedule decision", () => {
    // With a zero period the minimum is the period start itself, and the
    // pre-verification comparison decides — none of this reaches the core.
    assert.deepEqual(
      resolveRecurringPaymentCollectionSchedule({
        request: { kind: "next_period" },
        periodStartAt: PERIOD_START,
        periodHours: 0,
      }),
      { kind: "scheduled", nextCollectionDueAt: PERIOD_START, minimumDueAt: PERIOD_START, clamped: false }
    );
    assert.deepEqual(
      resolveRecurringPaymentCollectionSchedule({
        request: { kind: "requested", dueAt: "2026-07-01T09:00:00.000Z", clampToMinimum: true },
        periodStartAt: PERIOD_START,
        periodHours: 0,
      }),
      { kind: "scheduled", nextCollectionDueAt: PERIOD_START, minimumDueAt: PERIOD_START, clamped: true }
    );
    assert.deepEqual(
      resolveRecurringPaymentCollectionSchedule({
        request: { kind: "requested", dueAt: "2026-07-01T09:00:00.000Z", clampToMinimum: false },
        periodStartAt: PERIOD_START,
        periodHours: 0,
      }),
      { kind: "too_early", minimumDueAt: PERIOD_START }
    );
    assert.deepEqual(
      resolveRecurringPaymentCollectionSchedule({
        request: { kind: "requested", dueAt: "2026-07-01T11:00:00.000Z", clampToMinimum: false },
        periodStartAt: PERIOD_START,
        periodHours: 0,
      }),
      {
        kind: "scheduled",
        nextCollectionDueAt: "2026-07-01T11:00:00.000Z",
        minimumDueAt: PERIOD_START,
        clamped: false,
      }
    );
  });
});
