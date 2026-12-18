import { createClusterRpc } from "@sdp/rpc/factory";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import {
  type Address,
  address,
  createNoopSigner,
  fetchEncodedAccount,
  isAddress,
  type JsonParsedTokenAccount,
  type TransactionSigner,
} from "@solana/kit";
import {
  AccountState,
  decodeToken,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  getTransferCheckedWithFeeInstruction,
  type Token,
} from "@solana-program/token-2022";
import { badRequest, internalError } from "@/lib/errors";
import {
  loadPaymentMint,
  type PaymentAmountConverter,
  type PaymentMint,
} from "@/services/payments/token-amount";
import type { TransferFeeQuote } from "@/services/payments/transfer-fee";

const SPL_TOKEN_PROGRAM_ID = address(SPL_TOKEN_PROGRAMS["spl-token"]);
const SPL_TOKEN_2022_PROGRAM_ID = address(SPL_TOKEN_PROGRAMS["token-2022"]);
const SPL_TOKEN_PROGRAM_IDS = [SPL_TOKEN_PROGRAM_ID, SPL_TOKEN_2022_PROGRAM_ID] as const;

export type TokenLabelsByMint = ReadonlyMap<string, string>;

interface GetSplTokenBalancesOptions {
  tokenLabelsByMint?: TokenLabelsByMint;
  /** Refuse answers from chain state older than this slot (the node errors instead). */
  minContextSlot?: bigint;
  abortSignal?: AbortSignal;
}

/**
 * The token account an SPL transfer sends from: the owner's associated token account for the
 * mint. SDP holds, reads and sends SPL tokens only through that account.
 */
export interface SourceTokenAccount {
  tokenAccount: Address;
  decimals: number;
  /** Base units it held when read. */
  amount: bigint;
  frozen: boolean;
}

/** A source token account with its mint's token program, read once for a send to reuse. */
export interface SplTransferSource extends SourceTokenAccount {
  tokenProgram: Address;
  /** The funding check's converter; the build reuses it so both see one raw amount. */
  toBaseUnits: PaymentAmountConverter;
}

function issuedTokenLabel(mint: string, tokenLabelsByMint?: TokenLabelsByMint): string | null {
  return tokenLabelsByMint?.get(mint)?.trim() || null;
}

export function resolveTokenLabel(mint: string, tokenLabelsByMint?: TokenLabelsByMint): string {
  const issuedLabel = issuedTokenLabel(mint, tokenLabelsByMint);
  if (issuedLabel) return issuedLabel;
  const wellKnownToken = WELL_KNOWN_TOKEN_BY_MINT.get(mint);
  return wellKnownToken ? wellKnownToken.symbol : mint;
}

/**
 * Renames each balance to the label the organization issued its mint under, where it
 * did. For balances read without labels, so the read can start before the labels are
 * known and be shared across callers whose labels differ.
 */
export function withIssuedTokenLabels<T extends { mint: string; token: string }>(
  balances: readonly T[],
  tokenLabelsByMint: TokenLabelsByMint
): T[] {
  return balances.map((balance) => {
    const issuedLabel = issuedTokenLabel(balance.mint, tokenLabelsByMint);
    return issuedLabel ? { ...balance, token: issuedLabel } : balance;
  });
}

function parseTokenAmountInfo(info: JsonParsedTokenAccount): {
  mint: Address;
  amount: bigint;
  decimals: number;
  uiAmount: string;
} {
  return {
    mint: info.mint,
    amount: BigInt(info.tokenAmount.amount),
    decimals: info.tokenAmount.decimals,
    uiAmount: info.tokenAmount.uiAmountString,
  };
}

/**
 * Whether `tokenAccount` is `owner`'s associated token account for `mint`. With `tokenProgram`
 * (an RPC token balance names it when the node sends it), one derivation under that program; a
 * program that is neither SPL Token nor Token-2022 matches nothing. Without it, both programs: an
 * address matches the derivation for its own program only, so that is still exact. Reads nothing.
 */
export async function isAssociatedTokenAccount(
  tokenAccount: string,
  owner: string,
  mint: string,
  tokenProgram: string | null
): Promise<boolean> {
  if (!isAddress(owner) || !isAddress(mint)) return false;
  const programs =
    tokenProgram === null
      ? SPL_TOKEN_PROGRAM_IDS
      : SPL_TOKEN_PROGRAM_IDS.filter((programId) => programId === tokenProgram);
  const matches = await Promise.all(
    programs.map(async (programId) => {
      const [ata] = await findAssociatedTokenPda({
        owner: address(owner),
        mint: address(mint),
        tokenProgram: programId,
      });
      return ata === tokenAccount;
    })
  );
  return matches.includes(true);
}

/**
 * The owner's associated token accounts, from one `getTokenAccountsByOwner` per token program
 * (the reads discover the mints; independent, so neither waits). SDP holds tokens only in the
 * associated token account, so any other token account the owner holds is left out.
 */
