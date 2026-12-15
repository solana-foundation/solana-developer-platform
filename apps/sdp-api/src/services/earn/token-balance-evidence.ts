import { currentClusterScope } from "@sdp/rpc/scope";
import {
  type FetchedTransaction,
  type ParsedTokenBalance,
  type TokenBalanceDelta,
  tokenBalanceDelta,
} from "@sdp/rpc/solana";
import { MAX_TOKEN_BASE_UNITS } from "@sdp/solana/amount";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";

export type TokenMetadataProblem =
  | "token_metadata_missing"
  | "token_owner_missing"
  | "token_metadata_inconsistent";

type TokenEvidence =
  | { delta: TokenBalanceDelta | null }
  | { reason: TokenMetadataProblem | "token_identity_changed" };
type TokenMatch = { mint: string; owner: string };
type AccountBalances = { pre?: ParsedTokenBalance; post?: ParsedTokenBalance };

function createdAccount(tx: FetchedTransaction, balance: ParsedTokenBalance): boolean {
  const { accountIndex, mint, owner } = balance;
  if (tx.preBalances?.[accountIndex] === 0n) return true;
  // An ATA can be prefunded. Require initialization, since idempotent
  // creation can reuse an existing account. A close followed by a reopen
  // cannot prove that the account started empty.
  let initialized = false;
  for (const { programId, parsedType, info } of tx.instructions) {
    if (
      (programId !== SPL_TOKEN_PROGRAMS["spl-token"] &&
        programId !== SPL_TOKEN_PROGRAMS["token-2022"]) ||
      info?.account !== tx.accountKeys[accountIndex]
    )
      continue;
    if (parsedType === "closeAccount") return false;
    if (
      (parsedType === "initializeAccount" ||
        parsedType === "initializeAccount2" ||
        parsedType === "initializeAccount3") &&
      info?.mint === mint &&
      info?.owner === owner
    )
      initialized = true;
  }
  return initialized;
}

/** Index by the message account, since pre/post arrays can differ in order and length. */
function indexTokenBalances(
  tx: FetchedTransaction,
  match: TokenMatch
): Map<number, AccountBalances> | TokenMetadataProblem {
  if (!tx.tokenBalancesKnown) return "token_metadata_missing";
  const { cluster } = currentClusterScope();
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(match.mint);
  let decimals = token?.clusters.includes(cluster) ? token.decimals : undefined;
  const accounts = new Map<number, AccountBalances>();
  for (const [side, rows] of [
    ["pre", tx.preTokenBalances],
    ["post", tx.postTokenBalances],
  ] as const) {
    for (const row of rows) {
      const account = accounts.get(row.accountIndex) ?? {};
      if (!row.mint || !tx.accountKeys[row.accountIndex] || account[side])
        return "token_metadata_inconsistent";
      account[side] = row;
      accounts.set(row.accountIndex, account);
      if (row.mint !== match.mint) continue;
      if (!row.owner) return "token_owner_missing";
      decimals ??= row.decimals;
      if (
        !Number.isInteger(row.decimals) ||
        row.decimals < 0 ||
        row.decimals > 255 ||
        row.decimals !== decimals ||
        !/^\d{1,20}$/.test(row.amount) ||
        BigInt(row.amount) > MAX_TOKEN_BASE_UNITS
      )
        return "token_metadata_inconsistent";
    }
  }
  return accounts;
}

/**
 * A missing balance cannot stand for zero unless the transaction created
 * or closed that account. Otherwise a missing starting balance could book the
 * receiver's entire existing balance as income. Keep incomplete metadata
 * distinct from a complete receipt with no matching credit.
 */
export function earnTokenBalanceEvidence(tx: FetchedTransaction, match: TokenMatch): TokenEvidence {
  const accounts = indexTokenBalances(tx, match);
  if (typeof accounts === "string") return { reason: accounts };
  const matches = (row?: ParsedTokenBalance) =>
    row?.mint === match.mint && row.owner === match.owner;
  for (const [index, { pre, post }] of accounts) {
    if (!matches(pre) && !matches(post)) continue;
    if (pre && post && (pre.mint !== post.mint || pre.owner !== post.owner))
      return { reason: "token_identity_changed" };
    if (!pre && post && !createdAccount(tx, post)) return { reason: "token_metadata_missing" };
    if (!post && tx.postBalances?.[index] !== 0n) return { reason: "token_metadata_missing" };
  }
  return { delta: tokenBalanceDelta(tx, match) };
}
