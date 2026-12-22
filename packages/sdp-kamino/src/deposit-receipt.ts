import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { formatDecimalAmount, MAX_TOKEN_BASE_UNITS, parseDecimalAmount } from "@sdp/solana/amount";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { type GetTransactionApi, getBase58Encoder, type Rpc, signature } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { z } from "zod";
import { kaminoClusterConfig } from "./programs";
import type { KaminoRuntime } from "./types";
import { KVAULT_DISCRIMINATORS } from "./vault-instruction";

export interface KaminoDepositReceiptInput {
  signature: string;
  vault: string;
  owner: string;
  tokenMint: string;
  shareMint: string;
  requestedAmount: string;
}

export interface KaminoDepositReceipt {
  amount: string;
  sharesOut: string;
}

// Kit may return RPC integers as bigint. Reject strings and lossy coercions.
const byte = z.number().or(z.bigint()).transform(Number).pipe(z.int().min(0).max(255));
const atoms = z
  .string()
  .regex(/^\d{1,20}$/)
  .transform(BigInt)
  .pipe(z.bigint().max(MAX_TOKEN_BASE_UNITS));
const balance = z.object({
  accountIndex: byte,
  mint: z.string(),
  owner: z.string().optional(),
  uiTokenAmount: z.object({ decimals: byte }),
});
const outerInstruction = z.object({
  programId: z.string(),
  data: z.string().optional(),
  accounts: z.array(z.string()).optional(),
});
const innerInstruction = z.object({ programId: z.string(), parsed: z.unknown().optional() });
const depositReceipt = z.object({
  meta: z.object({
    err: z.null(),
    preTokenBalances: z.array(balance),
    postTokenBalances: z.array(balance),
    innerInstructions: z.array(z.object({ index: byte, instructions: z.array(innerInstruction) })),
  }),
  transaction: z.object({
    signatures: z.array(z.string()),
    message: z.object({
      accountKeys: z.array(z.object({ pubkey: z.string(), signer: z.boolean() })),
      instructions: z.array(outerInstruction),
    }),
  }),
});

const transfer = { source: z.string(), destination: z.string(), authority: z.string() };
const mintTo = {
  mint: z.string(),
  account: z.string(),
  mintAuthority: z.string(),
  source: z.never().optional(),
};
const unchecked = { amount: atoms, tokenAmount: z.never().optional() };
const checked = {
  tokenAmount: z.object({ amount: atoms, decimals: byte }),
  amount: z.never().optional(),
};
const tokenInstruction = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("transfer"),
    info: z.object({ ...transfer, mint: z.string().optional(), ...unchecked }),
  }),
  z.object({
    type: z.literal(["transferChecked", "transferCheckedWithFee"]),
    info: z.object({ ...transfer, mint: z.string(), ...checked }),
  }),
  z.object({ type: z.literal("mintTo"), info: z.object({ ...mintTo, ...unchecked }) }),
  z.object({ type: z.literal("mintToChecked"), info: z.object({ ...mintTo, ...checked }) }),
]);

// Deposits can also invoke unrelated token instructions for reserve maintenance.
const tokenAccounts = z.object({
  type: z.string(),
  info: z.object({ source: z.string().optional(), mint: z.string().optional() }),
});

function depositTokenInstructions(
  instructions: z.infer<typeof innerInstruction>[],
  programs: readonly string[],
  source: string,
  shareMint: string
) {
  const tokens = [];
  for (const { programId, parsed } of instructions) {
    if (!programs.includes(programId)) continue;
    const token = tokenInstruction.safeParse(parsed);
    if (token.success) {
      tokens.push({ programId, token: token.data });
      continue;
    }
    // Never ignore an invalid second debit or share mint in an otherwise valid sum.
    const other = tokenAccounts.safeParse(parsed);
    if (!other.success || other.data.info.source === source || other.data.info.mint === shareMint)
      return null;
  }
  return tokens;
}

function tokenDecimals(
  receipt: z.infer<typeof depositReceipt>,
  account: string,
  mint: string,
  owner: string
): number | null {
  const { meta, transaction } = receipt;
  const accountIndex = transaction.message.accountKeys.findIndex((key) => key.pubkey === account);
  if (accountIndex < 0) return null;
  let decimals: number | null = null;
  for (const rows of [meta.preTokenBalances, meta.postTokenBalances]) {
    const observations = rows.filter((row) => row.accountIndex === accountIndex);
    if (observations.length > 1) return null;
    const balance = observations[0];
    if (!balance) continue;
    if (balance.mint !== mint || balance.owner !== owner) return null;
    const observed = balance.uiTokenAmount.decimals;
    if (decimals !== null && observed !== decimals) return null;
    decimals = observed;
  }
  return decimals;
}

function decodeDepositInstruction(instruction: z.infer<typeof outerInstruction>, program: string) {
  if (instruction.programId !== program || instruction.data === undefined) return null;
  // A 24-byte deposit encodes to at most 33 base58 characters.
  if (instruction.data.length > 33) return null;
  let bytes: readonly number[];
  try {
    bytes = Array.from(getBase58Encoder().encode(instruction.data));
  } catch {
    return null;
  }
  const hasFloor =
    bytes.length === 24 &&
    KVAULT_DISCRIMINATORS.deposit_with_min_shares_out.every((b, i) => bytes[i] === b);
  const isDeposit =
    bytes.length === 16 && KVAULT_DISCRIMINATORS.deposit.every((b, i) => bytes[i] === b);
  return hasFloor || isDeposit ? { instruction, bytes, hasFloor } : null;
}

