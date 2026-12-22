import { createHash } from "node:crypto";
import { identifyKaminoVaultInstruction } from "@sdp/kamino/vault-instruction";
import { currentClusterScope } from "@sdp/rpc/scope";
import { KAMINO_KVAULT_PROGRAM_IDS } from "@sdp/types/kamino-programs";
import { OPERATION_NETWORK_FEE_KIND, type OperationTerms } from "@sdp/types/operations";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  type AddressesByLookupTableAddress,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  isSignerRole,
  isSolanaError,
  isWritableRole,
  SOLANA_ERROR__PROGRAM_CLIENTS__FAILED_TO_IDENTIFY_INSTRUCTION,
} from "@solana/kit";
import {
  identifySystemInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from "@solana-program/system";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  AssociatedTokenInstruction,
  identifyAssociatedTokenInstruction,
  identifyTokenInstruction,
  TOKEN_PROGRAM_ADDRESS,
  TokenInstruction,
} from "@solana-program/token";
import {
  identifyToken2022Instruction,
  TOKEN_2022_PROGRAM_ADDRESS,
  Token2022Instruction,
} from "@solana-program/token-2022";

function instructionName(instruction: Instruction, data: Uint8Array): string | null {
  try {
    switch (instruction.programAddress) {
      case KAMINO_KVAULT_PROGRAM_IDS[currentClusterScope().cluster]:
        return identifyKaminoVaultInstruction(data);
      case MEMO_PROGRAM_ADDRESS:
        return "Memo";
      case SYSTEM_PROGRAM_ADDRESS:
        return SystemInstruction[identifySystemInstruction(data)];
      case ASSOCIATED_TOKEN_PROGRAM_ADDRESS:
        return data.length === 0
          ? "CreateAssociatedToken"
          : AssociatedTokenInstruction[identifyAssociatedTokenInstruction(data)];
      case TOKEN_PROGRAM_ADDRESS:
        return TokenInstruction[identifyTokenInstruction(data)];
      case TOKEN_2022_PROGRAM_ADDRESS:
        return Token2022Instruction[identifyToken2022Instruction(data)];
      default:
        return null;
    }
  } catch (cause) {
    // A newer instruction can be valid even if this SDK cannot label it.
    if (isSolanaError(cause, SOLANA_ERROR__PROGRAM_CLIENTS__FAILED_TO_IDENTIFY_INSTRUCTION))
      return null;
    throw cause;
  }
}

/** Review exactly the stored message, including the final memo, account promotions and compact retries. */
export function custodyTransactionSummary(input: {
  walletId: string;
  bytes: Uint8Array;
  lookupTables: AddressesByLookupTableAddress | undefined;
  feeMode: keyof typeof OPERATION_NETWORK_FEE_KIND;
  providerExecuted: boolean;
  lastValidBlockHeight: string;
}): NonNullable<OperationTerms["transactionSummary"]> {
  const transaction = getTransactionDecoder().decode(input.bytes);
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const message = decompileTransactionMessage(compiled, {
    addressesByLookupTableAddress: input.lookupTables,
    lastValidBlockHeight: BigInt(input.lastValidBlockHeight),
  });
  const instructions: readonly Instruction[] = message.instructions;
  return {
    walletId: input.walletId,
    network: currentClusterScope().cluster,
    feePayer: message.feePayer.address,
    feeKind: OPERATION_NETWORK_FEE_KIND[input.feeMode],
    providerChanges: input.providerExecuted ? "unknown" : "none",
    lastValidBlockHeight: input.providerExecuted ? null : input.lastValidBlockHeight,
    instructions: instructions.map((instruction) => {
      const data =
        instruction.data === undefined ? new Uint8Array() : Uint8Array.from(instruction.data);
      return {
        programAddress: instruction.programAddress,
        name: instructionName(instruction, data),
        accounts: (instruction.accounts ?? []).map(({ address, role }) => ({
          address,
          signer: isSignerRole(role),
          writable: isWritableRole(role),
        })),
        dataLength: data.length,
        dataSha256: createHash("sha256").update(data).digest("hex"),
      };
    }),
  };
}
