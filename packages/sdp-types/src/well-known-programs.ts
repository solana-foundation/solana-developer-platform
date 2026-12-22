import { address } from "@solana/addresses";

export const CONFIG_PROGRAM_ADDRESS = address("Config1111111111111111111111111111111111111");
export const STAKE_PROGRAM_ADDRESS = address("Stake11111111111111111111111111111111111111");

/**
 * SPL Memo. Passed alongside token transfers so a destination with MemoTransfer
 * enabled can be paid; without it such a transfer reverts.
 */
// biome-ignore lint/security/noSecrets: public Solana Memo program address.
export const MEMO_PROGRAM_ADDRESS = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
