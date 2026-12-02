import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseAnswer, unexpectedAnswer } from "#/outcome";

describe("unexpectedAnswer", () => {
  it.each([
    [401, "credential", "refused"],
    [403, "credential", "refused"],
    [429, "rate_limited", "refused"],
    [408, "provider_fault", "unknown"],
    [500, "provider_fault", "unknown"],
    [409, "conflict", "unknown"],
    [400, "rejected", "refused"],
    [404, "rejected", "refused"],
    [204, "unreadable_answer", "unknown"],
  ] as const)("classifies HTTP %i as %s, outcome %s", (status, kind, outcome) => {
    expect(unexpectedAnswer({ status, body: null })).toMatchObject({
      kind,
      httpStatus: status,
      outcome,
    });
  });
});

describe("parseAnswer", () => {
  it("refuses a successful answer whose body does not match its schema", () => {
    expect(() =>
      parseAnswer(z.object({ address: z.string() }), { status: 200, body: { address: 7 } })
    ).toThrow(
      expect.objectContaining({
        kind: "unreadable_answer",
        httpStatus: 200,
        outcome: "unknown",
      })
    );
  });
});
