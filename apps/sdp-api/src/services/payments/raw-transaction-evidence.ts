/**
 * A finalized raw (`base64`) transaction, normalized to the fields the movement builder reads from
 * a jsonParsed body (`TransactionEvidence`). Settlement reads the raw body once: it alone keeps
 * every account of the paying instruction, so the reference check needs it, and the payment's
 * movement is then attributed by the same builder the deposit sync uses, from this evidence.
 *
 * Only what jsonParsed would show to the builder is produced: System transfers, the token
 * instructions it reads or counts, and associated token account creation, with the program names
 * and info keys Agave's parser gives them. A token instruction outside that set returns null, and
 * the caller reads the jsonParsed body instead, so the evidence never differs from it.
 */
import { formatDecimalAmount } from "@sdp/solana/amount";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import {
  type Address,
  decodeTransactionFromRpcResponse,
  getAccountMetasFromCompiledTransactionMessage,
  getBase58Encoder,
  getInstructionsFromCompiledTransactionMessage,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type {
  TransactionEvidence,
  TransactionEvidenceInstruction,
} from "@/routes/payments/transfers/observed-transfers";
import type { TransactionResponse } from "./payment-request-transfer";

const TOKEN_PROGRAMS = new Set<string>(Object.values(SPL_TOKEN_PROGRAMS));

/** The finalized `getTransaction` response at `base64` encoding, as settlement reads it. */
export type RawTransactionResponse = NonNullable<TransactionResponse>;

/** An instruction the evidence cannot show as jsonParsed would. */
const UNSUPPORTED = Symbol("unsupported");

/**
 * The evidence for `response`, or null when it holds a token or associated token account
 * instruction this normalizer does not decode, or no meta.
 */
export function transactionEvidenceFromRaw(
  response: RawTransactionResponse
): TransactionEvidence | null {
  if (response.meta === null) return null;
  const { compiledMessage, loadedAddresses } = decodeTransactionFromRpcResponse(response);
  // Static keys, then the lookup tables' writable and read-only addresses: the order token
  // balances and inner instructions index, as jsonParsed lists them.
  const accountKeys = getAccountMetasFromCompiledTransactionMessage(
    compiledMessage,
    loadedAddresses
  ).map((meta) => meta.address);
  const outer = getInstructionsFromCompiledTransactionMessage(compiledMessage, loadedAddresses).map(
    (instruction) =>
      evidenceInstruction(
        instruction.programAddress,
        (instruction.accounts ?? []).map((account) => account.address),
        instruction.data ?? new Uint8Array()
      )
  );
  const base58 = getBase58Encoder();
  const inner = (response.meta.innerInstructions ?? []).map((group) => ({
    index: group.index,
    instructions: group.instructions.map((instruction) => {
      const programAddress = accountKeys[instruction.programIdIndex];
      const accounts = instruction.accounts.map((index) => accountKeys[index]);
      if (programAddress === undefined || accounts.some((account) => account === undefined)) {
        return UNSUPPORTED;
      }
      return evidenceInstruction(
        programAddress,
        accounts.filter((account) => account !== undefined),
        base58.encode(instruction.data)
      );
    }),
  }));
  const decoded = [...outer, ...inner.flatMap((group) => group.instructions)];
  if (decoded.some((instruction) => instruction === UNSUPPORTED)) return null;
  return {
    blockTime: response.blockTime,
    slot: response.slot,
    meta: {
      err: response.meta.err,
      fee: response.meta.fee,
      innerInstructions: inner.map((group) => ({
        index: group.index,
        instructions: group.instructions.filter(isDecoded),
      })),
      preTokenBalances: response.meta.preTokenBalances ?? [],
      postTokenBalances: response.meta.postTokenBalances ?? [],
    },
    transaction: {
      message: { accountKeys: accountKeys.map(String), instructions: outer.filter(isDecoded) },
    },
  };
}

function isDecoded(
  instruction: TransactionEvidenceInstruction | typeof UNSUPPORTED
): instruction is TransactionEvidenceInstruction {
  return instruction !== UNSUPPORTED;
}

/** One instruction as jsonParsed shows it to the builder. */
function evidenceInstruction(
  programAddress: Address,
  accounts: readonly Address[],
  data: ReadonlyUint8Array
): TransactionEvidenceInstruction | typeof UNSUPPORTED {
  const programId = String(programAddress);
  if (programId === SYSTEM_PROGRAM_ADDRESS) return systemInstruction(accounts, data);
  if (TOKEN_PROGRAMS.has(programId)) return tokenInstruction(programId, accounts, data);
  if (programId === ASSOCIATED_TOKEN_PROGRAM_ADDRESS)
    return associatedTokenInstruction(accounts, data);
  // Every other program is outside what the builder reads; jsonParsed names none with "token".
  return { programId };
}

/** A System transfer (instruction 2) with its source, destination and lamports; others unread. */
function systemInstruction(
  accounts: readonly Address[],
  data: ReadonlyUint8Array
): TransactionEvidenceInstruction | typeof UNSUPPORTED {
  const programId = String(SYSTEM_PROGRAM_ADDRESS);
  if (data.length < 4 || readU32(data, 0) !== 2) return { program: "system", programId };
  const [source, destination] = accounts;
  if (data.length < 12 || source === undefined || destination === undefined) return UNSUPPORTED;
  return {
    program: "system",
    programId,
    parsed: {
      type: "transfer",
      info: {
        source: String(source),
        destination: String(destination),
        lamports: readU64(data, 4),
      },
    },
  };
}

/** Associated token account creation (`create`, `createIdempotent`), with jsonParsed's keys. */
function associatedTokenInstruction(
  accounts: readonly Address[],
  data: ReadonlyUint8Array
): TransactionEvidenceInstruction | typeof UNSUPPORTED {
  const kind = data.length === 0 ? 0 : data[0];
  const [source, account, wallet, mint, systemProgram, tokenProgram] = accounts.map(String);
  if ((kind !== 0 && kind !== 1) || tokenProgram === undefined) return UNSUPPORTED;
  return {
    program: "spl-associated-token-account",
    programId: String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS),
    parsed: {
      type: kind === 0 ? "create" : "createIdempotent",
      info: { source, account, wallet, mint, systemProgram, tokenProgram },
    },
  };
}

