import { operationSourceSchema as source } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { invalidFields } from "./field-errors";

describe("invalidFields", () => {
  it("keeps sibling errors on the supplied alternative and the full parent path", () => {
    const parsed = z.object({ entries: z.array(z.object({ source })) }).safeParse({
      entries: [{ source: { ownerAddress: 123, unexpected: true } }],
    });
    if (parsed.success) throw new Error("Expected an invalid source");
    expect(invalidFields(parsed.error).details).toMatchObject({
      errors: [
        { path: "entries.0.source.ownerAddress", reason: "invalid_type" },
        { path: "entries.0.source.unexpected", reason: "unrecognized_key" },
      ],
    });
  });

  it.each([{}, { ownerAddress: 123, walletId: 456 }])(
    "keeps one source choice error when the input does not select a branch (%#)",
    (value) => {
      const parsed = z.object({ source }).safeParse({ source: value });
      if (parsed.success) throw new Error("Expected an invalid source");
      expect(invalidFields(parsed.error).details).toMatchObject({
        errors: [
          {
            path: "source",
            reason: "invalid_value",
            message: expect.stringContaining("Choose either"),
          },
        ],
      });
    }
  );

  it("refuses to construct a client error without a validation issue", () => {
    expect(() => invalidFields(new z.ZodError([]))).toThrow(
      "Expected at least one validation issue"
    );
  });
});
