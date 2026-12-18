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
  AccountRole,
  type Address,
  decodeTransactionFromRpcResponse,
  getAccountMetasFromCompiledTransactionMessage,
  getBase58Encoder,
  getInstructionsFromCompiledTransactionMessage,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  identifySystemInstruction,
  parseTransferSolInstruction,
  parseTransferSolWithSeedInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from "@solana-program/system";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  AssociatedTokenInstruction,
  getCreateAssociatedTokenInstructionDataEncoder,
  identifyAssociatedTokenInstruction,
  identifyTokenInstruction,
  parseBurnCheckedInstruction,
  parseBurnInstruction,
  parseCloseAccountInstruction,
  parseCreateAssociatedTokenIdempotentInstruction,
  parseCreateAssociatedTokenInstruction,
  parseGetAccountDataSizeInstruction,
  parseInitializeAccount2Instruction,
  parseInitializeAccount3Instruction,
  parseInitializeAccountInstruction,
  parseInitializeImmutableOwnerInstruction,
  parseMintToCheckedInstruction,
  parseMintToInstruction,
  parseSetAuthorityInstruction,
  parseSyncNativeInstruction,
  parseTransferCheckedInstruction,
  parseTransferInstruction,
  TokenInstruction,
} from "@solana-program/token";
import {
  AuthorityType,
  identifyToken2022Instruction,
  parseSetAuthorityInstruction as parseToken2022SetAuthorityInstruction,
  parseTransferCheckedWithFeeInstruction,
  Token2022Instruction,
} from "@solana-program/token-2022";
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
  // The program clients read account metas; the roles do not change what they decode.
  const instruction = {
    programAddress,
    accounts: accounts.map((address) => ({ address, role: AccountRole.READONLY })),
    data,
  };
  try {
    if (programId === SYSTEM_PROGRAM_ADDRESS) return systemInstruction(instruction);
    if (TOKEN_PROGRAMS.has(programId)) return tokenInstruction(programId, instruction);
    if (programId === ASSOCIATED_TOKEN_PROGRAM_ADDRESS)
      return associatedTokenInstruction(instruction);
  } catch {
    // A program client that cannot decode an instruction (too few accounts, short data, an
    // unknown discriminator) leaves the evidence unable to show it as jsonParsed would.
    return UNSUPPORTED;
  }
  // Every other program is outside what the builder reads; jsonParsed names none with "token".
  return { programId };
}

type ClientInstruction = {
  programAddress: Address;
  accounts: { address: Address; role: AccountRole }[];
  data: ReadonlyUint8Array;
};

/**
 * A System transfer, plain or from a seed-derived source, with its source, destination and
 * lamports, as jsonParsed names them; other System instructions unread.
 */
function systemInstruction(instruction: ClientInstruction): TransactionEvidenceInstruction {
  const programId = String(SYSTEM_PROGRAM_ADDRESS);
  let kind: SystemInstruction | null = null;
  try {
    kind = identifySystemInstruction(instruction);
  } catch {
    kind = null;
  }
  if (kind !== SystemInstruction.TransferSol && kind !== SystemInstruction.TransferSolWithSeed) {
    return { program: "system", programId };
  }
  const seeded = kind === SystemInstruction.TransferSolWithSeed;
  const transfer = seeded
    ? parseTransferSolWithSeedInstruction(instruction)
    : parseTransferSolInstruction(instruction);
  return {
    program: "system",
    programId,
    parsed: {
      type: seeded ? "transferWithSeed" : "transfer",
      info: {
        source: String(transfer.accounts.source.address),
        destination: String(transfer.accounts.destination.address),
        lamports: transfer.data.amount,
      },
    },
  };
}

