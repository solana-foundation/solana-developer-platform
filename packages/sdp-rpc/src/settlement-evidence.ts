import { z } from "zod";

const rpcInteger = z.union([z.int(), z.bigint()]);
const executionError = z.union([z.null(), z.string(), z.record(z.string(), z.unknown())]);
const tokenAmount = z.object({ amount: z.string(), decimals: rpcInteger });
const tokenBalance = z.object({
  accountIndex: rpcInteger,
  mint: z.string(),
  owner: z.string().optional(),
  uiTokenAmount: tokenAmount,
});

// Kamino receipt valuation and token account creation checks use instructions.
// Preserve their order, grouping, and operands while dropping RPC display fields.
const instruction = z.object({
  programId: z.string(),
  accounts: z.array(z.string()).optional(),
  data: z.string().optional(),
  parsed: z
    .union([
      z.string(),
      z.object({
        type: z.string(),
        info: z.looseObject({ tokenAmount: tokenAmount.optional() }).optional(),
      }),
    ])
    .optional(),
});

/** Value-bearing fields of a finalized jsonParsed receipt. Keep missing evidence distinct. */
export const parsedReceiptEvidence = z
  .object({
    slot: rpcInteger,
    blockTime: rpcInteger.nullish(),
    transaction: z.object({
      signatures: z.array(z.string()).min(1),
      message: z.object({
        accountKeys: z.array(
          z.union([
            z.string(),
            z.object({ pubkey: z.string(), signer: z.boolean(), writable: z.boolean() }),
          ])
        ),
        instructions: z.array(instruction),
        recentBlockhash: z.string(),
      }),
    }),
    meta: z
      .object({
        err: executionError,
        fee: rpcInteger,
        preBalances: z.array(rpcInteger),
        postBalances: z.array(rpcInteger),
        preTokenBalances: z.array(tokenBalance).nullish(),
        postTokenBalances: z.array(tokenBalance).nullish(),
        logMessages: z.array(z.string()).nullish(),
        innerInstructions: z
          .array(z.object({ index: rpcInteger, instructions: z.array(instruction) }))
          .nullish(),
      })
      .nullable(),
  })
  .nullable();

/** Ordered entries used to identify a live redemption cycle at confirmed commitment. */
export const confirmedHistoryEvidence = z.array(
  z
    .object({
      signature: z.string(),
      slot: rpcInteger,
      err: executionError,
      confirmationStatus: z.enum(["confirmed", "finalized"]).nullish(),
    })
    .transform(({ signature, slot, err }) => ({ signature, slot, err }))
);