/** `setAuthority`'s authority types, by their byte, as jsonParsed names them. */
const AUTHORITY_TYPES = [
  "mintTokens",
  "freezeAccount",
  "accountOwner",
  "closeAccount",
  "transferFeeConfig",
  "withheldWithdraw",
  "closeMint",
  "interestRate",
  "permanentDelegate",
  "confidentialTransferMint",
  "transferHookProgramId",
  "confidentialTransferFeeConfig",
  "metadataPointer",
  "groupPointer",
  "groupMemberPointer",
  "scaledUiAmount",
  "pause",
];

/** The authority types jsonParsed names under `account`; every other type names the mint. */
const ACCOUNT_AUTHORITY_TYPES = new Set(["accountOwner", "closeAccount"]);

/**
 * The token instructions the builder reads or counts, under both token programs, with the info
 * keys jsonParsed gives them. Any other token instruction is unsupported.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one case per instruction layout, each a few lines.
function tokenInstruction(
  programId: string,
  accounts: readonly Address[],
  data: ReadonlyUint8Array
): TransactionEvidenceInstruction | typeof UNSUPPORTED {
  const named = accounts.map(String);
  const parsed = (type: string, info: Record<string, unknown>): TransactionEvidenceInstruction => ({
    program: "spl-token",
    programId,
    parsed: { type, info },
  });
  const amount = (offset: number) => (data.length >= offset + 8 ? readU64(data, offset) : null);
  const tokenAmount = (offset: number) => {
    const raw = amount(offset);
    const decimals = data[offset + 8];
    return raw === null || decimals === undefined
      ? null
      : { amount: String(raw), decimals, uiAmountString: formatDecimalAmount(raw, decimals) };
  };
  const [first, second, third] = named;
  switch (data[0]) {
    case 3: {
      const value = amount(1);
      if (value === null || first === undefined || second === undefined) return UNSUPPORTED;
      return parsed("transfer", { source: first, destination: second, amount: String(value) });
    }
    case 12: {
      const value = tokenAmount(1);
      if (value === null || third === undefined) return UNSUPPORTED;
      return parsed("transferChecked", {
        source: first,
        mint: second,
        destination: third,
        tokenAmount: value,
      });
    }
    case 7:
    case 14: {
      const value = data[0] === 7 ? amount(1) : tokenAmount(1);
      if (value === null || third === undefined) return UNSUPPORTED;
      // A multisig authority is named `multisigMintAuthority`, which the builder does not read.
      const authority =
        named.length > 3 ? { multisigMintAuthority: third } : { mintAuthority: third };
      return data[0] === 7
        ? parsed("mintTo", { mint: first, account: second, amount: String(value), ...authority })
        : parsed("mintToChecked", {
            mint: first,
            account: second,
            tokenAmount: value,
            ...authority,
          });
    }
    case 8:
    case 15: {
      const value = data[0] === 8 ? amount(1) : tokenAmount(1);
      if (value === null || second === undefined) return UNSUPPORTED;
      return data[0] === 8
        ? parsed("burn", { account: first, mint: second, amount: String(value) })
        : parsed("burnChecked", { account: first, mint: second, tokenAmount: value });
    }
    case 6: {
      const authorityType = AUTHORITY_TYPES[data[1] ?? -1];
      if (authorityType === undefined || first === undefined) return UNSUPPORTED;
      return ACCOUNT_AUTHORITY_TYPES.has(authorityType)
        ? parsed("setAuthority", { account: first, authorityType })
        : parsed("setAuthority", { mint: first, authorityType });
    }
    case 1:
    case 16:
    case 18:
      if (second === undefined) return UNSUPPORTED;
      return parsed(
        { 1: "initializeAccount", 16: "initializeAccount2", 18: "initializeAccount3" }[data[0]],
        { account: first, mint: second }
      );
    case 9:
      if (second === undefined) return UNSUPPORTED;
      return parsed("closeAccount", { account: first, destination: second });
    case 17:
      if (first === undefined) return UNSUPPORTED;
      return parsed("syncNative", { account: first });
    case 21:
      if (first === undefined) return UNSUPPORTED;
      return parsed("getAccountDataSize", { mint: first });
    case 22:
      if (first === undefined) return UNSUPPORTED;
      return parsed("initializeImmutableOwner", { account: first });
    case 26: {
      // Token-2022's transfer fee extension: only `transferCheckedWithFee` (1).
      if (programId !== SPL_TOKEN_PROGRAMS["token-2022"] || data[1] !== 1) return UNSUPPORTED;
      const value = tokenAmount(2);
      const fee = amount(11);
      if (value === null || fee === null || third === undefined) return UNSUPPORTED;
      return parsed("transferCheckedWithFee", {
        source: first,
        mint: second,
        destination: third,
        tokenAmount: value,
        feeAmount: {
          amount: String(fee),
          decimals: value.decimals,
          uiAmountString: formatDecimalAmount(fee, value.decimals),
        },
      });
    }
    default:
      return UNSUPPORTED;
  }
}

function readU32(data: ReadonlyUint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, true);
}

function readU64(data: ReadonlyUint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}
