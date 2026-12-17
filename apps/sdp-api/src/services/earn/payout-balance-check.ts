import type { EarnVaultInstruction } from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { fetchMaybeToken, findAssociatedTokenPda } from "@solana-program/token-2022";
import { internalError } from "@/lib/errors";
import { requireEarnSwapMintMetadata } from "./jupiter-swap.service";
import type { VaultDeadline } from "./vault-deadline";

/**
 * Lighthouse's assertion program (github.com/Jac0xb/lighthouse). OtterSec audited it, its
 * deployed build is verified against source (verify.osec.io) and the program is frozen, so
 * these bytes cannot change meaning under us.
 */
// biome-ignore lint/security/noSecrets: a public program address, not a secret
export const LIGHTHOUSE_PROGRAM_ADDRESS = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";

// `AssertTokenAccount`, from Lighthouse's generated client: a u8 discriminator, a u8
// `LogLevel`, then the borsh `TokenAccountAssertion::Amount { value: u64, operator: u8 }`.
const ASSERT_TOKEN_ACCOUNT = 9;
const LOG_LEVEL_FAILED_PLAINTEXT = 4;
const TOKEN_ACCOUNT_ASSERTION_AMOUNT = 2;
const INTEGER_OPERATOR_GREATER_THAN_OR_EQUAL = 4;

/**
 * An instruction that fails the transaction unless `tokenAccount` holds at least `atoms`.
 * Logs only when it fails, so a passing check adds no log lines.
 */
export function tokenBalanceAtLeastInstruction(
  tokenAccount: string,
  atoms: bigint
): EarnVaultInstruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint8(0, ASSERT_TOKEN_ACCOUNT);
  view.setUint8(1, LOG_LEVEL_FAILED_PLAINTEXT);
  view.setUint8(2, TOKEN_ACCOUNT_ASSERTION_AMOUNT);
  view.setBigUint64(3, atoms, true);
  view.setUint8(11, INTEGER_OPERATOR_GREATER_THAN_OR_EQUAL);
  return {
    programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
    // Readonly, unsigned: the assertion only reads the account.
    accounts: [{ address: tokenAccount, role: 0 }],
    data: Buffer.from(data).toString("base64"),
  };
}

/** Whether a failed simulation's logs show the balance check refusing. */
export function failedBalanceCheck(logs: readonly string[]): boolean {
  return logs.some((line) => line.startsWith(`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed`));
}

/**
 * The owner's deposit-token account and what it holds before the withdrawal, so a payout
 * swap can be held to spending no more than the exit paid. One account read. A missing or
 * empty account returns null: the swap then has nothing else of the owner's to spend.
 */
export async function readPayoutBalanceFloor(
  deadline: VaultDeadline,
  owner: string,
  tokenMint: string
): Promise<{ tokenAccount: string; atoms: bigint } | null> {
  const { tokenProgram } = requireEarnSwapMintMetadata(tokenMint, "deposit token");
  const program = address(SPL_TOKEN_PROGRAMS[tokenProgram]);
  const [tokenAccount] = await findAssociatedTokenPda({
    owner: address(owner),
    mint: address(tokenMint),
    tokenProgram: program,
  });
  const account = await deadline.run("Reading the owner's deposit-token balance", () =>
    fetchMaybeToken(createClusterRpc(), tokenAccount, { commitment: "confirmed" })
  );
  if (!account.exists || account.data.amount === 0n) return null;
  if (account.programAddress !== program || account.data.mint !== tokenMint)
    throw internalError("The owner's deposit-token account is not the expected token account");
  return { tokenAccount, atoms: account.data.amount };
}
