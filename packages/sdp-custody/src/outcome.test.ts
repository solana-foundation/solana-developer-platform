import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseAnswer, unexpectedAnswer } from "#/outcome";

describe("unexpectedAnswer", () => {
  it.each([
    [401, "credential", false],
    [403, "credential", false],
    [429, "rate_limited", false],
    [408, "provider_fault", true],
    [500, "provider_fault", true],
    [409, "conflict", true],
    [400, "rejected", false],
    [404, "rejected", false],
    [204, "unreadable_answer", true],
  ] as const)("classifies HTTP %i as %s", (status, kind, mayHaveExecuted) => {
    expect(unexpectedAnswer({ status, body: null })).toMatchObject({
      kind,
      httpStatus: status,
      mayHaveExecuted,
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
        mayHaveExecuted: true,
      })
    );
  });
});
