import type { EarnVaultDepositSource } from "@sdp/earn/types";
import { EARN_PREPARATION_REFUSAL } from "@sdp/types/earn";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import {
  type Address,
  type AddressesByLookupTableAddress,
  address,
  getBase58Encoder,
  type Transaction,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_DISCRIMINATOR,
} from "@solana-program/token";
import { z } from "zod";
import { resolveSimulationMessage } from "./sponsored-swap";
import {
  instructionFailure,
  rpcIndex,
  type VaultSimulationVerdict,
} from "./vault-simulation-error";

const failedInstruction = z.object({ InstructionError: instructionFailure });
const trace = z.array(
  z.object({
    index: rpcIndex,
    instructions: z.array(
      z.object({
        programIdIndex: rpcIndex,
        accounts: z.array(rpcIndex),
        data: z.string(),
      })
    ),
  })
);

/** Only the input account in the vault's deposit instruction is the owner's to fund.
 * A share account, vault account or swap output with the same Anchor error isn't. */
function missingInput(
  input: EarnVaultDepositSource,
  message: ReturnType<typeof resolveSimulationMessage>,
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
  const message = resolveSimulationMessage(input.transaction, input.lookupTables);
  const { keys } = message;
  const reason = EARN_PREPARATION_REFUSAL.tokens;
  if (detail.Custom === 3012) {
    if (!input.depositSource || !missingInput(input.depositSource, message, outer, ata, logs))
      return;
    return {
      refusal: { reason, mint, cause: "missing_token_account" },
      message: `The wallet has no ${token.symbol} funding account. Send ${token.symbol} to the wallet and retry.`,
      standalone: true,
    };
  }

  // Custom 1 has a different meaning in every program. Require the failed
  // token transfer itself, including its source and signing authority.
  const groups = trace.safeParse(input.innerInstructions);
  if (!groups.success) return;
  const transfer = groups.data.find((group) => group.index === outer)?.instructions.at(-1);
  if (
    !transfer ||
    keys[transfer.programIdIndex] !== tokenProgram ||
    !logs.some((line) => line === `Program ${tokenProgram} failed: custom program error: 0x1`)
  )
    return;
  const source = transfer.accounts[0];
  if (
    source === undefined ||
    keys[source] !== ata ||
    !/^[1-9A-HJ-NP-Za-km-z]{9,14}$/.test(transfer.data)
  )
    return;
  const data = getBase58Encoder().encode(transfer.data);
  const checked = data[0] === TRANSFER_CHECKED_DISCRIMINATOR && data.length === 10;
  if (!checked && !(data[0] === TRANSFER_DISCRIMINATOR && data.length === 9)) return;
  const checkedMint = transfer.accounts[1];
  if (checked && (checkedMint === undefined || keys[checkedMint] !== mint)) return;
  const authority = transfer.accounts[checked ? 3 : 2];
  if (authority === undefined || keys[authority] !== owner) return;
  return {
    refusal: { reason, mint },
    message: `The wallet has too little ${token.symbol}. Fund the wallet or deposit a smaller amount.`,
    standalone: true,
  };
}