function observeTransfers(
  instructions: z.infer<typeof innerInstruction>[],
  accounts: string[],
  decimals: number,
  shareDecimals: number
) {
  const [
    owner,
    ,
    tokenVault,
    tokenMint,
    vaultAuthority,
    shareMint,
    source,
    destination,
    ,
    tokenProgram,
    shareProgram,
  ] = accounts;
  let debit = 0n;
  let minted = 0n;
  const tokens = depositTokenInstructions(
    instructions,
    [tokenProgram, shareProgram],
    source,
    shareMint
  );
  if (!tokens) return null;
  for (const { programId, token } of tokens) {
    const { amount, tokenAmount } = token.info;
    if (token.type === "mintTo" || token.type === "mintToChecked") {
      if (token.info.mint !== shareMint) continue;
      if (
        programId !== shareProgram ||
        token.info.account !== destination ||
        token.info.mintAuthority !== vaultAuthority ||
        (tokenAmount && tokenAmount.decimals !== shareDecimals)
      )
        return null;
      minted += amount ?? tokenAmount.amount;
    } else {
      if (token.info.source !== source) continue;
      if (
        programId !== tokenProgram ||
        token.info.destination !== tokenVault ||
        token.info.authority !== owner ||
        (token.info.mint !== undefined && token.info.mint !== tokenMint) ||
        (tokenAmount && tokenAmount.decimals !== decimals)
      )
        return null;
      debit += amount ?? tokenAmount.amount;
    }
  }
  return { debit, minted };
}

/**
 * Read transfers inside the exact deposit invocation, not wallet net balances:
 * a preceding swap can credit the same token account in this transaction.
 * Unknown layouts, incomplete metadata and identity mismatches stay unvalued.
 */
export function parseKaminoDepositReceipt(
  response: unknown,
  cluster: KaminoRuntime["cluster"],
  input: KaminoDepositReceiptInput
): KaminoDepositReceipt | null {
  const receipt = depositReceipt.safeParse(response);
  if (!receipt.success || receipt.data.transaction.signatures[0] !== input.signature) return null;
  const {
    meta,
    transaction: { message },
  } = receipt.data;

  const config = kaminoClusterConfig(cluster);
  const deposits = message.instructions.flatMap((value, instructionIndex) => {
    const decoded = decodeDepositInstruction(value, config.kvaultProgramId);
    return decoded ? [{ ...decoded, instructionIndex }] : [];
  });
  if (deposits.length !== 1) return null;
  const { instruction, instructionIndex, bytes, hasFloor } = deposits[0];
  const accounts = instruction.accounts;
  if (!accounts || accounts.length < 13) return null;
  const [
    owner,
    vault,
    ,
    tokenMint,
    ,
    shareMint,
    source,
    destination,
    klendProgram,
    tokenProgram,
    shareProgram,
    ,
    vaultProgram,
  ] = accounts;
  if (
    owner !== input.owner ||
    vault !== input.vault ||
    tokenMint !== input.tokenMint ||
    shareMint !== input.shareMint ||
    klendProgram !== config.klendProgramId ||
    vaultProgram !== config.kvaultProgramId ||
    shareProgram !== TOKEN_PROGRAM_ADDRESS ||
    (tokenProgram !== TOKEN_PROGRAM_ADDRESS && tokenProgram !== SPL_TOKEN_PROGRAMS["token-2022"]) ||
    !message.accountKeys.some((key) => key.pubkey === owner && key.signer)
  )
    return null;

  const decimals = tokenDecimals(receipt.data, source, input.tokenMint, input.owner);
  const shareDecimals = tokenDecimals(receipt.data, destination, input.shareMint, input.owner);
  if (decimals === null || shareDecimals === null) return null;
  const view = new DataView(Uint8Array.from(bytes).buffer);
  const maximum = view.getBigUint64(8, true);
  try {
    if (maximum !== parseDecimalAmount(input.requestedAmount, decimals)) return null;
  } catch {
    return null;
  }
  const groups = meta.innerInstructions.filter((group) => group.index === instructionIndex);
  if (groups.length !== 1) return null;
  const transfers = observeTransfers(groups[0].instructions, accounts, decimals, shareDecimals);
  if (!transfers) return null;
  const { debit, minted } = transfers;
  if (debit <= 0n || debit > maximum || minted <= 0n || minted > MAX_TOKEN_BASE_UNITS) return null;
  if (hasFloor && minted < view.getBigUint64(16, true)) return null;
  return {
    amount: formatDecimalAmount(debit, decimals),
    sharesOut: formatDecimalAmount(minted, shareDecimals),
  };
}

/**
 * Finalized-only receipt lookup on the caller's client. The caller owns the
 * client, so it owns the cluster proof: `rpc` must serve `chain.cluster`.
 */
export async function readKaminoDepositReceipt(
  chain: { cluster: KaminoRuntime["cluster"]; rpc: Rpc<GetTransactionApi> },
  input: KaminoDepositReceiptInput
): Promise<KaminoDepositReceipt | null> {
  const transaction = await chain.rpc
    .getTransaction(signature(input.signature), {
      encoding: "jsonParsed",
      commitment: "finalized",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send();
  return parseKaminoDepositReceipt(transaction, chain.cluster, input);
}
