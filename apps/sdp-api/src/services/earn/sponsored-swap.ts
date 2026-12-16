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

const index = z.union([z.number(), z.bigint().transform(Number)]).pipe(z.int().min(0).max(255));
const trace = z.array(
  z.object({
    index,
    instructions: z.array(
      z.xor([z.object({ programIdIndex: index }), z.object({ programId: z.string() })])
    ),
  })
);

const tokenPrograms = new Set<string>(Object.values(SPL_TOKEN_PROGRAMS));

function incompleteTrace(): never {
  throw serviceUnavailable("Could not verify the sponsored swap simulation. Retry preparation.");
}

function resolveMessage(transaction: Transaction, lookupTables: AddressesByLookupTableAddress) {
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (message.version !== 0) incompleteTrace();

  // Solana orders all loaded writable keys before all loaded read-only
  // keys. Resolve them from the very tables used to compile this message.
  const keys = [...message.staticAccounts];
  for (const kind of ["writableIndexes", "readonlyIndexes"] as const) {
    for (const lookup of message.addressTableLookups ?? []) {
      for (const offset of lookup[kind]) {
        const key = lookupTables[lookup.lookupTableAddress]?.[offset];
        if (!key) incompleteTrace();
        keys.push(key);
      }
    }
  }

  return { message, keys };
}

function isSharedProgram(parent: string, program: string): boolean {
  return (
    tokenPrograms.has(program) ||
    program === MEMO_PROGRAM_ADDRESS ||
    (parent === ASSOCIATED_TOKEN_PROGRAM_ADDRESS && program === SYSTEM_PROGRAM_ADDRESS)
  );
}

/**
 * Check the final v0 transaction before asking custody to sign. Jupiter's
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
  const parsed = trace.safeParse(input.innerInstructions);
  if (!parsed.success) incompleteTrace();
  const { message, keys } = resolveMessage(input.transaction, input.lookupTables);
  let observedVenue = false;
  for (const group of parsed.data) {
    const outer = message.instructions[group.index];
    if (!outer) incompleteTrace();
    const parent = message.staticAccounts[outer.programAddressIndex];
    if (!parent) incompleteTrace();
    const swap = parent === JUPITER_AGGREGATOR_PROGRAM_ID;
    for (const instruction of group.instructions) {
      const program =
        "programIdIndex" in instruction
          ? keys[instruction.programIdIndex]
          : keys.find((key) => key === instruction.programId);
      if (!program) incompleteTrace();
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
