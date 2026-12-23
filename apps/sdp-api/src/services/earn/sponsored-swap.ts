import { EARN_DEPOSIT_SWAP_REFUSAL } from "@sdp/types/earn-deposit-eligibility";
import {
  JUPITER_AGGREGATOR_PROGRAM_ID,
  JUPITER_SWAP_SPONSORED_PROGRAMS,
} from "@sdp/types/jupiter-swap-programs";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import {
  type AddressesByLookupTableAddress,
  getCompiledTransactionMessageDecoder,
  type Transaction,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { z } from "zod";
import { badRequest, serviceUnavailable } from "@/lib/errors";
import { LIGHTHOUSE_PROGRAM_ADDRESS } from "./payout-balance-check";

const index = z.union([z.number(), z.bigint().transform(Number)]).pipe(z.int().min(0).max(255));
export const simulationTrace = z.array(
  z.object({
    index,
    instructions: z.array(
      z.xor([
        z.object({
          programIdIndex: index,
          accounts: z.unknown().optional(),
          data: z.unknown().optional(),
        }),
        z.object({ programId: z.string(), parsed: z.unknown().optional() }),
      ])
    ),
  })
);

export type SimulationInstruction = z.infer<typeof simulationTrace>[number]["instructions"][number];

function innerProgram(instruction: SimulationInstruction, keys: readonly string[]) {
  const program =
    "programIdIndex" in instruction
      ? keys[instruction.programIdIndex]
      : keys.find((key) => key === instruction.programId);
  if (!program) incompleteTrace();
  return program;
}

const tokenPrograms = new Set<string>(Object.values(SPL_TOKEN_PROGRAMS));

function incompleteTrace(): never {
  throw serviceUnavailable("Could not verify the sponsored swap simulation. Retry preparation.");
}

/**
 * Each outer instruction's program, by static account index, and every account key in the order
 * inner-instruction indexes count them. v1 carries no lookup tables, so its keys are its static
 * accounts; v0 appends the keys loaded from the very tables used to compile it.
 * Missing keys prevent attributing a refusal and must block a sponsored swap.
 */
export function resolveSimulationMessage(
  transaction: Transaction,
  lookupTables: AddressesByLookupTableAddress
) {
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (message.version === 1) {
    return {
      staticAccounts: message.staticAccounts,
      programIndexes: message.instructionHeaders.map((header) => header.programAccountIndex),
      accountIndexes: (outer: number) =>
        message.instructionPayloads[outer]?.instructionAccountIndices,
      keys: [...message.staticAccounts],
    };
  }
  if (message.version !== 0) return undefined;

  // Solana orders all loaded writable keys before all loaded read-only
  // keys. Resolve them from the very tables used to compile this message.
  const keys = [...message.staticAccounts];
  for (const kind of ["writableIndexes", "readonlyIndexes"] as const) {
    for (const lookup of message.addressTableLookups ?? []) {
      for (const offset of lookup[kind]) {
        const key = lookupTables[lookup.lookupTableAddress]?.[offset];
        if (!key) return undefined;
        keys.push(key);
      }
    }
  }

  return {
    staticAccounts: message.staticAccounts,
    programIndexes: message.instructions.map((instruction) => instruction.programAddressIndex),
    accountIndexes: (outer: number) => message.instructions[outer]?.accountIndices,
    keys,
  };
}

function isSharedProgram(parent: string, program: string): boolean {
  return (
    tokenPrograms.has(program) ||
    program === MEMO_PROGRAM_ADDRESS ||
    // Creating an account: a token account, or a payout swap's Lighthouse balance snapshot.
    ((parent === ASSOCIATED_TOKEN_PROGRAM_ADDRESS || parent === LIGHTHOUSE_PROGRAM_ADDRESS) &&
      program === SYSTEM_PROGRAM_ADDRESS)
  );
}

/**
 * Check the final transaction (v0 or v1) before asking custody to sign. Jupiter's
 * routing filter is a request, not proof. In particular, a program allowed
 * on the vault leg must not become an approved swap venue.
 */
export function assertSponsoredSwapPrograms(input: {
  transaction: Transaction;
  lookupTables: AddressesByLookupTableAddress;
  innerInstructions: unknown;
  providerPrograms: readonly string[];
  depositTokenMint: string;
}): void {
  const parsed = simulationTrace.safeParse(input.innerInstructions);
  if (!parsed.success) incompleteTrace();
  const message = resolveSimulationMessage(input.transaction, input.lookupTables);
  if (!message) incompleteTrace();
  const { staticAccounts, programIndexes, keys } = message;
  let observedVenue = false;
  for (const group of parsed.data) {
    const programIndex = programIndexes[group.index];
    if (programIndex === undefined) incompleteTrace();
    const parent = staticAccounts[programIndex];
    if (!parent) incompleteTrace();
    const swap = parent === JUPITER_AGGREGATOR_PROGRAM_ID;
    for (const instruction of group.instructions) {
      const program = innerProgram(instruction, keys);
      if (isSharedProgram(parent, program)) continue;
      if (swap && JUPITER_SWAP_SPONSORED_PROGRAMS.includes(program)) {
        if (program !== JUPITER_AGGREGATOR_PROGRAM_ID) observedVenue = true;
        continue;
      }
      if (input.providerPrograms.includes(parent) && input.providerPrograms.includes(program))
        continue;
      throw badRequest(
        "No supported sponsored swap route. Fund the wallet with the strategy's deposit token.",
        {
          reason: EARN_DEPOSIT_SWAP_REFUSAL.noAtomicRoute,
          depositTokenMint: input.depositTokenMint,
        }
      );
    }
  }
  if (!observedVenue) incompleteTrace();
}