/** Associated token account creation (`create`, `createIdempotent`), with jsonParsed's keys. */
function associatedTokenInstruction(
  instruction: ClientInstruction
): TransactionEvidenceInstruction | typeof UNSUPPORTED {
  // The program reads empty data as `create`, as older clients send it.
  const kind =
    instruction.data.length === 0
      ? AssociatedTokenInstruction.CreateAssociatedToken
      : identifyAssociatedTokenInstruction(instruction);
  let created: ReturnType<typeof parseCreateAssociatedTokenInstruction>;
  if (kind === AssociatedTokenInstruction.CreateAssociatedToken) {
    created = parseCreateAssociatedTokenInstruction({
      ...instruction,
      data: getCreateAssociatedTokenInstructionDataEncoder().encode({}),
    });
  } else if (kind === AssociatedTokenInstruction.CreateAssociatedTokenIdempotent) {
    created = parseCreateAssociatedTokenIdempotentInstruction(instruction);
  } else {
    return UNSUPPORTED;
  }
  const { payer, ata, owner, mint, systemProgram, tokenProgram } = created.accounts;
  return {
    program: "spl-associated-token-account",
    programId: String(ASSOCIATED_TOKEN_PROGRAM_ADDRESS),
    parsed: {
      type:
        kind === AssociatedTokenInstruction.CreateAssociatedToken ? "create" : "createIdempotent",
      info: {
        source: String(payer.address),
        account: String(ata.address),
        wallet: String(owner.address),
        mint: String(mint.address),
        systemProgram: String(systemProgram.address),
        tokenProgram: String(tokenProgram.address),
      },
    },
  };
}

/** The authority types jsonParsed names under `account`; every other type names the mint. */
const ACCOUNT_AUTHORITY_TYPES = new Set<AuthorityType>([
  AuthorityType.AccountOwner,
  AuthorityType.CloseAccount,
]);

/** An authority type as jsonParsed names it: `AccountOwner` reads `accountOwner`. */
function authorityTypeName(type: AuthorityType): string | undefined {
  const name = AuthorityType[type];
  return name === undefined ? undefined : name.charAt(0).toLowerCase() + name.slice(1);
}

/**
 * The instruction's type under its own program's client, by the name both clients give it:
 * the two token programs share these layouts, but not every discriminator (legacy 26 is
 * `UnwrapLamports`, Token-2022's 26 is its transfer fee extension).
 */
function tokenInstructionName(
  programId: string,
  instruction: ClientInstruction
): string | undefined {
  return programId === SPL_TOKEN_PROGRAMS["token-2022"]
    ? Token2022Instruction[identifyToken2022Instruction(instruction)]
    : TokenInstruction[identifyTokenInstruction(instruction)];
}

function tokenAmount(amount: bigint, decimals: number) {
  return {
    amount: String(amount),
    decimals,
    uiAmountString: formatDecimalAmount(amount, decimals),
  };
}

/**
 * The token instructions the builder reads or counts, under both token programs, read with the
 * program clients and given the info keys jsonParsed gives them. Any other token instruction is
 * unsupported.
 */
