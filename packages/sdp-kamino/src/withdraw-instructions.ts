import { formatDecimalAmount } from "@sdp/solana/amount";
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { SdpKaminoError } from "./errors";
import type { ShareTokenAccountBalance } from "./share-balances";
import { KVAULT_DISCRIMINATORS } from "./vault-instruction";

/**
 * Instruction verification for a K-Vault exit.
 *
 * Deliberately OUTSIDE the klend-sdk firewall (`./sdk.ts`): everything here is
 * `@solana/kit` 6.8 over already-built instructions, so share decoding and
 * burn-all rewriting are unit-testable with no 13MB SDK load.
 */

/**
 * The protocol role of one instruction in a withdraw bundle, in execution
 * order: `unstake` frees staked shares, `prepare` is a prerequisite the SDK
 * interleaves (ATA creation), `withdraw` redeems shares (the only role that
 * moves money), `post` is cleanup that must follow every withdraw.
 */
export type WithdrawInstructionRole = "unstake" | "prepare" | "withdraw" | "post";

export interface RoleTaggedInstruction {
  instruction: Instruction;
  role: WithdrawInstructionRole;
  /**
   * Exact shares this instruction redeems, in share-mint BASE UNITS, decoded
   * from the instruction data itself. Null for instructions that redeem
   * nothing (unstake, ATA creation, cleanup).
   */
  sharesBaseUnits: bigint | null;
}

/**
 * Anchor discriminators (sha256("global:<name>")[0..8]) for the two kvault
 * instructions that redeem shares. Both encode `sharesAmount: u64` as their
 * first and only argument, so the exact quantity each instruction moves is
 * decodable from the instruction bytes themselves — no estimate involved.
 * Hardcoded because only `./sdk.ts` may import the SDK; a test pins these
 * against the hash derivation so a protocol rename cannot drift silently.
 */
export const KVAULT_SHARE_REDEEMING_DISCRIMINATORS: readonly Uint8Array[] = [
  // kvault `withdraw` (draws from reserves as needed).
  Uint8Array.from(KVAULT_DISCRIMINATORS.withdraw),
  // kvault `withdraw_from_available` (vault-idle liquidity only).
  Uint8Array.from(KVAULT_DISCRIMINATORS.withdraw_from_available),
];

/**
 * The `sharesAmount` value the kvault program reads as "burn EVERYTHING the
 * share account holds". The SDK encodes it whenever the requested shares are
 * >= the wallet's balance — a full exit never encodes the literal amount.
 */
export const KVAULT_BURN_ALL_SHARES_SENTINEL = 18446744073709551615n;

/**
 * Move enough shares from auxiliary owner accounts into the ATA that kvault
 * always uses as its redemption source. This keeps a multi-account position in
 * one atomic transaction and gives the SDK the post-transfer ATA balance it
 * must use when planning reserve withdrawals.
 */
