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

// json and base64 receipts carry compiled instructions, which name their program
// and accounts by index. Their stackHeight is an RPC display field.
const compiledInstruction = z.object({
  programIdIndex: rpcInteger,
  accounts: z.array(rpcInteger),
  data: z.string(),
});

/**
 * Value-bearing fields of a finalized json or base64 receipt around its encoded
 * transaction. Custody verification resolves lookup tables from the loaded
 * addresses. A missing execution result stays distinct from a successful one.
 */
function encodedReceiptEvidence<Transaction extends z.ZodType>(transaction: Transaction) {
  return z
    .object({
      slot: rpcInteger,
      blockTime: rpcInteger.nullish(),
      transaction,
      meta: z
        .object({
          err: executionError.optional(),
          fee: rpcInteger,
          preBalances: z.array(rpcInteger),
          postBalances: z.array(rpcInteger),
          preTokenBalances: z.array(tokenBalance).nullish(),
          postTokenBalances: z.array(tokenBalance).nullish(),
          logMessages: z.array(z.string()).nullish(),
          innerInstructions: z
            .array(z.object({ index: rpcInteger, instructions: z.array(compiledInstruction) }))
            .nullish(),
          loadedAddresses: z
            .object({ writable: z.array(z.string()), readonly: z.array(z.string()) })
            .nullish(),
        })
        .nullable(),
    })
    .nullable();
}

const jsonReceiptEvidence = encodedReceiptEvidence(
  z.object({
    signatures: z.array(z.string()).min(1),
    message: z.object({
      accountKeys: z.array(z.string()),
      instructions: z.array(compiledInstruction),
      recentBlockhash: z.string(),
    }),
  })
);

/** The signed wire transaction carries its signatures and message bytes. */
const base64ReceiptEvidence = encodedReceiptEvidence(z.tuple([z.string(), z.literal("base64")]));

/** The encodings a `getTransaction` read can request. */
type ReceiptEncoding = "base58" | "base64" | "json" | "jsonParsed";

/**
 * The evidence independent providers must agree on for a finalized
 * `getTransaction` read. A read without an encoding gets the RPC default, json.
 *
 * @param encoding - The `encoding` the read requested, if any.
 * @returns The receipt projection, or undefined to compare the whole receipt.
 * @throws Error for an encoding `getTransaction` does not accept.
 */
export function receiptEvidence(encoding: ReceiptEncoding | undefined) {
  switch (encoding) {
    case "jsonParsed":
      return parsedReceiptEvidence;
    case undefined:
    case "json":
      return jsonReceiptEvidence;
    case "base64":
      return base64ReceiptEvidence;
    case "base58":
      // No settlement read requests base58, so it compares the whole receipt.
      return undefined;
    default: {
      const unknownEncoding: never = encoding;
      throw new Error(`Unknown receipt encoding: ${String(unknownEncoding)}`);
    }
  }
}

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