function tokenInstruction(
  programId: string,
  instruction: ClientInstruction
): TransactionEvidenceInstruction | typeof UNSUPPORTED {
  const parsed = (type: string, info: Record<string, unknown>): TransactionEvidenceInstruction => ({
    program: "spl-token",
    programId,
    parsed: { type, info },
  });
  const named = (meta: { address: Address }) => String(meta.address);
  switch (tokenInstructionName(programId, instruction)) {
    case TokenInstruction[TokenInstruction.Transfer]: {
      const { accounts, data } = parseTransferInstruction(instruction);
      return parsed("transfer", {
        source: named(accounts.source),
        destination: named(accounts.destination),
        amount: String(data.amount),
      });
    }
    case TokenInstruction[TokenInstruction.TransferChecked]: {
      const { accounts, data } = parseTransferCheckedInstruction(instruction);
      return parsed("transferChecked", {
        source: named(accounts.source),
        mint: named(accounts.mint),
        destination: named(accounts.destination),
        tokenAmount: tokenAmount(data.amount, data.decimals),
      });
    }
    case TokenInstruction[TokenInstruction.MintTo]:
    case TokenInstruction[TokenInstruction.MintToChecked]: {
      const checked =
        tokenInstructionName(programId, instruction) ===
        TokenInstruction[TokenInstruction.MintToChecked];
      let amount: Record<string, unknown>;
      let accounts: ReturnType<typeof parseMintToInstruction>["accounts"];
      if (checked) {
        const read = parseMintToCheckedInstruction(instruction);
        accounts = read.accounts;
        amount = { tokenAmount: tokenAmount(read.data.amount, read.data.decimals) };
      } else {
        const read = parseMintToInstruction(instruction);
        accounts = read.accounts;
        amount = { amount: String(read.data.amount) };
      }
      // A multisig authority is named `multisigMintAuthority`, which the builder does not read.
      const authority =
        instruction.accounts.length > 3
          ? { multisigMintAuthority: named(accounts.mintAuthority) }
          : { mintAuthority: named(accounts.mintAuthority) };
      return parsed(checked ? "mintToChecked" : "mintTo", {
        mint: named(accounts.mint),
        account: named(accounts.token),
        ...amount,
        ...authority,
      });
    }
    case TokenInstruction[TokenInstruction.Burn]:
    case TokenInstruction[TokenInstruction.BurnChecked]: {
      const checked =
        tokenInstructionName(programId, instruction) ===
        TokenInstruction[TokenInstruction.BurnChecked];
      let amount: Record<string, unknown>;
      let accounts: ReturnType<typeof parseBurnInstruction>["accounts"];
      if (checked) {
        const read = parseBurnCheckedInstruction(instruction);
        accounts = read.accounts;
        amount = { tokenAmount: tokenAmount(read.data.amount, read.data.decimals) };
      } else {
        const read = parseBurnInstruction(instruction);
        accounts = read.accounts;
        amount = { amount: String(read.data.amount) };
      }
      return parsed(checked ? "burnChecked" : "burn", {
        account: named(accounts.account),
        mint: named(accounts.mint),
        ...amount,
      });
    }
    case TokenInstruction[TokenInstruction.SetAuthority]: {
      // Each program's own client: Token-2022 has authority types the legacy program lacks.
      const { accounts, data } =
        programId === SPL_TOKEN_PROGRAMS["token-2022"]
          ? parseToken2022SetAuthorityInstruction(instruction)
          : parseSetAuthorityInstruction(instruction);
      // The legacy types are Token-2022's first four, at the same values.
      const type: AuthorityType = data.authorityType;
      const authorityType = authorityTypeName(type);
      if (authorityType === undefined) return UNSUPPORTED;
      return ACCOUNT_AUTHORITY_TYPES.has(type)
        ? parsed("setAuthority", { account: named(accounts.owned), authorityType })
        : parsed("setAuthority", { mint: named(accounts.owned), authorityType });
    }
    case TokenInstruction[TokenInstruction.InitializeAccount]: {
      const { accounts } = parseInitializeAccountInstruction(instruction);
      return parsed("initializeAccount", {
        account: named(accounts.account),
        mint: named(accounts.mint),
      });
    }
    case TokenInstruction[TokenInstruction.InitializeAccount2]: {
      const { accounts } = parseInitializeAccount2Instruction(instruction);
      return parsed("initializeAccount2", {
        account: named(accounts.account),
        mint: named(accounts.mint),
      });
    }
    case TokenInstruction[TokenInstruction.InitializeAccount3]: {
      const { accounts } = parseInitializeAccount3Instruction(instruction);
      return parsed("initializeAccount3", {
        account: named(accounts.account),
        mint: named(accounts.mint),
      });
    }
    case TokenInstruction[TokenInstruction.CloseAccount]: {
      const { accounts } = parseCloseAccountInstruction(instruction);
      return parsed("closeAccount", {
        account: named(accounts.account),
        destination: named(accounts.destination),
      });
    }
    case TokenInstruction[TokenInstruction.SyncNative]:
      return parsed("syncNative", {
        account: named(parseSyncNativeInstruction(instruction).accounts.account),
      });
    case TokenInstruction[TokenInstruction.GetAccountDataSize]:
      return parsed("getAccountDataSize", {
        mint: named(parseGetAccountDataSizeInstruction(instruction).accounts.mint),
      });
    case TokenInstruction[TokenInstruction.InitializeImmutableOwner]:
      return parsed("initializeImmutableOwner", {
        account: named(parseInitializeImmutableOwnerInstruction(instruction).accounts.account),
      });
    case Token2022Instruction[Token2022Instruction.TransferCheckedWithFee]: {
      const { accounts, data } = parseTransferCheckedWithFeeInstruction(instruction);
      return parsed("transferCheckedWithFee", {
        source: named(accounts.source),
        mint: named(accounts.mint),
        destination: named(accounts.destination),
        tokenAmount: tokenAmount(data.amount, data.decimals),
        feeAmount: tokenAmount(data.fee, data.decimals),
      });
    }
    default:
      return UNSUPPORTED;
  }
}