export async function buildShareAccountConsolidation(input: {
  requestedBaseUnits: bigint;
  shareMint: Address;
  shareDecimals: number;
  owner: TransactionSigner;
  rentPayer?: TransactionSigner;
  accounts: readonly ShareTokenAccountBalance[];
}): Promise<{
  instructions: Instruction[];
  shareAta: Address;
  totalBaseUnits: bigint;
  postConsolidationAtaBaseUnits: bigint;
}> {
  const [shareAta] = await findAssociatedTokenPda({
    owner: input.owner.address,
    mint: input.shareMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const totalBaseUnits = input.accounts.reduce((sum, account) => sum + account.amount, 0n);
  if (totalBaseUnits > KVAULT_BURN_ALL_SHARES_SENTINEL) {
    throw new SdpKaminoError(
      "VAULT_UNREADABLE",
      "Kamino share-token balances exceed the mint's u64 supply range."
    );
  }
  if (input.requestedBaseUnits > totalBaseUnits) {
    // Reads in whole share units: the API surfaces this sentence to the caller.
    throw new SdpKaminoError(
      "WITHDRAWAL_LIMIT_EXCEEDED",
      `Kamino wallet holds ${formatDecimalAmount(totalBaseUnits, input.shareDecimals)} shares, ` +
        `below the requested ${formatDecimalAmount(input.requestedBaseUnits, input.shareDecimals)}.`
    );
  }

  const ataBaseUnits = input.accounts
    .filter((account) => account.address === shareAta)
    .reduce((sum, account) => sum + account.amount, 0n);
  let remaining = input.requestedBaseUnits - ataBaseUnits;
  if (remaining <= 0n) {
    return {
      instructions: [],
      shareAta,
      totalBaseUnits,
      postConsolidationAtaBaseUnits: ataBaseUnits,
    };
  }

  const instructions: Instruction[] = [
    getCreateAssociatedTokenIdempotentInstruction({
      payer: input.rentPayer ?? input.owner,
      ata: shareAta,
      owner: input.owner.address,
      mint: input.shareMint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    }),
  ];
  for (const account of input.accounts) {
    if (remaining === 0n) break;
    if (account.address === shareAta || account.amount === 0n) continue;
    const amount = account.amount < remaining ? account.amount : remaining;
    instructions.push(
      getTransferCheckedInstruction(
        {
          source: account.address,
          mint: input.shareMint,
          destination: shareAta,
          authority: input.owner,
          amount,
          decimals: input.shareDecimals,
        },
        { programAddress: TOKEN_PROGRAM_ADDRESS }
      )
    );
    remaining -= amount;
  }
  if (remaining !== 0n) {
    throw new SdpKaminoError(
      "VAULT_UNREADABLE",
      "Kamino share-token account balances did not cover the requested consolidation."
    );
  }

  return {
    instructions,
    shareAta,
    totalBaseUnits,
    postConsolidationAtaBaseUnits: input.requestedBaseUnits,
  };
}

/**
 * Build an atomic balance assertion for the one amount kvault reserves as its
 * burn-all sentinel. Any auxiliary share accounts are consolidated into the
 * ATA first. SPL Token then validates this same-account transfer completely,
 * including available funds, before returning without changing the balance.
 */
export async function buildMaximumWithdrawalBalanceGuard(input: {
  requestedBaseUnits: bigint;
  shareMint: Address;
  shareDecimals: number;
  owner: TransactionSigner;
}): Promise<Instruction | null> {
  if (input.requestedBaseUnits !== KVAULT_BURN_ALL_SHARES_SENTINEL) return null;
  const [shareAccount] = await findAssociatedTokenPda({
    owner: input.owner.address,
    mint: input.shareMint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return getTransferCheckedInstruction(
    {
      source: shareAccount,
      mint: input.shareMint,
      destination: shareAccount,
      authority: input.owner,
      amount: input.requestedBaseUnits,
      decimals: input.shareDecimals,
    },
    { programAddress: TOKEN_PROGRAM_ADDRESS }
  );
}

/**
 * Replace the burn-all sentinel with an exact literal quantity, or refuse.
 *
 * The SDK uses one sentinel on the final redemption instruction of a full withdrawal. It
 * means "whatever this token account holds when the transaction executes", so
 * resolving it from a build-time balance would still leave the signed bytes
 * balance-dependent. Instead, derive the exact remainder from the request and
 * the preceding literal instructions, then rewrite the instruction's u64 argument.
 * The transaction and the ledger consequently name the same immutable amount.
 */
export function resolveBurnAllSentinel(input: {
  instructions: readonly RoleTaggedInstruction[];
  requestedBaseUnits: bigint;
  maximumBalanceGuarded?: boolean;
}): RoleTaggedInstruction[] {
  const sentinelCount = input.instructions.filter(
    (tagged) => tagged.sharesBaseUnits === KVAULT_BURN_ALL_SHARES_SENTINEL
  ).length;
  if (sentinelCount === 0) return [...input.instructions];

  if (sentinelCount !== 1) {
    throw new SdpKaminoError(
      "VAULT_UNREADABLE",
      "Kamino withdraw bundle carries more than one burn-all instruction; refusing to build."
    );
  }
  const redeeming = input.instructions.filter((tagged) => tagged.role === "withdraw");
  const sentinelIndex = redeeming.findIndex(
    (tagged) => tagged.sharesBaseUnits === KVAULT_BURN_ALL_SHARES_SENTINEL
  );
  if (sentinelIndex !== redeeming.length - 1) {
    throw new SdpKaminoError(
      "VAULT_UNREADABLE",
      "Kamino withdraw bundle places burn-all before a later share redemption; refusing to " +
        "rewrite an order the provider did not document."
    );
  }
  const literalBaseUnits = redeeming.reduce(
    (sum, tagged) =>
      sum +
      (tagged.sharesBaseUnits === KVAULT_BURN_ALL_SHARES_SENTINEL
        ? 0n
        : (tagged.sharesBaseUnits ?? 0n)),
    0n
  );
  const remainder = input.requestedBaseUnits - literalBaseUnits;
  if (remainder <= 0n || remainder > KVAULT_BURN_ALL_SHARES_SENTINEL) {
    throw new SdpKaminoError(
      "INVALID_AMOUNT",
      `Kamino withdraw instructions leave ${remainder} share base units for their final redemption; ` +
        "the remainder must be positive and fit in the protocol's u64 field."
    );
  }
  if (remainder === KVAULT_BURN_ALL_SHARES_SENTINEL && !input.maximumBalanceGuarded) {
    throw new SdpKaminoError(
      "VAULT_UNREADABLE",
      "Kamino's maximum-u64 burn-all instruction requires an atomic share-balance guard."
    );
  }
  return input.instructions.map((tagged) =>
    tagged.sharesBaseUnits === KVAULT_BURN_ALL_SHARES_SENTINEL
      ? {
          ...tagged,
          instruction: rewriteKvaultWithdrawShares(tagged.instruction, remainder),
          sharesBaseUnits: remainder,
        }
      : tagged
  );
}

function rewriteKvaultWithdrawShares(
  instruction: Instruction,
  sharesBaseUnits: bigint
): Instruction {
  const current = instruction.data;
  if (!current || current.length < 16) {
    throw new SdpKaminoError(
      "VAULT_UNREADABLE",
      "Kamino burn-all instruction does not carry a writable sharesAmount argument"
    );
  }
  const data = new Uint8Array(current);
  let remaining = sharesBaseUnits;
  for (let index = 0; index < 8; index += 1) {
    data[8 + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return { ...instruction, data };
}

/**
 * The exact shares one instruction redeems, in share-mint base units — or null
 * when the instruction is not a kvault share-redeeming instruction at all
 * (ATA creation, unstake, cleanup). Reads the `sharesAmount: u64` argument
 * little-endian from the eight bytes after the discriminator.
 */
export function decodeKvaultWithdrawShares(
  instruction: Instruction,
  kvaultProgramAddress: string
): bigint | null {
  if (String(instruction.programAddress) !== kvaultProgramAddress) return null;
  const data = instruction.data;
  if (!data || data.length < 16) return null;
  const matches = KVAULT_SHARE_REDEEMING_DISCRIMINATORS.some((discriminator) =>
    discriminator.every((byte, index) => data[index] === byte)
  );
  if (!matches) return null;
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[8 + index] as number);
  }
  return value;
}

/** SPL Token `CloseAccount` opcode: one byte, 9. */
const CLOSE_ACCOUNT_OPCODE = 9;

/**
 * Is this the SDK's own close of the share ATA?
 *
 * The pinned SDK closes the emptied share ATA on a full exit, refunding the
 * owner unconditionally. SDP strips that close because account creation claims
 * cannot prove who paid its rent, including accounts pre-funded before creation.
 * The retained account stays owner-controlled for an explicit close.
 *
 * Deliberately shape-based and narrow: the token program, the one-byte
 * CloseAccount opcode, and the share ATA as the account being closed. A close
 * of any OTHER account is left alone — it is not SDP's to own, and stripping
 * it would silently change what the SDK asked the chain to do.
 */
export function isShareAtaCloseInstruction(instruction: Instruction, shareAta: Address): boolean {
  if (instruction.programAddress !== TOKEN_PROGRAM_ADDRESS) return false;
  const data = instruction.data;
  if (data?.length !== 1 || data[0] !== CLOSE_ACCOUNT_OPCODE) return false;
  return instruction.accounts?.[0]?.address === shareAta;
}