export async function readOwnerAssociatedTokenAccounts(
  rpc: SolanaRpc,
  owner: Address,
  options?: { minContextSlot?: bigint; abortSignal?: AbortSignal }
): Promise<Array<{ tokenAccount: Address; info: JsonParsedTokenAccount }>> {
  const responses = await Promise.all(
    SPL_TOKEN_PROGRAM_IDS.map(async (programId) => ({
      programId,
      response: await rpc
        .getTokenAccountsByOwner(
          owner,
          { programId },
          {
            encoding: "jsonParsed",
            commitment: "confirmed",
            minContextSlot: options?.minContextSlot,
          }
        )
        .send({ abortSignal: options?.abortSignal }),
    }))
  );
  const candidates = responses.flatMap(({ programId, response }) =>
    response.value.map((account) => ({
      programId,
      pubkey: account.pubkey,
      info: account.account.data.parsed.info,
    }))
  );
  const isAta = await Promise.all(
    candidates.map(({ pubkey, info, programId }) =>
      isAssociatedTokenAccount(pubkey, owner, info.mint, programId)
    )
  );
  return candidates
    .filter((_, index) => isAta[index])
    .map(({ pubkey, info }) => ({
      tokenAccount: assertValidAddress(pubkey, "tokenAccount"),
      info,
    }));
}

/**
 * The owner's SPL balances: what each associated token account holds, one per mint. Tokens in
 * any other token account are not counted.
 */
export async function getSplTokenBalances(
  rpc: SolanaRpc,
  owner: Address,
  options?: GetSplTokenBalancesOptions
): Promise<
  Array<{ token: string; mint: string; amount: string; uiAmount: string; decimals: number }>
> {
  const accounts = await readOwnerAssociatedTokenAccounts(rpc, owner, options);

  return accounts
    .map(({ info }) => parseTokenAmountInfo(info))
    .filter((balance) => balance.amount > 0n)
    .sort((a, b) => a.mint.localeCompare(b.mint))
    .map((balance) => ({
      token: resolveTokenLabel(balance.mint, options?.tokenLabelsByMint),
      mint: balance.mint,
      amount: balance.amount.toString(),
      uiAmount: balance.uiAmount,
      decimals: balance.decimals,
    }));
}

/** The owner's associated token accounts' addresses; no other token account is included. */
export async function getSplTokenAccountAddresses(
  rpc: SolanaRpc,
  owner: Address
): Promise<Address[]> {
  const accounts = await readOwnerAssociatedTokenAccounts(rpc, owner);
  return accounts.map(({ tokenAccount }) => tokenAccount);
}

/** The owner's associated token accounts with each one's mint, from the same reads. */
export async function getSplTokenAccountMints(
  rpc: SolanaRpc,
  owner: Address
): Promise<Array<{ tokenAccount: Address; mint: string }>> {
  const accounts = await readOwnerAssociatedTokenAccounts(rpc, owner);
  return accounts.map(({ tokenAccount, info }) => ({ tokenAccount, mint: String(info.mint) }));
}

/** The owner's associated token account for a mint, as one read found it. */
export interface OwnerTokenAccount {
  tokenAccount: Address;
  /** Base units it held when read. */
  amount: bigint;
  frozen: boolean;
}

/**
 * Reads `owner`'s associated token account for `mint`: the address is derived with the mint's
 * token program (no RPC), then one `getAccountInfo`. SDP holds, reads and sends SPL tokens only
 * through this account and never scans the owner's other token accounts.
 *
 * @param owner - The wallet address.
 * @param mint - The SPL mint.
 * @param tokenProgram - The program that owns the mint (SPL Token or Token-2022).
 * @returns The account, or null when no token account is at the address.
 * @throws AppError `BAD_REQUEST` when the address holds an account another program owns, or a
 *   token account whose mint or owner is not this wallet's.
 */
export async function readOwnerAssociatedTokenAccount(
  owner: Address,
  mint: Address,
  tokenProgram: Address
): Promise<OwnerTokenAccount | null> {
  const [tokenAccount] = await findAssociatedTokenPda({ owner, mint, tokenProgram });
  return readOwnerTokenAccountAt(tokenAccount, owner, mint);
}

/** The read behind `readOwnerAssociatedTokenAccount`, at an address already derived. */
async function readOwnerTokenAccountAt(
  tokenAccount: Address,
  owner: Address,
  mint: Address
): Promise<OwnerTokenAccount | null> {
  const account = await fetchEncodedAccount(createClusterRpc(), tokenAccount, {
    commitment: "confirmed",
  });
  if (!account.exists || !holdsTokenAccount(account.programAddress)) return null;

  // Legacy and Token-2022 token accounts share the base layout; the decoder reads both.
  let data: Token;
  try {
    data = decodeToken(account).data;
  } catch {
    throw badRequest("The source wallet's associated token account data is invalid");
  }
  // A legacy token account's owner can be reassigned; the wallet can no longer sign for it then.
  if (data.mint !== mint || data.owner !== owner) {
    throw badRequest("The source wallet's associated token account belongs to another owner");
  }
  return { tokenAccount, amount: data.amount, frozen: data.state === AccountState.Frozen };
}

