import type { EarnVaultDepositSource } from "@sdp/earn/types";
import { EARN_PREPARATION_REFUSAL } from "@sdp/types/earn";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import {
  type AccountMeta,
  AccountRole,
  type Address,
  type AddressesByLookupTableAddress,
  address,
  getBase58Encoder,
  isSolanaError,
  type Transaction,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getTransferCheckedInstructionDataDecoder,
  getTransferInstructionDataDecoder,
  identifyTokenInstruction,
  parseTransferCheckedInstruction,
  parseTransferInstruction,
  TokenInstruction,
} from "@solana-program/token";
import { z } from "zod";
import {
  resolveSimulationMessage,
  type SimulationInstruction,
  simulationTrace,
} from "./sponsored-swap";
import {
  instructionFailure,
  rpcIndex,
  type VaultSimulationVerdict,
} from "./vault-simulation-error";

const failedInstruction = z.object({ InstructionError: instructionFailure });
const transferInfo = z.object({ source: z.string(), authority: z.string() });
const parsedTransfer = z.discriminatedUnion("type", [
  z.object({ type: z.literal("transfer"), info: transferInfo }),
  z.object({ type: z.literal("transferChecked"), info: transferInfo.extend({ mint: z.string() }) }),
]);
const compiledTransfer = z.object({
  accounts: z.array(rpcIndex),
  // Bound untrusted base58 input before decoding. Each byte takes at most two digits.
  data: z
    .string()
    .min(1)
    .max(2 * getTransferCheckedInstructionDataDecoder().fixedSize),
});

interface FundingLeg {
  tokenProgram: Address;
  ata: Address;
  mint: string;
  owner: Address;
}

/** RPC nodes can return a parsed SPL transfer or its compiled instruction.
 * Only the indexed form requires lookup-table addresses. */
function fundsFromOwner(
  transfer: SimulationInstruction,
  { tokenProgram, ata, mint, owner }: FundingLeg,
  transaction: Transaction,
  lookupTables: AddressesByLookupTableAddress
): boolean {
  if ("programId" in transfer) {
    if (transfer.programId !== tokenProgram) return false;
    const result = parsedTransfer.safeParse(transfer.parsed);
    if (!result.success) return false;
    const parsed = result.data;
    return (
      parsed.info.source === ata &&
      parsed.info.authority === owner &&
      (parsed.type === "transfer" || parsed.info.mint === mint)
    );
  }
  const compiled = compiledTransfer.safeParse(transfer);
  if (!compiled.success) return false;
  const message = resolveSimulationMessage(transaction, lookupTables);
  if (!message || message.keys[transfer.programIdIndex] !== tokenProgram) return false;
  // Inner instructions supply indexes only. The token parsers use account
  // order to name the accounts and do not consult their access roles.
  const accounts: AccountMeta[] = [];
  for (const index of compiled.data.accounts) {
    const key = message.keys[index];
    if (!key) return false;
    accounts.push({ address: key, role: AccountRole.READONLY });
  }
  try {
    const data = getBase58Encoder().encode(compiled.data.data);
    const instruction = { programAddress: tokenProgram, accounts, data };
    // These two transfer layouts are shared by SPL Token and Token-2022.
    switch (identifyTokenInstruction(instruction)) {
      case TokenInstruction.Transfer: {
        if (data.length !== getTransferInstructionDataDecoder().fixedSize) return false;
        const { source, authority } = parseTransferInstruction(instruction).accounts;
        return source.address === ata && authority.address === owner;
      }
      case TokenInstruction.TransferChecked: {
        if (data.length !== getTransferCheckedInstructionDataDecoder().fixedSize) return false;
        const {
          source,
          authority,
          mint: checkedMint,
        } = parseTransferCheckedInstruction(instruction).accounts;
        return (
          source.address === ata && authority.address === owner && checkedMint.address === mint
        );
      }
      default:
        return false;
    }
  } catch (error) {
    // A malformed or unknown instruction cannot establish a funding shortfall.
    if (isSolanaError(error)) return false;
    throw error;
  }
}

/** Only the input account in the vault's deposit instruction is the owner's to fund.
 * A share account, vault account or swap output with the same Anchor error isn't. */
function missingInput(
  input: EarnVaultDepositSource,
  message: NonNullable<ReturnType<typeof resolveSimulationMessage>>,
  outer: number,
  ata: Address,
  logs: readonly string[]
): boolean {
  const program = input.programAddress;
  const programIndex = message.programIndexes[outer];
  const source = message.accountIndexes(outer)?.[input.slot];
  if (
    programIndex === undefined ||
    message.staticAccounts[programIndex] !== program ||
    source === undefined ||
    message.keys[source] !== ata
  )
    return false;
  const marker = `Program log: AnchorError caused by account: ${input.name}. Error Code: AccountNotInitialized. Error Number: 3012.`;
  const at = logs.findIndex((line) => line.startsWith(marker));
  for (let i = at - 1; i >= 0; i--) {
    const line = logs[i];
    if (line?.includes(" invoke [")) return line === `Program ${program} invoke [1]`;
  }
  return false;
}

/** Classify only a proven shortfall on the owner's funding leg. Reuse simulation's
 * instruction trace and the compiled keys, including lookup tables. No balance reread. */
export async function depositFundingFailure(input: {
  cause: unknown;
  logs: readonly string[];
  fundingMint?: string;
  verdict: VaultSimulationVerdict;
  owner: Address;
  depositSource?: EarnVaultDepositSource;
  transaction: Transaction;
  lookupTables: AddressesByLookupTableAddress;
  innerInstructions: unknown;
}): Promise<Pick<VaultSimulationVerdict, "message" | "standalone" | "refusal"> | undefined> {
  if (!input.fundingMint || input.verdict.fault !== "caller" || input.verdict.refusal) return;
  const parsed = failedInstruction.safeParse(input.cause);
  if (!parsed.success) return;
  const [outer, detail] = parsed.data.InstructionError;
  if (
    typeof detail === "string" ||
    !("Custom" in detail) ||
    (detail.Custom !== 1 && detail.Custom !== 3012)
  )
    return;
  const { fundingMint: mint, owner, logs } = input;
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(mint);
  if (!token) return;
  const tokenProgram = address(SPL_TOKEN_PROGRAMS[token.tokenProgram]);
  const [ata] = await findAssociatedTokenPda({ owner, mint: address(mint), tokenProgram });
  const reason = EARN_PREPARATION_REFUSAL.tokens;
  if (detail.Custom === 3012) {
    if (!input.depositSource) return;
    const message = resolveSimulationMessage(input.transaction, input.lookupTables);
    if (!message || !missingInput(input.depositSource, message, outer, ata, logs)) return;
    return {
      refusal: { reason, mint, cause: "missing_token_account" },
      message: `The wallet has no ${token.symbol} funding account. Send ${token.symbol} to the wallet and retry.`,
      standalone: true,
    };
  }

  // Custom 1 has a different meaning in every program. Require the failed
  // token transfer itself, including its source and signing authority.
  const groups = simulationTrace.safeParse(input.innerInstructions);
  if (!groups.success) return;
  const transfer = groups.data.find((group) => group.index === outer)?.instructions.at(-1);
  if (
    !transfer ||
    !logs.some((line) => line === `Program ${tokenProgram} failed: custom program error: 0x1`) ||
    !fundsFromOwner(
      transfer,
      { tokenProgram, ata, mint, owner },
      input.transaction,
      input.lookupTables
    )
  )
    return;
  return {
    refusal: { reason, mint },
    message: `The wallet has too little ${token.symbol}. Fund the wallet or deposit a smaller amount.`,
    standalone: true,
  };
}
