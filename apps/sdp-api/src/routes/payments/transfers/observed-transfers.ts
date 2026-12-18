// biome-ignore lint/style/noRestrictedImports: observed transfers read wallet signature history through the Helius-first pool
import { createClusterHistoryRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { getSignaturesForAddress, SolanaRpc } from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { formatDecimalAmount } from "@sdp/solana/amount";
import type { PaymentTransferStatus as TransferStatus } from "@sdp/types/payments";
import { SOL_MINT, SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { type Address, type Signature, type UnixTimestamp, unixTimestamp } from "@solana/kit";
import { z } from "zod";
import { observedTransferKind } from "@/db/repositories/payments.kind";
import type {
  PaymentTransferDirection as TransferDirection,
  PaymentTransferRow as TransferRow,
} from "@/db/repositories/payments.repository";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import type { AppContext } from "@/routes/payments/context";
import {
  getSplTokenAccountAddresses,
  isAssociatedTokenAccount,
} from "@/routes/payments/token-accounts";
import { getLogger } from "@/runtime/logger";
import { readTransferFees, type TransferFee } from "@/services/payments/transfer-fees";

export const SIGNATURE_HISTORY_LOOKUP_CONCURRENCY = 5;

/**
 * Cap on token-account addresses added to the signature search alongside the
 * owner address. A wallet's token-account count is unbounded external data;
 * without the cap it directly scales the getSignaturesForAddress fan-out.
 */
export const MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS = 24;

interface ParsedInstructionPayload {
  info?: Record<string, unknown>;
  type?: string;
}

interface ParsedInstructionRecord {
  parsed?: ParsedInstructionPayload;
  program?: string;
  programId?: string;
}

/**
 * Whether the Token-2022 program ran this instruction. Read by program id: jsonParsed names both
 * token programs `spl-token`.
 */
function isToken2022Instruction(instruction: ParsedInstructionRecord): boolean {
  return instruction.programId === SPL_TOKEN_PROGRAMS["token-2022"];
}

interface ParsedInstructionGroup {
  index: number;
  instructions?: readonly ParsedInstructionRecord[];
}

interface PositionedParsedInstruction {
  instruction: ParsedInstructionRecord;
  position: string;
}

interface ParsedAccountKey {
  pubkey?: string;
}

interface RpcTokenBalanceAmount {
  amount?: string;
  decimals?: number | bigint;
  uiAmountString?: string | null;
}

interface ParsedTransactionResponse {
  error?: {
    message?: string;
  };
  result?: {
    blockTime?: bigint | null;
    meta?: {
      err?: unknown;
      fee?: bigint;
      innerInstructions?: readonly ParsedInstructionGroup[] | null;
      /** Parsed per entry by `tokenAccountBalanceSchema`. */
      postTokenBalances?: readonly unknown[] | null;
      /** Parsed per entry by `tokenAccountBalanceSchema`. */
      preTokenBalances?: readonly unknown[] | null;
    } | null;
    slot?: bigint;
    transaction?: {
      message?: {
        accountKeys?: readonly (string | ParsedAccountKey)[];
        instructions?: readonly ParsedInstructionRecord[];
      };
    };
  } | null;
}

export interface ObservedTransferContext {
  organizationId: string;
  projectId: string;
  walletIdsByAddress: Map<string, string>;
  /**
   * Mints whose movements the caller never records (the deposit sync's unrecordable mints): their
   * fee schedules are not read, and a movement in one is listed without an amount.
   */
  unrecordedMints?: ReadonlySet<string>;
  /**
   * The project's other wallets: a token transfer from a context wallet into one's associated
   * account carries what that wallet can spend (`ObservedMovement.receivedAmount`), as its own
   * read would record it.
   */
  receivingAddresses?: ReadonlySet<string>;
}

type SignatureHistoryEntry = Awaited<ReturnType<typeof getSignaturesForAddress>>[number];

/**
 * One movement a parsed transaction made to or from a wallet: its row, and the instruction that
 * made it, as `outer` or `outer.inner` (`flattenParsedInstructions`).
 */
export interface ObservedMovement {
  row: TransferRow;
  position: string;
  /**
   * The destination is an address itself, or its owner's associated token account: where a sync
   * of a wallet at that address records the movement as its deposit. A send into any other token
   * account a wallet owns is not that wallet's deposit (`resolveWalletIdForTokenAccount`).
   */
  toWalletAddress?: boolean;
  /**
   * For a token transfer out to the associated account of an address in `receivingAddresses`:
   * what the receiver can spend, the amount its own read records (null when a fee the mint
   * withheld cannot be known).
   */
  receivedAmount?: string | null;
}

/**
 * The wallet a token account belongs to. An owner match counts only for the owner's associated
 * token account: SDP holds tokens nowhere else, so a deposit into any other token account the
 * wallet owns is not its activity, as balances leave it out too.
 */
function resolveWalletIdForTokenAccount(
  context: ObservedTransferContext,
  tokenAccountAddress: string,
  ownerAddress: string | null,
  associatedTokenAccounts: ReadonlySet<string>
): string | null {
  if (ownerAddress && associatedTokenAccounts.has(tokenAccountAddress)) {
    const ownerWalletId = context.walletIdsByAddress.get(ownerAddress);
    if (ownerWalletId) return ownerWalletId;
  }

  return context.walletIdsByAddress.get(tokenAccountAddress) ?? null;
}

function resolveParsedAccountKey(accountKey: string | ParsedAccountKey | undefined): string | null {
  if (typeof accountKey === "string" && accountKey.trim()) {
    return accountKey;
  }

  if (
    accountKey &&
    typeof accountKey === "object" &&
    typeof accountKey.pubkey === "string" &&
    accountKey.pubkey.trim()
  ) {
    return accountKey.pubkey;
  }

  return null;
}

/**
 * Lists every outer and inner instruction of a parsed transaction with its
 * position: `<outer>` for an outer instruction, `<outer>.<inner>` for an inner
 * one, where `<outer>` is the RPC's `innerInstructions[].index`. A position is
 * unique within its transaction, so it tells apart transfers that share every
 * other field.
 *
 * @param parsedTransaction - The parsed transaction body.
 * @returns The outer instructions in message order, then the inner ones.
 */
function flattenParsedInstructions(
  parsedTransaction: ParsedTransaction
): PositionedParsedInstruction[] {
  const topLevel = (parsedTransaction.transaction?.message?.instructions ?? []).map(
    (instruction, outerIndex) => ({ instruction, position: `${outerIndex}` })
  );
  const inner = (parsedTransaction.meta?.innerInstructions ?? []).flatMap((group) =>
    (group.instructions ?? []).map((instruction, innerIndex) => ({
      instruction,
      position: `${group.index}.${innerIndex}`,
    }))
  );
  return [...topLevel, ...inner];
}

/**
 * Builds the id of a synthesized observed transfer row. One transfer
 * instruction yields one row per wallet and direction, so the instruction
 * position keeps movements that share a signature apart.
 *
 * @param params - The row's identifying fields.
 * @param params.walletId - The SDP wallet the row is listed under.
 * @param params.signature - The transaction signature.
 * @param params.position - The instruction position from flattenParsedInstructions.
 * @param params.direction - The row's direction relative to the wallet.
 * @returns The `xfr_observed_` row id.
 */
function observedTransferRowId(params: {
  walletId: string;
  signature: string;
  position: string;
  direction: TransferDirection;
}): string {
  return `xfr_observed_${params.walletId}_${params.signature}_${params.position}_${params.direction}`;
}

function resolveObservedTimestamp(blockTime: bigint | number | null | undefined): string {
  if (typeof blockTime === "bigint") {
    return new Date(Number(blockTime) * 1_000).toISOString();
  }

  if (typeof blockTime === "number" && Number.isFinite(blockTime) && blockTime > 0) {
    return new Date(blockTime * 1_000).toISOString();
  }

  return new Date().toISOString();
}

function resolveObservedSlot(
  freshSlot: bigint | null | undefined,
  cachedSlot: bigint | null | undefined
): number | null {
  if (typeof freshSlot === "bigint") {
    return Number(freshSlot);
  }

  return typeof cachedSlot === "bigint" ? Number(cachedSlot) : null;
}

function readInstructionInfoString(
  info: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = info?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function readInstructionInfoInteger(
  info: Record<string, unknown> | undefined,
  key: string
): bigint | null {
  const value = info?.[key];

  if (typeof value === "bigint") {
    return value >= 0n ? value : null;
  }

  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }

  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  ) {
    return BigInt(value);
  }

  return null;
}

function readTokenAmountInfo(
  info: Record<string, unknown> | undefined
): { amount: bigint; decimals: number; uiAmount: string | null } | null {
  const rawTokenAmount = info?.tokenAmount;
  if (!rawTokenAmount || typeof rawTokenAmount !== "object" || Array.isArray(rawTokenAmount)) {
    const rawAmount = readInstructionInfoInteger(info, "amount");
    const rawDecimals = info?.decimals;
    const decimalsValue = typeof rawDecimals === "bigint" ? Number(rawDecimals) : rawDecimals;
    if (
      rawAmount === null ||
      typeof decimalsValue !== "number" ||
      !Number.isFinite(decimalsValue) ||
      !Number.isInteger(decimalsValue)
    ) {
      return null;
    }

    return {
      amount: rawAmount,
      decimals: decimalsValue,
      uiAmount: formatDecimalAmount(rawAmount, decimalsValue),
    };
  }

  // SAFETY: a non-array object; every RpcTokenBalanceAmount field is optional and each read
  // below checks its value's type before using it.
  const tokenAmountRecord = rawTokenAmount as RpcTokenBalanceAmount;

  const amountValue =
    typeof tokenAmountRecord.amount === "string" && /^\d+$/.test(tokenAmountRecord.amount)
      ? BigInt(tokenAmountRecord.amount)
      : null;
  const rawDecimals =
    typeof tokenAmountRecord.decimals === "bigint"
      ? Number(tokenAmountRecord.decimals)
      : tokenAmountRecord.decimals;
  const decimalsValue =
    typeof rawDecimals === "number" && Number.isFinite(rawDecimals) && Number.isInteger(rawDecimals)
      ? rawDecimals
      : null;

  if (amountValue === null || decimalsValue === null) {
    return null;
  }

  return {
    amount: amountValue,
    decimals: decimalsValue,
    uiAmount:
      typeof tokenAmountRecord.uiAmountString === "string" &&
      tokenAmountRecord.uiAmountString.trim()
        ? tokenAmountRecord.uiAmountString
        : formatDecimalAmount(amountValue, decimalsValue),
  };
}

function compareSignatureHistoryDesc(
  left: SignatureHistoryEntry,
  right: SignatureHistoryEntry
): number {
  const leftBlockTime = left.blockTime ?? 0n;
  const rightBlockTime = right.blockTime ?? 0n;

  if (leftBlockTime !== rightBlockTime) {
    return leftBlockTime > rightBlockTime ? -1 : 1;
  }

  if (left.slot !== right.slot) {
    return left.slot > right.slot ? -1 : 1;
  }

  return String(left.signature).localeCompare(String(right.signature));
}

export function dedupeSignatureHistory(
  signatures: SignatureHistoryEntry[],
  limit: number
): SignatureHistoryEntry[] {
  const bySignature = new Map<string, SignatureHistoryEntry>();

  for (const signatureInfo of signatures) {
    bySignature.set(String(signatureInfo.signature), signatureInfo);
  }

  return Array.from(bySignature.values()).sort(compareSignatureHistoryDesc).slice(0, limit);
}

export async function resolveWalletTokenAccountAddresses(
  c: AppContext,
  rpc: SolanaRpc,
  owner: Address,
  walletId: string
): Promise<Address[]> {
  try {
    return await getSplTokenAccountAddresses(rpc, owner);
  } catch (error) {
    getLogger().error(
      {
        requestId: c.get("requestId"),
        walletId,
        owner,
        error: error instanceof Error ? error.message : String(error),
      },
      "listTransfers: failed to fetch token accounts for wallet history"
    );
    return [];
  }
}

type ParsedTransaction = NonNullable<ParsedTransactionResponse["result"]>;

/**
 * A transaction as the movement builder reads it: the RPC's jsonParsed body, or a finalized raw
 * body normalized to the same fields (`services/payments/raw-transaction-evidence.ts`).
 */
export type TransactionEvidence = ParsedTransaction;
export type TransactionEvidenceInstruction = ParsedInstructionRecord;

/**
 * Cap on cached parsed transactions. Only finalized transaction bodies are
 * cached — a finalized transaction's instructions, balances, and placement are
 * immutable, so entries never need revalidation; the bound exists only to keep
 * memory flat as signatures rotate through the FIFO. Fork-sensitive metadata
 * (slot, blockTime) is additionally always taken from the fresh
 * signature-history entry rather than the cached body (see
 * buildObservedTransferRows).
 */
export const PARSED_TRANSACTION_CACHE_MAX_ENTRIES = 1_000;

const PARSED_TRANSACTION_CACHE_TTL_MS = 60 * 60 * 1000;

interface ParsedTransactionCacheEntry {
  expiresAt: number;
  value: ParsedTransaction;
}

const parsedTransactionCache = new Map<string, ParsedTransactionCacheEntry>();
const inFlightParsedTransactions = new Map<string, Promise<ParsedTransactionResponse["result"]>>();

function readCachedParsedTransaction(cacheKey: string): ParsedTransaction | null {
  const entry = parsedTransactionCache.get(cacheKey);
  if (!entry) {
    return null;
  }

  if (entry.expiresAt <= Date.now()) {
    parsedTransactionCache.delete(cacheKey);
    return null;
  }

  return entry.value;
}

function writeParsedTransactionCache(cacheKey: string, parsed: ParsedTransaction): void {
  if (!parsedTransactionCache.has(cacheKey)) {
    while (parsedTransactionCache.size >= PARSED_TRANSACTION_CACHE_MAX_ENTRIES) {
      const oldest = parsedTransactionCache.keys().next();
      if (oldest.done) {
        break;
      }
      parsedTransactionCache.delete(oldest.value);
    }
  }

  parsedTransactionCache.set(cacheKey, {
    value: parsed,
    expiresAt: Date.now() + PARSED_TRANSACTION_CACHE_TTL_MS,
  });
}

/**
 * A body is fork-proof only once it roots into a finalized block. Finality is
 * reported by the fresh signature-history entry (`getSignaturesForAddress`
 * returns each signature's `confirmationStatus`), not by the transaction body:
 * `getTransaction` responses carry no finality field at all, so the history —
 * which this request just fetched — is the only current source. Anything short
 * of "finalized" keeps the body uncached: a fork can still drop and re-land a
 * merely-confirmed transaction with different metadata.
 */
async function fetchParsedTransactionFromRpc(
  rpc: SolanaRpc,
  signature: Signature,
  commitment: "confirmed" | "finalized"
): Promise<ParsedTransactionResponse["result"]> {
  const parsedTransaction = await rpc
    .getTransaction(signature, {
      encoding: "jsonParsed",
      commitment,
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send();
  // SAFETY: kit types each parsed instruction's `info` as `object`; it is the RPC's open
  // jsonParsed map, which buildObservedTransferRows reads key by key and checks per value.
  // kit parses its integers (lamports, tokenAmount.decimals) to bigint, so the readers
  // accept bigint as well as string and number.
  return parsedTransaction as ParsedTransactionResponse["result"];
}

/**
 * Where the signature history says a finalized transaction landed. A body read for it that names
 * another slot or outcome is not the one the history saw, so it is never cached or recorded.
 */
interface ExpectedLanding {
  slot: bigint;
  failed: boolean;
}

/** Where a signature-history entry says its transaction landed. */
function expectedLanding(entry: SignatureHistoryEntry): ExpectedLanding {
  return { slot: BigInt(entry.slot), failed: entry.err !== null };
}

/** Whether a body landed where the signature history says its transaction did. */
function landedAsExpected(
  parsedTransaction: NonNullable<ParsedTransactionResponse["result"]>,
  expected: ExpectedLanding | undefined
): boolean {
  if (expected === undefined) return true;
  const failed = parsedTransaction.meta?.err != null;
  return parsedTransaction.slot === expected.slot && failed === expected.failed;
}

/**
 * A transaction body, from the cache, a read already under way or the RPC. With `expected`, every
 * caller checks the body it gets against where the history says the transaction landed: a cached
 * body that disagrees is evicted and a shared read that disagrees is not reused, so the caller's
 * own read reaches the RPC.
 */
async function fetchParsedTransaction(
  signature: Signature,
  isFinalized: boolean,
  expected?: ExpectedLanding
): Promise<ParsedTransactionResponse["result"]> {
  const cacheKey = `${currentClusterScope().cluster} ${signature}`;
  const cached = readCachedParsedTransaction(cacheKey);
  if (cached) {
    if (landedAsExpected(cached, expected)) return cached;
    parsedTransactionCache.delete(cacheKey);
  }

  // A finalized signature is read at finalized commitment, so its body is the rooted one; reads
  // at different commitments never share a request.
  const commitment = isFinalized ? "finalized" : "confirmed";
  const inFlightKey = `${cacheKey} ${commitment}`;
  const inFlight = inFlightParsedTransactions.get(inFlightKey);
  if (inFlight) {
    const shared = await inFlight;
    if (!shared || landedAsExpected(shared, expected)) return shared;
  }

  const pending = fetchParsedTransactionFromRpc(createClusterHistoryRpc(), signature, commitment)
    .then((parsedTransaction) => {
      // Cache a body only once the fresh signature history reports the
      // signature finalized. A null means the transaction is not yet indexed
      // at the confirmed commitment; caching it would hide a just-submitted
      // transfer until the TTL lapsed, delaying on-chain status. A
      // confirmed-but-not-finalized body stays uncached too: a fork can still
      // drop and re-land it with different metadata, so it is served fresh on
      // every read until it roots (the fetch happens per read, so freshness
      // is never traded for the cache). Failures stay uncached so the next
      // read retries.
      // A body that disagrees with the history's slot or outcome is not cached either.
      if (parsedTransaction && isFinalized && landedAsExpected(parsedTransaction, expected)) {
        writeParsedTransactionCache(cacheKey, parsedTransaction);
      }
      return parsedTransaction;
    })
    .finally(() => {
      if (inFlightParsedTransactions.get(inFlightKey) === pending) {
        inFlightParsedTransactions.delete(inFlightKey);
      }
    });
  inFlightParsedTransactions.set(inFlightKey, pending);

  return pending;
}

/**
 * The network fee a parsed transaction paid, as the transfer row stores it.
 *
 * @param parsedTransaction - The parsed transaction body.
 * @returns The fee in lamports, or null when the body carries no meta.
 */
/**
 * The network fee the transfer's source paid, in lamports: the transaction's fee when the source
 * is its fee payer (the first account key), 0 when someone else paid it, such as a sponsor, and
 * null when either is unknown. A row's `fee` is what its source wallet paid (HOO-2614).
 */
function observedFee(
  parsedTransaction: ParsedTransaction,
  sourceAddress: string,
  feePayer: string | undefined
): number | null {
  if (parsedTransaction.meta?.fee === undefined || feePayer === undefined) {
    return null;
  }
  return feePayer === sourceAddress ? Number(parsedTransaction.meta.fee) : 0;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Parsed transaction synthesis intentionally handles both SOL and SPL transfers in one pass.
function buildObservedTransferRows(
  parsedTransaction: ParsedTransactionResponse["result"],
  signatureInfo: SignatureHistoryEntry,
  context: ObservedTransferContext,
  tokenAccounts: TransactionTokenAccounts,
  fees: ReadonlyMap<string, TransferFee>
): ObservedMovement[] {
  if (!parsedTransaction) {
    return [];
  }
  const { associated: associatedTokenAccounts, metadata: tokenAccountMetadata } = tokenAccounts;

  const signature = String(signatureInfo.signature);
  // A transaction confirmed on a minority fork can be dropped and re-land in a
  // different slot, so slot and blockTime always come from the fresh
  // signature-history entry; the cached body's copy is only a fallback for
  // history entries that lack the metadata.
  const timestamp = resolveObservedTimestamp(
    signatureInfo.blockTime ?? parsedTransaction.blockTime
  );
  const slot = resolveObservedSlot(signatureInfo.slot, parsedTransaction.slot);
  const status: TransferStatus = parsedTransaction.meta?.err ? "failed" : "confirmed";

  const accountKeys = (parsedTransaction.transaction?.message?.accountKeys ?? [])
    .map((accountKey) => resolveParsedAccountKey(accountKey))
    .filter((accountKey): accountKey is string => Boolean(accountKey));
  const observedRows: ObservedMovement[] = [];
  const instructions = flattenParsedInstructions(parsedTransaction);
  const mentions = countTokenAccountMentions(instructions);

  for (const { instruction, position } of instructions) {
    const parsedType = instruction.parsed?.type;
    const info = instruction.parsed?.info;

    if (!parsedType || !info) {
      continue;
    }

    // `transferWithSeed` moves lamports from a seed-derived source with the same fields.
    if (
      (instruction.program ?? "").startsWith("system") &&
      (parsedType === "transfer" || parsedType === "transferWithSeed")
    ) {
      const sourceAddress = readInstructionInfoString(info, "source");
      const destinationAddress = readInstructionInfoString(info, "destination");
      const lamports = readInstructionInfoInteger(info, "lamports");

      if (!sourceAddress || !destinationAddress || lamports === null) {
        continue;
      }

      const sourceWalletId = context.walletIdsByAddress.get(sourceAddress) ?? null;
      const destinationWalletId = context.walletIdsByAddress.get(destinationAddress) ?? null;
      const walletId = sourceWalletId ?? destinationWalletId;

      if (!walletId) {
        continue;
      }

      const direction: TransferDirection =
        destinationWalletId && !sourceWalletId ? "inbound" : "outbound";

      observedRows.push({
        position,
        // A System transfer counts to the address it names.
        toWalletAddress: true,
        row: {
          id: observedTransferRowId({
            walletId,
            signature,
            position,
            direction,
          }),
          organization_id: context.organizationId,
          project_id: context.projectId,
          wallet_id: walletId,
          custody_wallet_id: null,
          counterparty_id: null,
          source_address: sourceAddress,
          destination_address: destinationAddress,
          token: SOL_MINT,
          amount: formatDecimalAmount(lamports, 9),
          memo: null,
          type: "transfer",
          kind: observedTransferKind(direction),
          direction,
          status,
          provider: null,
          provider_reference: null,
          provider_observed_at: null,
          delivery_mode: null,
          fiat_currency: null,
          fiat_amount: null,
          ramps_memo: {},
          provider_data: {},
          signature,
          serialized_tx: null,
          signed_transaction: null,
          last_valid_block_height: null,
          submission_started_at: null,
          slot,
          block_time: timestamp,
          fee: observedFee(parsedTransaction, sourceAddress, accountKeys[0]),
          error: null,
          initiated_by_key_id: null,
          initiated_by_principal: null,
          idempotency_key: null,
          idempotency_fingerprint: null,
          confirmed_at: null,
          finalization_last_polled_at: null,
          recorded_movement: null,
          audit_intent_id: null,
          created_at: timestamp,
          updated_at: timestamp,
          proposal: null,
        },
      });
      continue;
    }

    const normalizedProgram = (instruction.program ?? "").toLowerCase();
    if (!normalizedProgram.includes("token")) {
      continue;
    }

    if (parsedType === "mintTo" || parsedType === "mintToChecked") {
      const destinationTokenAccount = readInstructionInfoString(info, "account");
      if (!destinationTokenAccount) {
        continue;
      }

      const destinationTokenMetadata = tokenAccountMetadata.get(destinationTokenAccount);
      const destinationOwner = destinationTokenMetadata?.owner ?? null;
      const destinationWalletId = resolveWalletIdForTokenAccount(
        context,
        destinationTokenAccount,
        destinationOwner,
        associatedTokenAccounts
      );

      if (!destinationWalletId) {
        continue;
      }

      const tokenAmount = readTokenAmountInfo(info);
      const decimals = tokenAmount?.decimals ?? destinationTokenMetadata?.decimals;
      const rawAmount = tokenAmount?.amount ?? readInstructionInfoInteger(info, "amount");
      const mint = readInstructionInfoString(info, "mint") ?? destinationTokenMetadata?.mint;
      const resolvedDecimals =
        typeof decimals === "number" && Number.isFinite(decimals) && Number.isInteger(decimals)
          ? decimals
          : null;

      if (resolvedDecimals === null || rawAmount === null || !mint) {
        continue;
      }

      const resolvedUiAmount =
        tokenAmount?.uiAmount ?? formatDecimalAmount(rawAmount, resolvedDecimals);
      const direction = "inbound";
      const sourceAddress = readInstructionInfoString(info, "mintAuthority") ?? mint;
      const destinationAddress = destinationOwner ?? destinationTokenAccount;
      observedRows.push({
        position,
        row: {
          id: observedTransferRowId({
            walletId: destinationWalletId,
            signature,
            position,
            direction,
          }),
          organization_id: context.organizationId,
          project_id: context.projectId,
          wallet_id: destinationWalletId,
          custody_wallet_id: null,
          counterparty_id: null,
          source_address: sourceAddress,
          destination_address: destinationAddress,
          token: mint,
          amount: resolvedUiAmount,
          memo: null,
          type: "transfer",
          kind: observedTransferKind(direction),
          direction,
          status,
          provider: null,
          provider_reference: null,
          provider_observed_at: null,
          delivery_mode: null,
          fiat_currency: null,
          fiat_amount: null,
          ramps_memo: {},
          provider_data: {},
          signature,
          serialized_tx: null,
          signed_transaction: null,
          last_valid_block_height: null,
          submission_started_at: null,
          slot,
          block_time: timestamp,
          fee: observedFee(parsedTransaction, sourceAddress, accountKeys[0]),
          error: null,
          initiated_by_key_id: null,
          initiated_by_principal: null,
          idempotency_key: null,
          idempotency_fingerprint: null,
          confirmed_at: null,
          finalization_last_polled_at: null,
          recorded_movement: null,
          audit_intent_id: null,
          created_at: timestamp,
          updated_at: timestamp,
          proposal: null,
        },
      });
      continue;
    }

    if (
      parsedType !== "transfer" &&
      parsedType !== "transferChecked" &&
      parsedType !== "transferCheckedWithFee"
    ) {
      continue;
    }

    const sourceTokenAccount = readInstructionInfoString(info, "source");
    const destinationTokenAccount = readInstructionInfoString(info, "destination");
    if (!sourceTokenAccount || !destinationTokenAccount) {
      continue;
    }

    const sourceTokenMetadata = tokenAccountMetadata.get(sourceTokenAccount);
    const destinationTokenMetadata = tokenAccountMetadata.get(destinationTokenAccount);
    const sourceOwner = sourceTokenMetadata?.owner ?? null;
    const destinationOwner = destinationTokenMetadata?.owner ?? null;
    const sourceWalletId = resolveWalletIdForTokenAccount(
      context,
      sourceTokenAccount,
      sourceOwner,
      associatedTokenAccounts
    );
    const destinationWalletId = resolveWalletIdForTokenAccount(
      context,
      destinationTokenAccount,
      destinationOwner,
      associatedTokenAccounts
    );
    const walletId = sourceWalletId ?? destinationWalletId;

    if (!walletId) {
      continue;
    }

    const tokenAmount = readTokenAmountInfo(info);
    const decimals =
      tokenAmount?.decimals ?? sourceTokenMetadata?.decimals ?? destinationTokenMetadata?.decimals;
    const rawAmount = tokenAmount?.amount ?? readInstructionInfoInteger(info, "amount");
    const mint =
      readInstructionInfoString(info, "mint") ??
      sourceTokenMetadata?.mint ??
      destinationTokenMetadata?.mint;
    const resolvedDecimals =
      typeof decimals === "number" && Number.isFinite(decimals) && Number.isInteger(decimals)
        ? decimals
        : null;

    if (resolvedDecimals === null || rawAmount === null || !mint) {
      continue;
    }

    const direction: TransferDirection =
      destinationWalletId && !sourceWalletId ? "inbound" : "outbound";
    // Money arriving is what the recipient can spend; money leaving is what left.
    const amount =
      direction === "inbound"
        ? spendableAmount({
            parsedType,
            info,
            token2022: isToken2022Instruction(instruction),
            gross: rawAmount,
            destination: destinationTokenAccount,
            received: tokenAccounts.received,
            mentions,
            fee: fees.get(mint),
          })
        : rawAmount;
    // A fee SDP cannot know (a schedule the mint no longer keeps) leaves the amount unknown: the
    // movement is still listed, never at a guessed amount.
    const uiAmount = (value: bigint | null): string | null => {
      if (value === null) return null;
      if (value === rawAmount) {
        return tokenAmount?.uiAmount ?? formatDecimalAmount(rawAmount, resolvedDecimals);
      }
      return formatDecimalAmount(value, resolvedDecimals);
    };
    const resolvedUiAmount = uiAmount(amount);
    const toWalletAddress =
      destinationOwner !== null && associatedTokenAccounts.has(destinationTokenAccount);
    // Into another wallet of the project: the amount it can spend, as its own read records it.
    const receivedAmount =
      direction === "outbound" &&
      toWalletAddress &&
      context.receivingAddresses?.has(destinationOwner) === true
        ? uiAmount(
            spendableAmount({
              parsedType,
              info,
              token2022: isToken2022Instruction(instruction),
              gross: rawAmount,
              destination: destinationTokenAccount,
              received: tokenAccounts.received,
              mentions,
              fee: fees.get(mint),
            })
          )
        : undefined;
    // A source whose owner changed in the transaction is named by its token account: neither owner
    // is known to have sent it, so no contact is matched to it.
    const sourceAddress = tokenAccounts.ownerChanged.has(sourceTokenAccount)
      ? sourceTokenAccount
      : (sourceOwner ?? sourceTokenAccount);
    const destinationAddress = destinationOwner ?? destinationTokenAccount;

    observedRows.push({
      position,
      toWalletAddress,
      receivedAmount,
      row: {
        id: observedTransferRowId({
          walletId,
          signature,
          position,
          direction,
        }),
        organization_id: context.organizationId,
        project_id: context.projectId,
        wallet_id: walletId,
        custody_wallet_id: null,
        counterparty_id: null,
        source_address: sourceAddress,
        destination_address: destinationAddress,
        token: mint,
        amount: resolvedUiAmount,
        memo: null,
        type: "transfer",
        kind: observedTransferKind(direction),
        direction,
        status,
        provider: null,
        provider_reference: null,
        provider_observed_at: null,
        delivery_mode: null,
        fiat_currency: null,
        fiat_amount: null,
        ramps_memo: {},
        provider_data: {},
        signature,
        serialized_tx: null,
        signed_transaction: null,
        last_valid_block_height: null,
        submission_started_at: null,
        slot,
        block_time: timestamp,
        fee: observedFee(parsedTransaction, sourceAddress, accountKeys[0]),
        error: null,
        initiated_by_key_id: null,
        initiated_by_principal: null,
        idempotency_key: null,
        idempotency_fingerprint: null,
        confirmed_at: null,
        finalization_last_polled_at: null,
        recorded_movement: null,
        audit_intent_id: null,
        created_at: timestamp,
        updated_at: timestamp,
        proposal: null,
      },
    });
  }

  return observedRows;
}

const nonBlankString = z.string().refine((value) => value.trim() !== "");

/**
 * The fields of an RPC token balance that attribute its account. Every balance names its mint, so
 * a record without one is malformed and skipped. Any other field that is missing or malformed
 * parses as absent, so the account keeps what its other balance named.
 */
const tokenAccountBalanceSchema = z.object({
  accountIndex: z.number(),
  owner: nonBlankString.optional().catch(undefined),
  mint: nonBlankString,
  programId: nonBlankString.optional().catch(undefined),
  uiTokenAmount: z
    .object({
      decimals: z.number().int().optional().catch(undefined),
      amount: z.string().regex(/^\d+$/).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

interface TokenAccountMetadata {
  decimals: number | null;
  mint: string | null;
  owner: string | null;
  /** The token program the balances name for the account. */
  programId: string | null;
}

interface TransactionTokenAccounts {
  /** Token accounts that are the associated token account of the owner and mint in `metadata`. */
  associated: ReadonlySet<string>;
  /** Owner, mint and decimals per token account; the post-balance owner wins over the pre one. */
  metadata: ReadonlyMap<string, TokenAccountMetadata>;
  /**
   * Base units each token account gained over the transaction (post minus pre, a missing pre
   * balance being a new account); absent when its post balance is unknown.
   */
  received: ReadonlyMap<string, bigint>;
  /**
   * Token accounts whose owner changed during the transaction (a `setAuthority`): which owner
   * held one at a given instruction is unknown, so neither is named as its sender.
   */
  ownerChanged: ReadonlySet<string>;
}

/** Token accounts a `setAuthority` instruction of the transaction gives a new owner. */
function reassignedTokenAccounts(
  parsedTransaction: NonNullable<ParsedTransactionResponse["result"]>
): string[] {
  return flattenParsedInstructions(parsedTransaction).flatMap(({ instruction }) => {
    const info = instruction.parsed?.info;
    if (!(instruction.program ?? "").toLowerCase().includes("token")) return [];
    if (instruction.parsed?.type !== "setAuthority") return [];
    if (readInstructionInfoString(info, "authorityType") !== "accountOwner") return [];
    const account = readInstructionInfoString(info, "account");
    return account ? [account] : [];
  });
}

/**
 * Each token account's owner, mint and decimals from a transaction's token balances, and which of
 * them are their owner's associated token account. Each account is derived once, under the token
 * program its balance names, or under both when the node sends none (the field is optional). The check
 * uses the same owner and mint the rows are built from, so a legacy account that changes owners
 * mid-transaction is judged against the owner it is attributed to. Derives addresses; reads
 * nothing.
 */
async function readTransactionTokenAccounts(
  parsedTransaction: ParsedTransactionResponse["result"]
): Promise<TransactionTokenAccounts> {
  if (!parsedTransaction)
    return {
      associated: new Set(),
      metadata: new Map(),
      received: new Map(),
      ownerChanged: new Set(),
    };
  const accountKeys = (parsedTransaction.transaction?.message?.accountKeys ?? [])
    .map((accountKey) => resolveParsedAccountKey(accountKey))
    .filter((accountKey): accountKey is string => Boolean(accountKey));
  const tokenAccountMetadata = new Map<string, TokenAccountMetadata>();
  const preTokenBalances = parsedTransaction.meta?.preTokenBalances ?? [];
  const postTokenBalances = parsedTransaction.meta?.postTokenBalances ?? [];
  const preAmounts = new Map<string, bigint>();
  const preOwners = new Map<string, string>();
  const received = new Map<string, bigint>();
  const ownerChanged = new Set<string>();

  for (const [index, record] of [...preTokenBalances, ...postTokenBalances].entries()) {
    const parsed = tokenAccountBalanceSchema.safeParse(record);
    if (!parsed.success) {
      continue;
    }
    const balance = parsed.data;

    const accountAddress = accountKeys[balance.accountIndex];
    if (!accountAddress) {
      continue;
    }

    const current = tokenAccountMetadata.get(accountAddress) ?? {
      owner: null,
      mint: null,
      programId: null,
      decimals: null,
    };

    tokenAccountMetadata.set(accountAddress, {
      owner: balance.owner ?? current.owner,
      mint: balance.mint,
      programId: balance.programId ?? current.programId,
      decimals: balance.uiTokenAmount?.decimals ?? current.decimals,
    });
    if (balance.owner) {
      if (index < preTokenBalances.length) {
        preOwners.set(accountAddress, balance.owner);
      } else if ((preOwners.get(accountAddress) ?? balance.owner) !== balance.owner) {
        ownerChanged.add(accountAddress);
      }
    }
    const amount = balance.uiTokenAmount?.amount;
    if (amount === undefined) continue;
    if (index < preTokenBalances.length) {
      preAmounts.set(accountAddress, BigInt(amount));
    } else {
      received.set(accountAddress, BigInt(amount) - (preAmounts.get(accountAddress) ?? 0n));
    }
  }

  // An owner reassigned by `setAuthority` changed whatever the balances show: a new account has
  // no pre balance to compare.
  for (const account of reassignedTokenAccounts(parsedTransaction)) ownerChanged.add(account);

  const associated = await Promise.all(
    [...tokenAccountMetadata].map(async ([account, { owner, mint, programId }]) =>
      owner && mint && (await isAssociatedTokenAccount(account, owner, mint, programId))
        ? account
        : null
    )
  );
  return {
    associated: new Set(associated.filter((account): account is string => account !== null)),
    metadata: tokenAccountMetadata,
    received,
    ownerChanged,
  };
}

/**
 * The instruction fields that name a token account whose balance the instruction can move. A
 * Token-2022 withheld-fee withdrawal credits `feeRecipient`.
 */
const BALANCE_ACCOUNT_KEYS = ["source", "destination", "account", "feeRecipient"] as const;

/**
 * Whether an instruction is associated token account setup, which never changes a token balance:
 * `create` opens the account empty, and `createIdempotent` does that or nothing. A wrapped SOL
 * account is the exception, since it opens holding any lamports already sent to its address.
 */
function isBalanceNeutralSetup(instruction: PositionedParsedInstruction["instruction"]): boolean {
  const type = instruction.parsed?.type;
  return (
    instruction.program === "spl-associated-token-account" &&
    (type === "create" || type === "createIdempotent") &&
    readInstructionInfoString(instruction.parsed?.info, "mint") !== SOL_MINT
  );
}

/**
 * Token accounts each token instruction of the transaction names, counted per account. Setup
 * that moves no balance (`isBalanceNeutralSetup`) is not counted.
 */
function countTokenAccountMentions(
  instructions: readonly PositionedParsedInstruction[]
): Map<string, number> {
  const mentions = new Map<string, number>();
  for (const { instruction } of instructions) {
    if (!(instruction.program ?? "").toLowerCase().includes("token")) continue;
    if (isBalanceNeutralSetup(instruction)) continue;
    for (const key of BALANCE_ACCOUNT_KEYS) {
      const account = readInstructionInfoString(instruction.parsed?.info, key);
      if (account) mentions.set(account, (mentions.get(account) ?? 0) + 1);
    }
  }
  return mentions;
}

/**
 * What a token transfer leaves its recipient able to spend, in base units. A Token-2022 mint
 * with a transfer fee withholds the fee in the recipient's account: `transferCheckedWithFee`
 * names it. For `transfer` and `transferChecked` the recipient's balance shows it when this is the
 * only instruction that names the account; otherwise the mint's fee schedule (`fee`, from
 * `feeAmbiguousMints`) prices it. Null when the fee cannot be known.
 */
function spendableAmount(params: {
  parsedType: string;
  info: Record<string, unknown>;
  token2022: boolean;
  gross: bigint;
  destination: string;
  received: ReadonlyMap<string, bigint>;
  mentions: ReadonlyMap<string, number>;
  fee: TransferFee | undefined;
}): bigint | null {
  if (params.parsedType === "transferCheckedWithFee") {
    const fee = readTokenAmountInfo({ tokenAmount: params.info.feeAmount });
    return fee === null || fee.amount > params.gross ? null : params.gross - fee.amount;
  }
  if (!params.token2022) return params.gross;
  if (params.mentions.get(params.destination) !== 1) {
    if (params.fee === undefined) return null;
    const fee = params.fee(params.gross);
    return fee === null || fee > params.gross ? null : params.gross - fee;
  }
  const received = params.received.get(params.destination);
  return received !== undefined && received >= 0n && received < params.gross
    ? received
    : params.gross;
}

/**
 * The mints whose fee schedules a transaction's movements need: a Token-2022 `transfer` or
 * `transferChecked` into one of the context's wallets, through an account another instruction
 * also names, where the recipient's balance cannot tell the fees of its transfers apart. Money
 * leaving a wallet is recorded at what left it, and a transfer between strangers is not recorded,
 * so neither reads a mint.
 */
function feeAmbiguousMints(
  parsedTransaction: ParsedTransactionResponse["result"],
  tokenAccounts: TransactionTokenAccounts,
  context: ObservedTransferContext
): string[] {
  if (!parsedTransaction) return [];
  const instructions = flattenParsedInstructions(parsedTransaction);
  const mentions = countTokenAccountMentions(instructions);
  const mints = new Set<string>();
  for (const { instruction } of instructions) {
    const info = instruction.parsed?.info;
    const type = instruction.parsed?.type;
    if (
      !isToken2022Instruction(instruction) ||
      (type !== "transfer" && type !== "transferChecked")
    ) {
      continue;
    }
    const source = readInstructionInfoString(info, "source");
    const destination = readInstructionInfoString(info, "destination");
    if (!source || !destination || mentions.get(destination) === 1) continue;
    const walletOf = (account: string) =>
      resolveWalletIdForTokenAccount(
        context,
        account,
        tokenAccounts.metadata.get(account)?.owner ?? null,
        tokenAccounts.associated
      );
    const destinationOwner = tokenAccounts.metadata.get(destination)?.owner ?? null;
    const intoReceiver =
      destinationOwner !== null &&
      tokenAccounts.associated.has(destination) &&
      context.receivingAddresses?.has(destinationOwner) === true;
    if (walletOf(source) ? !intoReceiver : !walletOf(destination)) continue;
    const mint =
      readInstructionInfoString(info, "mint") ??
      tokenAccounts.metadata.get(destination)?.mint ??
      tokenAccounts.metadata.get(source)?.mint;
    if (mint && context.unrecordedMints?.has(mint) !== true) mints.add(mint);
  }
  return [...mints];
}

/** The fee schedules `feeAmbiguousMints` names, read only when there is one. */
function readTransactionTransferFees(
  parsedTransaction: ParsedTransactionResponse["result"],
  tokenAccounts: TransactionTokenAccounts,
  context: ObservedTransferContext
): Promise<Map<string, TransferFee>> {
  return readTransferFees(
    feeAmbiguousMints(parsedTransaction, tokenAccounts, context),
    parsedTransaction?.slot
  );
}

export async function buildObservedTransfersForSignatures(
  signatures: Array<Awaited<ReturnType<typeof getSignaturesForAddress>>[number]>,
  context: ObservedTransferContext
): Promise<TransferRow[]> {
  const movements = await buildObservedMovementsForSignatures(signatures, context);
  return movements.map((movement) => movement.row);
}

/** As `buildObservedTransfersForSignatures`, keeping each row's instruction position. */
export async function buildObservedMovementsForSignatures(
  signatures: Array<Awaited<ReturnType<typeof getSignaturesForAddress>>[number]>,
  context: ObservedTransferContext
): Promise<ObservedMovement[]> {
  if (signatures.length === 0 || context.walletIdsByAddress.size === 0) {
    return [];
  }

  // Bounded: the signature list is capped at historyLimit (200), and a bare
  // Promise.allSettled would open that many concurrent getTransaction calls
  // against the billed RPC per request.
  const settled = await mapSettledWithConcurrency(
    signatures,
    SIGNATURE_HISTORY_LOOKUP_CONCURRENCY,
    async (signatureInfo) => {
      // The history entry was fetched fresh for this request, so its
      // confirmationStatus is the current finality signal for the body gate.
      const isFinalized = signatureInfo.confirmationStatus === "finalized";
      // The landing keeps a body the history disagrees with out of the shared cache.
      const parsedTransaction = await fetchParsedTransaction(
        signatureInfo.signature,
        isFinalized,
        expectedLanding(signatureInfo)
      );
      const tokenAccounts = await readTransactionTokenAccounts(parsedTransaction);
      const fees = await readTransactionTransferFees(parsedTransaction, tokenAccounts, context);
      return buildObservedTransferRows(
        parsedTransaction,
        signatureInfo,
        context,
        tokenAccounts,
        fees
      );
    }
  );

  return settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
}

/**
 * The movements one finalized signature made to or from the context's wallets, read through the
 * same parser and body cache as the live wallet read. Unlike the live read it reports a body it
 * could not read, so a durable scan never steps past a transaction it did not see.
 *
 * @param signatureInfo - The finalized signature-history entry.
 * @param context - The project and the addresses that belong to its wallets.
 * @returns The movements, or null when the node has no body for the signature yet.
 * @throws When the RPC read fails.
 */
export async function readObservedMovements(
  signatureInfo: SignatureHistoryEntry,
  context: ObservedTransferContext
): Promise<ObservedMovement[] | null> {
  const expected = expectedLanding(signatureInfo);
  const parsedTransaction = await fetchParsedTransaction(
    signatureInfo.signature,
    signatureInfo.confirmationStatus === "finalized",
    expected
  );
  // A body from another slot or with another outcome than the history's reads as not there yet:
  // the scan stops at it and reads it again, never checkpointing past a transaction it misread.
  if (!parsedTransaction || !landedAsExpected(parsedTransaction, expected)) return null;
  const tokenAccounts = await readTransactionTokenAccounts(parsedTransaction);
  // A recorded movement keeps its time forever, so it is never stamped with the time it was read:
  // a transaction neither read names a time for takes its block's, or the read fails and retries.
  const blockTime =
    signatureInfo.blockTime ??
    (parsedTransaction.blockTime == null
      ? await readBlockTime(parsedTransaction)
      : unixTimestamp(parsedTransaction.blockTime));
  return observedMovementsIn(
    parsedTransaction,
    { ...signatureInfo, blockTime },
    context,
    tokenAccounts
  );
}

/**
 * Every movement a transaction body made to or from the context's wallets, as the deposit sync
 * records them: the jsonParsed body or a raw one normalized to it (`TransactionEvidence`).
 *
 * @throws When a mint's fee schedule read fails.
 */
export async function observedMovementsIn(
  evidence: TransactionEvidence,
  signatureInfo: SignatureHistoryEntry,
  context: ObservedTransferContext,
  tokenAccounts?: TransactionTokenAccounts
): Promise<ObservedMovement[]> {
  const accounts = tokenAccounts ?? (await readTransactionTokenAccounts(evidence));
  const fees = await readTransactionTransferFees(evidence, accounts, context);
  return buildObservedTransferRows(evidence, signatureInfo, context, accounts, fees);
}

/** What `readInboundAmountAt` found at an instruction. */
export const inboundAmountReadSchema = z.discriminatedUnion("kind", [
  /** The node has no parsed body yet, or no time for its block. */
  z.object({ kind: z.literal("unread") }),
  /** The instruction moved nothing into the owner. */
  z.object({ kind: z.literal("none") }),
  /**
   * `amount` is what the owner can spend, or null when a fee the mint withheld cannot be known;
   * `atLeast` is then the least it can be (`spendableFloor`), null when nothing bounds it.
   * `movement` is the rest of the row the deposit sync records for it.
   */
  z.object({
    kind: z.literal("moved"),
    amount: z.string().nullable(),
    atLeast: z.string().nullable(),
    movement: z.object({
      sourceAddress: z.string(),
      slot: z.number().nullable(),
      fee: z.number().nullable(),
      occurredAt: z.string(),
    }),
  }),
]);
export type InboundAmountRead = z.infer<typeof inboundAmountReadSchema>;

const TOKEN_CREDITS = new Set(["mintTo", "mintToChecked"]);
const TOKEN_DEBITS = new Set(["burn", "burnChecked"]);
const TOKEN_TRANSFERS = new Set(["transfer", "transferChecked", "transferCheckedWithFee"]);

/**
 * The least the transfer at `position` can have left its destination account, as a decimal: the
 * account's balance gain, plus what left it, less every other credit at its full amount (a
 * withheld fee only lowers a credit). Null when an instruction moves the account's balance some
 * other way, the balances do not say what it gained, or nothing positive is proven.
 */
function spendableFloor(
  parsedTransaction: NonNullable<ParsedTransactionResponse["result"]>,
  tokenAccounts: TransactionTokenAccounts,
  position: string
): string | null {
  const instructions = flattenParsedInstructions(parsedTransaction);
  const paying = instructions.find((entry) => entry.position === position);
  const account = readInstructionInfoString(paying?.instruction.parsed?.info, "destination");
  if (!account) return null;
  let floor = tokenAccounts.received.get(account);
  if (floor === undefined) return null;
  for (const { instruction, position: other } of instructions) {
    const type = instruction.parsed?.type;
    const info = instruction.parsed?.info;
    if (other === position || !type || !info) continue;
    if (!(instruction.program ?? "").toLowerCase().includes("token")) continue;
    if (isBalanceNeutralSetup(instruction)) continue;
    const named = BALANCE_ACCOUNT_KEYS.filter(
      (key) => readInstructionInfoString(info, key) === account
    );
    if (named.length === 0) continue;
    const amount = readTokenAmountInfo(info)?.amount ?? readInstructionInfoInteger(info, "amount");
    if (amount === null) return null;
    if (TOKEN_TRANSFERS.has(type) && named.includes("destination")) floor -= amount;
    else if (TOKEN_TRANSFERS.has(type) && named.includes("source")) floor += amount;
    else if (TOKEN_CREDITS.has(type)) floor -= amount;
    else if (TOKEN_DEBITS.has(type)) floor += amount;
    else return null;
  }
  const decimals = tokenAccounts.metadata.get(account)?.decimals;
  return floor <= 0n || decimals == null ? null : formatDecimalAmount(floor, decimals);
}

/**
 * What one outer instruction moved into `owner`, as the deposit sync records it: the same parser,
 * body cache, fee attribution and block time, so a payment request settles on the row a deposit
 * at that instruction would be. A block with no time yet reads as unread, never as now.
 *
 * @throws When the RPC read or a mint's fee schedule read fails.
 */
export async function readInboundAmountAt(
  signature: Signature,
  instructionIndex: number,
  owner: string,
  landed?: { slot: bigint }
): Promise<InboundAmountRead> {
  // A payment is a successful transaction; with the slot the caller read it at, a body from
  // another slot or a failed one reads as unread, so a retry reaches the RPC.
  const expected = landed === undefined ? undefined : { slot: landed.slot, failed: false };
  const parsedTransaction = await fetchParsedTransaction(signature, true, expected);
  if (!parsedTransaction || !landedAsExpected(parsedTransaction, expected)) {
    return { kind: "unread" };
  }
  return readInboundAmountIn(parsedTransaction, signature, instructionIndex, owner);
}

/**
 * As `readInboundAmountAt`, from a body the caller already holds: settlement's finalized raw
 * read, normalized, attributes the payment through this same builder.
 *
 * @throws When a block time or a mint's fee schedule read fails.
 */
export async function readInboundAmountIn(
  parsedTransaction: TransactionEvidence,
  signature: Signature,
  instructionIndex: number,
  owner: string
): Promise<InboundAmountRead> {
  const blockTime =
    parsedTransaction.blockTime == null
      ? await findBlockTime(parsedTransaction)
      : unixTimestamp(parsedTransaction.blockTime);
  if (blockTime === null) return { kind: "unread" };
  // A row's slot comes from the body: a body without one is not read yet, never slot 0.
  if (parsedTransaction.slot === undefined) return { kind: "unread" };
  const slot = parsedTransaction.slot;
  const tokenAccounts = await readTransactionTokenAccounts(parsedTransaction);
  const ownerContext: ObservedTransferContext = {
    organizationId: "",
    projectId: "",
    walletIdsByAddress: new Map([[owner, owner]]),
  };
  const fees = await readTransactionTransferFees(parsedTransaction, tokenAccounts, ownerContext);
  const movements = buildObservedTransferRows(
    parsedTransaction,
    {
      signature,
      slot,
      err: null,
      confirmationStatus: "finalized",
      blockTime,
    },
    ownerContext,
    tokenAccounts,
    fees
  );
  const position = String(instructionIndex);
  const movement = movements.find(
    ({ row, position: at }) => at === position && row.direction === "inbound"
  );
  if (movement === undefined) return { kind: "none" };
  const { row } = movement;
  if (row.source_address === null) return { kind: "none" };
  const recorded = {
    sourceAddress: row.source_address,
    slot: row.slot,
    fee: row.fee,
    occurredAt: row.created_at,
  };
  if (row.amount !== null) {
    return { kind: "moved", amount: row.amount, atLeast: row.amount, movement: recorded };
  }
  return {
    kind: "moved",
    amount: null,
    atLeast: spendableFloor(parsedTransaction, tokenAccounts, position),
    movement: recorded,
  };
}

/** The time of the transaction's block, or null when the node has none for it yet. */
async function findBlockTime(
  parsedTransaction: NonNullable<ParsedTransactionResponse["result"]>
): Promise<UnixTimestamp | null> {
  if (parsedTransaction.slot === undefined) return null;
  return createClusterHistoryRpc().getBlockTime(parsedTransaction.slot).send();
}

async function readBlockTime(
  parsedTransaction: NonNullable<ParsedTransactionResponse["result"]>
): Promise<UnixTimestamp> {
  const blockTime = await findBlockTime(parsedTransaction);
  if (blockTime === null) throw new Error("The transaction's block has no time yet");
  return blockTime;
}
