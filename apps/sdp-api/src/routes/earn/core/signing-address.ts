import {
  CONFIG_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
  STAKE_PROGRAM_ADDRESS,
} from "@sdp/types/well-known-programs";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { isAddress, isOffCurveAddress } from "@solana/addresses";
import {
  SYSVAR_CLOCK_ADDRESS,
  SYSVAR_EPOCH_REWARDS_ADDRESS,
  SYSVAR_EPOCH_SCHEDULE_ADDRESS,
  SYSVAR_INSTRUCTIONS_ADDRESS,
  SYSVAR_LAST_RESTART_SLOT_ADDRESS,
  SYSVAR_RECENT_BLOCKHASHES_ADDRESS,
  SYSVAR_RENT_ADDRESS,
  SYSVAR_SLOT_HASHES_ADDRESS,
  SYSVAR_SLOT_HISTORY_ADDRESS,
  SYSVAR_STAKE_HISTORY_ADDRESS,
} from "@solana/sysvars";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { invalidField } from "@/lib/field-errors";

// Some program and sysvar addresses, including the all-zero system program,
// pass the curve check. The built plan also checks its own invoked programs.
const NON_WALLET_ADDRESSES = new Set<string>([
  SYSTEM_PROGRAM_ADDRESS,
  CONFIG_PROGRAM_ADDRESS,
  STAKE_PROGRAM_ADDRESS,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
  SYSVAR_CLOCK_ADDRESS,
  SYSVAR_EPOCH_REWARDS_ADDRESS,
  SYSVAR_EPOCH_SCHEDULE_ADDRESS,
  SYSVAR_INSTRUCTIONS_ADDRESS,
  SYSVAR_LAST_RESTART_SLOT_ADDRESS,
  SYSVAR_RECENT_BLOCKHASHES_ADDRESS,
  SYSVAR_RENT_ADDRESS,
  SYSVAR_SLOT_HASHES_ADDRESS,
  SYSVAR_SLOT_HISTORY_ADDRESS,
  SYSVAR_STAKE_HISTORY_ADDRESS,
]);

/** Only rule out unusable external signers. Funding is checked by simulation. */
export function assertSigningAddress(
  value: string,
  path: "source.ownerAddress" | "positionId" | "feePayer"
): void {
  if (!isAddress(value)) {
    throw invalidField(
      path,
      "invalid_address",
      path === "positionId"
        ? "Choose a position with a valid Solana owner address."
        : `Use a base58 Solana address for ${path}.`
    );
  }
  if (
    isOffCurveAddress(value) ||
    NON_WALLET_ADDRESSES.has(value) ||
    WELL_KNOWN_TOKEN_BY_MINT.has(value)
  ) {
    throw invalidField(
      path,
      "invalid_signing_address",
      path === "positionId"
        ? "The position owner cannot sign. Choose a position owned by a signing wallet."
        : `Use a Solana wallet that can sign for ${path}.`
    );
  }
}
