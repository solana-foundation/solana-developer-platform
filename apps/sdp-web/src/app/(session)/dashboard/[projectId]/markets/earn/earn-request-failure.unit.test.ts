import { describe, expect, it } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import { EarnApiError } from "@/lib/earn-client";
import { EarnRequestNotSentError, earnRequestFailure } from "./earn-request-failure";

const t = (key: MessageKey) => key;

const FAILED = "DashboardEarn.core.actionFailed";
const UNCONFIRMED = "DashboardEarn.core.submitUnconfirmed";
/** Requests that move no money. */
const QUIET = ["prepare", "cancel", "refresh"] as const;

describe("Earn request failures", () => {
  it.each([
    ["the connection drops", new TypeError("Failed to fetch"), FAILED],
    ["the page can't read the answer", new SyntaxError("Unexpected token '<'"), FAILED],
    ["the proxy can't reach SDP", new EarnApiError(500, undefined, "fetch failed"), FAILED],
    [
      "the first attempt is still running",
      new EarnApiError(409, "IDEMPOTENCY_KEY_IN_FLIGHT", "Retry after the Retry-After delay"),
      FAILED,
    ],
    [
      "SDP itself fails",
      new EarnApiError(503, "SERVICE_UNAVAILABLE", "The provider is unavailable."),
      "The provider is unavailable.",
    ],
  ])("says a submission alone is safe to press again when %s", (_when, cause, otherwise) => {
    expect(earnRequestFailure(cause, "submit", t)).toBe(UNCONFIRMED);
    for (const asked of QUIET) expect(earnRequestFailure(cause, asked, t)).toBe(otherwise);
  });

  it.each([
    [new EarnApiError(409, "CONFLICT", "The terms changed."), "The terms changed."],
    [new EarnApiError(401, undefined, "Authentication required"), "Authentication required"],
    [
      new EarnRequestNotSentError("DashboardEarn.intentStorageUnavailable"),
      "DashboardEarn.intentStorageUnavailable",
    ],
  ])("words a refusal the same whatever was asked: %s", (cause, says) => {
    for (const asked of ["submit", ...QUIET] as const) {
      expect(earnRequestFailure(cause, asked, t)).toBe(says);
    }
  });
});
