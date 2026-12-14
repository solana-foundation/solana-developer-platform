import type { Address } from "@solana/kit";

/**
 * The system program address doubles as "no lookup table configured": a
 * VaultState is zero-initialised, and 32 zero bytes render as this base58
 * string. Reading it as a real table address would fetch the system program
 * account and fail decoding on every plan.
 */
const UNSET_LOOKUP_TABLE = "11111111111111111111111111111111";

/** The vault's configured lookup table, or undefined when none is set. */
export function configuredLookupTable(
  lookupTableAddress: Address | string | null | undefined
): Address | undefined {
  const table = String(lookupTableAddress ?? "");
  return table === "" || table === UNSET_LOOKUP_TABLE ? undefined : (table as Address);
}
