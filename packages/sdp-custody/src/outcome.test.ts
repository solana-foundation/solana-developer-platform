import { SAFE_PROXY_ERROR_CODES } from "@sdp/types/safe-proxy";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  attributeCallError,
  isUnusableCredentialRefusal,
  parseAnswer,
  UnattributedCallError,
  unexpectedAnswer,
} from "#/outcome";

describe("unexpectedAnswer", () => {
  it.each([
    [401, { kind: "credential" }, "refused"],
    [403, { kind: "credential" }, "refused"],
    [429, { kind: "rate_limited" }, "refused"],
    [408, { kind: "provider_fault" }, "unknown"],
    [500, { kind: "provider_fault" }, "unknown"],
    [409, { kind: "conflict", reason: "provider_reported" }, "unknown"],
    [400, { kind: "rejected" }, "refused"],
    [404, { kind: "rejected" }, "refused"],
    [204, { kind: "unreadable_answer" }, "unknown"],
  ] as const)("classifies HTTP %i as %j, outcome %s once attributed", (status, fault, outcome) => {
    const failure = unexpectedAnswer({ status, body: null });

    expect(failure.fault).toStrictEqual(fault);
    expect(failure.httpStatus).toBe(status);
    expect(attributeCallError("fireblocks", "transfer.read", failure).outcome).toBe(outcome);
  });
});

describe("parseAnswer", () => {
  it("refuses a successful answer whose body does not match its schema", () => {
    expect(() =>
      parseAnswer(z.object({ address: z.string() }), { status: 200, body: { address: 7 } })
    ).toThrow(expect.objectContaining({ fault: { kind: "unreadable_answer" }, httpStatus: 200 }));
  });
});

describe("isUnusableCredentialRefusal", () => {
  it("names exactly the Safe Proxy refusals of a credential it cannot use", () => {
    const unusable = SAFE_PROXY_ERROR_CODES.filter((proxyCode) =>
      isUnusableCredentialRefusal(
        new UnattributedCallError({ kind: "refused_by_proxy", proxyCode }, 404)
      )
    );

    expect(unusable.sort()).toEqual(
      ["sdp_safe_proxy_credential_not_found", "sdp_safe_proxy_credential_unusable"].sort()
    );
  });
});
