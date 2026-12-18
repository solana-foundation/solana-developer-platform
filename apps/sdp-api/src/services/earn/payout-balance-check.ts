import type { EarnVaultInstruction } from "@sdp/earn/types";
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token";

/**
 * Lighthouse's assertion program (github.com/Jac0xb/lighthouse). OtterSec audited it, its
 * deployed build is verified against source (verify.osec.io) and the program is frozen, so
 * these bytes cannot change meaning under us.
 */
// biome-ignore lint/security/noSecrets: a public program address, not a secret
export const LIGHTHOUSE_PROGRAM_ADDRESS = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";

// Lighthouse instruction data is borsh: a u8 discriminator (the instruction's place in
// `LighthouseInstruction`), then its fields. `CompactU64` offsets are LEB128, one byte below 128.
const MEMORY_WRITE = 0;
const MEMORY_CLOSE = 1;
const ASSERT_ACCOUNT_DELTA = 4;
const LOG_LEVEL_FAILED_PLAINTEXT = 4;
const WRITE_TYPE_ACCOUNT_DATA = 0;
const ACCOUNT_DELTA_ASSERTION_DATA = 1;
const DATA_VALUE_DELTA_ASSERTION_U64 = 6;
const INTEGER_OPERATOR_GREATER_THAN_OR_EQUAL = 4;
/** A token account's `amount`: after its 32-byte mint and 32-byte owner, in both token programs. */
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;
const TOKEN_ACCOUNT_AMOUNT_LENGTH = 8;

// `AccountRole` values: readonly, writable, readonly signer, writable signer.
const READONLY = 0;
const WRITABLE = 1;
const WRITABLE_SIGNER = 3;

/**
 * A payout swap's balance check, in two halves around the exit and the swap. `before` makes sure
 * the owner's deposit-token account exists, then copies its balance into a Lighthouse memory
 * account, inside the transaction. `after` fails the transaction unless that balance did not
 * fall, then closes the memory account and refunds its rent to `payer`. So the swap spends only
 * what the exit paid, never the owner's own tokens, whatever else reached the account before the
 * transaction ran: nothing is read ahead of time.
 */
export interface PayoutSwapBalanceCheck {
  before: EarnVaultInstruction[];
  after: EarnVaultInstruction[];
}

export async function payoutSwapBalanceCheck(input: {
  owner: string;
  /** Pays the account rent: the transaction's rent payer, or the owner. */
  payer: string;
  tokenMint: string;
  tokenProgram: string;
  /** Which of the payer's 256 memory accounts to use, so concurrent withdrawals don't queue on one. */
  memoryId: number;
}): Promise<PayoutSwapBalanceCheck> {
  const { owner, payer, tokenMint, tokenProgram, memoryId } = input;
  const [[tokenAccount], [memory, bump]] = await Promise.all([
    findAssociatedTokenPda({
      owner: address(owner),
      mint: address(tokenMint),
      tokenProgram: address(tokenProgram),
    }),
    getProgramDerivedAddress({
      programAddress: address(LIGHTHOUSE_PROGRAM_ADDRESS),
      seeds: ["memory", getAddressEncoder().encode(address(payer)), new Uint8Array([memoryId])],
    }),
  ]);
  return {
    before: [
      // CreateIdempotent: the exit creates this account too when it's missing, with the same
      // payer, so this only moves that earlier; Lighthouse can't copy from an absent account.
      {
        programAddress: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
        accounts: [
          { address: payer, role: WRITABLE_SIGNER },
          { address: tokenAccount, role: WRITABLE },
          { address: owner, role: READONLY },
          { address: tokenMint, role: READONLY },
          { address: SYSTEM_PROGRAM_ADDRESS, role: READONLY },
          { address: tokenProgram, role: READONLY },
        ],
        data: base64([1]),
      },
      // MemoryWrite { memory_id, memory_bump, write_offset: 0, AccountData { offset, length } }.
      {
        programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
        accounts: [
          { address: LIGHTHOUSE_PROGRAM_ADDRESS, role: READONLY },
          { address: SYSTEM_PROGRAM_ADDRESS, role: READONLY },
          { address: payer, role: WRITABLE_SIGNER },
          { address: memory, role: WRITABLE },
          { address: tokenAccount, role: READONLY },
        ],
        data: base64([
          MEMORY_WRITE,
          memoryId,
          bump,
          0,
          WRITE_TYPE_ACCOUNT_DATA,
          ...u16(TOKEN_ACCOUNT_AMOUNT_OFFSET),
          ...u16(TOKEN_ACCOUNT_AMOUNT_LENGTH),
        ]),
      },
    ],
    after: [
      // AssertAccountDelta: account_b's amount minus the copy in account_a must be >= 0.
      {
        programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
        accounts: [
          { address: memory, role: READONLY },
          { address: tokenAccount, role: READONLY },
        ],
        data: base64([
          ASSERT_ACCOUNT_DELTA,
          LOG_LEVEL_FAILED_PLAINTEXT,
          ACCOUNT_DELTA_ASSERTION_DATA,
          0,
          TOKEN_ACCOUNT_AMOUNT_OFFSET,
          DATA_VALUE_DELTA_ASSERTION_U64,
          ...new Uint8Array(16), // i128 0, little-endian
          INTEGER_OPERATOR_GREATER_THAN_OR_EQUAL,
        ]),
      },
      // MemoryClose { memory_id, memory_bump }: the rent goes back to the payer.
      {
        programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
        accounts: [
          { address: LIGHTHOUSE_PROGRAM_ADDRESS, role: READONLY },
          { address: payer, role: WRITABLE_SIGNER },
          { address: memory, role: WRITABLE },
        ],
        data: base64([MEMORY_CLOSE, memoryId, bump]),
      },
    ],
  };
}

/**
 * Whether a failed simulation's logs show the delta assertion refusing. The transaction invokes
 * Lighthouse three times at the top level (MemoryWrite, AssertAccountDelta, MemoryClose), so a
 * failure on the second invocation is the assertion; one on the first (the memory account's rent,
 * say) is not a short payout.
 */
export function failedBalanceCheck(logs: readonly string[]): boolean {
  let invocations = 0;
  for (const line of logs) {
    if (line === `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} invoke [1]`) invocations += 1;
    else if (line.startsWith(`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed`))
      return invocations === 2;
  }
  return false;
}

function u16(value: number): number[] {
  return [value & 0xff, value >> 8];
}

function base64(bytes: readonly number[]): string {
  return Buffer.from(bytes).toString("base64");
}
