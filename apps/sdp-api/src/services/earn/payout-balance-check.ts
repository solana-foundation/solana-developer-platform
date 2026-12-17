import type { EarnVaultInstruction } from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { parseTokenAmount } from "@sdp/solana/amount";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { address, fetchEncodedAccounts } from "@solana/kit";
import { decodeMint, decodeToken, findAssociatedTokenPda } from "@solana-program/token-2022";
import { internalError } from "@/lib/errors";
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

/** The owner's account of a token, what it holds (0 when it doesn't exist yet), and the mint's scale. */
export interface OwnerTokenBalance {
  tokenAccount: string;
  atoms: bigint;
  decimals: number;
}

/**
 * The owner's associated account of `tokenMint` and its balance before a withdrawal. One
 * round trip: the mint and the owner's account under either token program, together; the
 * mint's program picks which one is theirs.
 */
export async function readOwnerTokenBalance(
  deadline: VaultDeadline,
  owner: string,
  tokenMint: string
): Promise<OwnerTokenBalance> {
  const mint = address(tokenMint);
  const [legacy, token2022] = await Promise.all(
    [SPL_TOKEN_PROGRAMS["spl-token"], SPL_TOKEN_PROGRAMS["token-2022"]].map(async (program) => {
      const [tokenAccount] = await findAssociatedTokenPda({
        owner: address(owner),
        mint,
        tokenProgram: address(program),
      });
      return { program, tokenAccount };
    })
  );
  if (legacy === undefined || token2022 === undefined)
    throw internalError("Expected one owner account per token program");
  const [mintAccount, legacyHeld, token2022Held] = await deadline.run(
    "Reading the owner's deposit-token balance",
    () =>
      fetchEncodedAccounts(
        createClusterRpc(),
        [mint, legacy.tokenAccount, token2022.tokenAccount],
        {
          commitment: "confirmed",
        }
      )
  );
  if (mintAccount === undefined || !mintAccount.exists)
    throw internalError("The deposit token's mint account is missing");
  // The mint's own program decides which of the two accounts is the owner's.
  let owned: { tokenAccount: string; held: typeof legacyHeld };
  switch (mintAccount.programAddress) {
    case legacy.program:
      owned = { tokenAccount: legacy.tokenAccount, held: legacyHeld };
      break;
    case token2022.program:
      owned = { tokenAccount: token2022.tokenAccount, held: token2022Held };
      break;
    default:
      throw internalError("The deposit token's mint is not a token program mint");
  }
  const { decimals } = decodeMint(mintAccount).data;
  const { tokenAccount, held } = owned;
  if (held === undefined || !held.exists) return { tokenAccount, atoms: 0n, decimals };
  const account = decodeToken(held);
  if (held.programAddress !== mintAccount.programAddress || account.data.mint !== tokenMint)
    throw internalError("The owner's deposit-token account is not the expected token account");
  return { tokenAccount, atoms: account.data.amount, decimals };
}

/**
 * A payout swap's check: the owner keeps what they held of the deposit token, so the swap spends
 * only what the exit paid, plus `retained`, the part of a balance-checked minimum the swap's
 * input does not cover. Null when that is zero: the swap then has nothing else to spend, and
 * runs short on its own if the exit pays under its input.
 */
export function payoutSwapBalanceFloor(
  balance: OwnerTokenBalance,
  retained = 0n
): { tokenAccount: string; atoms: bigint } | null {
  const atoms = balance.atoms + retained;
  return atoms === 0n ? null : { tokenAccount: balance.tokenAccount, atoms };
}

/**
 * A plain exit's payout floor as a balance check: the owner's account must end with what it held
 * plus `minAmountOut`, the least the exit may pay.
 */
export function payoutFloorBalance(
  balance: OwnerTokenBalance,
  minAmountOut: string
): { tokenAccount: string; atoms: bigint } {
  return {
    tokenAccount: balance.tokenAccount,
    atoms: balance.atoms + parseTokenAmount(minAmountOut, balance.decimals),
  };
}
