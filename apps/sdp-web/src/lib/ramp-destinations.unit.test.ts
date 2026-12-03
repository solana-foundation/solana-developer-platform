import {
  checkRampDestination,
  isTrustedRampDestination,
  MOONPAY_HOSTED_APPROVED_HOSTS,
} from "@sdp/types/ramp-destinations";
import { describe, expect, it } from "vitest";

/**
 * The trust model every ramp navigation and embedded widget URL goes through
 * (`packages/sdp-types/src/ramp-destinations.ts`), exercised from the
 * dashboard where `moonpay-ramp-frame.tsx` applies it.
 */
describe("checkRampDestination", () => {
  it("accepts HTTPS URLs on approved provider hosts only", () => {
    expect(
      checkRampDestination("https://buy-sandbox.moonpay.com/x", MOONPAY_HOSTED_APPROVED_HOSTS)
    ).toEqual({ ok: true, url: new URL("https://buy-sandbox.moonpay.com/x") });
    expect(
      checkRampDestination("https://evil.example.net/x", MOONPAY_HOSTED_APPROVED_HOSTS)
    ).toMatchObject({ ok: false, reason: "host_not_approved" });
    expect(
      checkRampDestination("http://buy.moonpay.com/x", MOONPAY_HOSTED_APPROVED_HOSTS)
    ).toMatchObject({ ok: false, reason: "insecure_scheme" });
  });

  it.each([
    ["insecure_scheme", "javascript:alert(1)"],
    ["insecure_scheme", "data:text/html,<script>alert(1)</script>"],
    ["insecure_scheme", "blob:https://buy.moonpay.com/uuid"],
    ["insecure_scheme", "http://kyc.provider.example.com/session/123"],
    ["protocol_relative", "//kyc.provider.example.com/session/123"],
    ["embedded_credentials", "https://user:pass@kyc.provider.example.com/"],
    ["not_a_url", ""],
    ["not_a_url", "   "],
  ] as const)("rejects %s: %s", (reason, url) => {
    expect(checkRampDestination(url, null)).toMatchObject({ ok: false, reason });
    expect(isTrustedRampDestination(url, null)).toBe(false);
  });

  it("fails closed on an empty host allowlist and matches hosts case-insensitively", () => {
    expect(checkRampDestination("https://buy.moonpay.com/x", [])).toMatchObject({
      ok: false,
      reason: "host_not_approved",
    });
    expect(
      isTrustedRampDestination("https://BUY.MOONPAY.COM/x", MOONPAY_HOSTED_APPROVED_HOSTS)
    ).toBe(true);
  });
});