/**
 * The account an SPL send spends from: the owner's associated token account for the mint, in
 * one read. There is no fallback to any other token account.
 *
 * @param owner - The source wallet address.
 * @param mint - The SPL mint.
 * @param paymentMint - The mint's token program and decimals.
 * @throws AppError `BAD_REQUEST` when the wallet has no associated token account for the mint.
 */
export async function resolveSourceTokenAccount(
  owner: Address,
  mint: Address,
  paymentMint: Pick<PaymentMint, "tokenProgram" | "decimals">
): Promise<SourceTokenAccount> {
  const account = await readOwnerAssociatedTokenAccount(owner, mint, paymentMint.tokenProgram);
  if (account === null) {
    throw badRequest("Source wallet has no associated token account for this mint");
  }
  return { ...account, decimals: paymentMint.decimals };
}

/**
 * The owner's associated token account for a mint, for a flow that may create it: the address
 * is derived once and read once, and an existing account is checked for its mint, owner and
 * program like any other send's source.
 *
 * @returns The address and whether a token account holds it.
 * @throws AppError `BAD_REQUEST` as `readOwnerAssociatedTokenAccount` does.
 */
export async function resolveSourceTokenAccountOrAta(
  owner: Address,
  mint: Address,
  paymentMint: Pick<PaymentMint, "tokenProgram">
): Promise<{ tokenAccount: Address; exists: boolean }> {
  const [tokenAccount] = await findAssociatedTokenPda({
    owner,
    tokenProgram: paymentMint.tokenProgram,
    mint,
  });
  const account = await readOwnerTokenAccountAt(tokenAccount, owner, mint);
  return { tokenAccount, exists: account !== null };
}

const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");

/**
 * Whether the owner's ATA address holds its token account. Only
 * the ATA program can put a token account at that address, so an account an
 * SPL token program owns is it. Anyone can send lamports to the address
 * first, leaving a system-owned account there: that is no token account, and
 * the idempotent ATA create adopts it. An account any other program owns is
 * refused rather than treated as the source.
 */
function holdsTokenAccount(programOwner: Address | null): boolean {
  if (programOwner === null || programOwner === SYSTEM_PROGRAM_ID) return false;
  if (SPL_TOKEN_PROGRAM_IDS.some((programId) => programId === programOwner)) return true;
  throw badRequest(
    "The source wallet's token account address holds an account another program owns"
  );
}

/**
 * Build the standard SPL transfer instruction pair: an idempotent ATA
 * creation for the destination (rent paid by `ataRentPayer`) followed by a
 * transferChecked from the authority's associated token account.
 */
export async function buildSplTransferInstructions(input: {
  authority: TransactionSigner;
  destination: Address;
  mint: Address;
  amount: string;
  ataRentPayer: Address;
  /** The source this request already read, so the build reads nothing again. */
  source?: SplTransferSource;
  /**
   * The mint's transfer fee for `amount`, from `quoteTransferFee`: for a mint with a fee config,
   * the payer sends the gross through `TransferCheckedWithFee`, which fails on chain if the fee is
   * no longer that value (zero included), so the recipient still receives exactly `amount`.
   */
  transferFee?: TransferFeeQuote;
}) {
  let source = input.source;
  if (source === undefined) {
    const mint = await loadPaymentMint(input.mint);
    const account = await resolveSourceTokenAccount(input.authority.address, input.mint, mint);
    source = { ...account, ...mint };
  }
  const { tokenProgram } = source;
  const sourceTokenAccount = source;
  const transferAmount = source.toBaseUnits(input.amount);
  if (transferAmount <= 0n) {
    throw badRequest("Transfer amount must be greater than zero");
  }

  const [destinationTokenAccount] = await findAssociatedTokenPda({
    owner: input.destination,
    tokenProgram,
    mint: input.mint,
  });

  return {
    createDestinationAtaInstruction: getCreateAssociatedTokenIdempotentInstruction({
      payer: createNoopSigner(input.ataRentPayer),
      ata: destinationTokenAccount,
      owner: input.destination,
      mint: input.mint,
      tokenProgram,
    }),
    transferInstruction: transferInstruction(),
  };

  function transferInstruction() {
    const fee = input.transferFee;
    if (fee !== undefined && fee.net !== transferAmount) {
      throw internalError("Transfer fee quote does not match the transfer amount");
    }
    if (fee?.pinned) {
      if (tokenProgram !== SPL_TOKEN_2022_PROGRAM_ID) {
        throw internalError("Only a Token-2022 mint charges a transfer fee");
      }
      return getTransferCheckedWithFeeInstruction({
        source: sourceTokenAccount.tokenAccount,
        mint: input.mint,
        destination: destinationTokenAccount,
        authority: input.authority,
        amount: fee.gross,
        decimals: sourceTokenAccount.decimals,
        fee: fee.fee,
      });
    }
    return getTransferCheckedInstruction(
      {
        source: sourceTokenAccount.tokenAccount,
        mint: input.mint,
        destination: destinationTokenAccount,
        authority: input.authority,
        amount: transferAmount,
        decimals: sourceTokenAccount.decimals,
      },
      { programAddress: tokenProgram }
    );
  }
}
