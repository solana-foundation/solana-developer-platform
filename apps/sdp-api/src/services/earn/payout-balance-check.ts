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

// Lighthouse's instruction data: a u8 discriminator, a u8 `LogLevel`, then a borsh assertion
// `{ variant: u8, value: u64, operator: u8 }`. `AssertTokenAccount` takes
// `TokenAccountAssertion::Amount`; `AssertAccountInfo` takes `AccountInfoAssertion::DataLength`,
// which reads any account, an absent one included (its data length is 0).
const ASSERT_ACCOUNT_INFO = 5;
const ASSERT_TOKEN_ACCOUNT = 9;
const LOG_LEVEL_FAILED_PLAINTEXT = 4;
const ACCOUNT_INFO_ASSERTION_DATA_LENGTH = 1;
const TOKEN_ACCOUNT_ASSERTION_AMOUNT = 2;
const INTEGER_OPERATOR_EQUAL = 0;
const INTEGER_OPERATOR_GREATER_THAN_OR_EQUAL = 4;

/** One Lighthouse assertion on `account`. Logs only when it fails. */
function lighthouseAssertion(
  account: string,
  instruction: number,
  variant: number,
  value: bigint,
  operator: number
): EarnVaultInstruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint8(0, instruction);
  view.setUint8(1, LOG_LEVEL_FAILED_PLAINTEXT);
  view.setUint8(2, variant);
  view.setBigUint64(3, value, true);
  view.setUint8(11, operator);
  return {
    programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
    // Readonly, unsigned: the assertion only reads the account.
    accounts: [{ address: account, role: 0 }],
    data: Buffer.from(data).toString("base64"),
  };
}

/** Fails the transaction unless `tokenAccount` holds at least `atoms`. */
export function tokenBalanceAtLeastInstruction(
  tokenAccount: string,
  atoms: bigint
): EarnVaultInstruction {
  return lighthouseAssertion(
    tokenAccount,
    ASSERT_TOKEN_ACCOUNT,
    TOKEN_ACCOUNT_ASSERTION_AMOUNT,
    atoms,
    INTEGER_OPERATOR_GREATER_THAN_OR_EQUAL
  );
}

/**
 * Fails the transaction unless the owner's account is still as the preparation read it: holding
 * exactly that balance, or still absent. It runs first, so the closing check measures the
 * transaction's own change: a credit between preparation and signing can't stand in for a short
 * exit.
 */
export function openingBalanceInstruction(balance: OwnerTokenBalance): EarnVaultInstruction {
  return balance.exists
    ? lighthouseAssertion(
        balance.tokenAccount,
        ASSERT_TOKEN_ACCOUNT,
        TOKEN_ACCOUNT_ASSERTION_AMOUNT,
        balance.atoms,
        INTEGER_OPERATOR_EQUAL
      )
    : lighthouseAssertion(
        balance.tokenAccount,
        ASSERT_ACCOUNT_INFO,
        ACCOUNT_INFO_ASSERTION_DATA_LENGTH,
        0n,
        INTEGER_OPERATOR_EQUAL
      );
}

/** Whether a failed simulation's logs show the balance check refusing. */
export function failedBalanceCheck(logs: readonly string[]): boolean {
  return logs.some((line) => line.startsWith(`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed`));
}

/**
 * Whether the check that failed is the opening one: the account changed after preparation read
 * it, before the exit ran. The opening check is always the first Lighthouse instruction, so its
 * failure follows exactly one Lighthouse invocation.
 */
export function failedOpeningCheck(logs: readonly string[]): boolean {
  const failed = logs.findIndex((line) =>
    line.startsWith(`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed`)
  );
  if (failed === -1) return false;
  const invoked = logs
    .slice(0, failed)
    .filter((line) => line === `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} invoke [1]`).length;
  return invoked === 1;
}

/** The owner's account of a token, whether it exists, what it holds (0 when absent), and the mint's scale. */
export interface OwnerTokenBalance {
  tokenAccount: string;
  exists: boolean;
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
  if (held === undefined || !held.exists)
    return { tokenAccount, exists: false, atoms: 0n, decimals };
  const account = decodeToken(held);
  if (held.programAddress !== mintAccount.programAddress || account.data.mint !== tokenMint)
    throw internalError("The owner's deposit-token account is not the expected token account");
  return { tokenAccount, exists: true, atoms: account.data.amount, decimals };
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
