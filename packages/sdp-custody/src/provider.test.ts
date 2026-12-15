import type { Address } from "@solana/kit";
import { describe, expect, expectTypeOf, it } from "vitest";
import { type AsyncExecutionComparison, asyncExecutionComparisonSchema } from "#/provider";

describe("asyncExecutionComparisonSchema", () => {
  const payer = "11111111111111111111111111111111";

  it("keeps a validated fee payer typed as a Solana address", () => {
    type Envelope = Extract<AsyncExecutionComparison, { kind: "envelope_mismatch" }>;
    expectTypeOf<Envelope["feePayer"]>().toEqualTypeOf<Address | null>();
  });

  it.each([
    { kind: "matched" },
    { kind: "envelope_mismatch", feePayer: payer, lifetime: null },
    { kind: "envelope_mismatch", feePayer: null, lifetime: "blockhash" },
    { kind: "envelope_mismatch", feePayer: payer, lifetime: "blockhash" },
    { kind: "instruction_mismatch", hasRequestedInstruction: true },
    { kind: "instruction_mismatch", hasRequestedInstruction: false },
  ])("preserves the evidence in %j", (result) => {
    expect(asyncExecutionComparisonSchema.parse(result)).toStrictEqual(result);
  });

  it.each([
    { kind: "matched", hasRequestedInstruction: false },
    { kind: "envelope_mismatch", feePayer: null, lifetime: null },
    { kind: "envelope_mismatch", feePayer: "invalid", lifetime: null },
    { kind: "envelope_mismatch", feePayer: null, lifetime: "nonce" },
    { kind: "instruction_mismatch" },
    { kind: "instruction_mismatch", hasRequestedInstruction: "false" },
  ])("rejects ambiguous or invalid evidence in %j", (result) => {
    expect(asyncExecutionComparisonSchema.safeParse(result).success).toBe(false);
  });
});
