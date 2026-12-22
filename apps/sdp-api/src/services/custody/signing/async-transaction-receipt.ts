import { verifyAsyncTransactionExecution } from "@sdp/custody/client";
import type { AsyncExecutionComparison } from "@sdp/custody/provider";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import type { CustodyFinalizedContext } from "@sdp/types/custody-async-transactions";
import { MOVEMENTS } from "@sdp/types/movements";
import {
  type Address,
  type AddressesByLookupTableAddress,
  type CompiledTransactionMessage,
  decompileTransactionMessage,
  fetchAddressesForLookupTables,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  signature,
} from "@solana/kit";
import { z } from "zod";
import { getDb } from "@/db/client";
import {
  type CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import {
  conflict,
  custodyExecutionRefused,
  serviceUnavailable,
  transactionFailed,
} from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";

/**
 * A ceiling on any provider-executed transaction's fee, in lamports: instruction comparison
 * filters every ComputeBudget instruction, so appended fee or compute spend shows up only here.
 * SDP's own messages pay a signature-based base fee and never request priority fees.
 */
export const MAX_CUSTODY_EXECUTION_FEE_LAMPORTS = 1_000_000;

/** Reads finalized chain bytes for accounting only. These bytes must never enter an SDP broadcaster. */
export async function verifiedAsyncTransactionReceipt(
  env: Env,
  row: CustodyAsyncTransactionRow,
  evidence: "receipt" | "timestamp" | "events" = "receipt"
) {
  if (row.status !== "completed" || row.signature === null)
    throw conflict("Custody execution has not completed");
  if (row.verification_status === "refused") throw custodyExecutionRefused();
  if (row.verification_status === "failed")
    throw transactionFailed("The custody transaction failed on chain");
  const complete = (context: CustodyFinalizedContext) =>
    (MOVEMENTS[row.movement].module !== "earn" || context.corroborated === true) &&
    (evidence === "receipt" || context.blockTime !== null) &&
    (evidence !== "events" || (context.logs !== undefined && context.logs.length > 0));
  if (
    row.verification_status === "verified" &&
    row.finalized_context !== null &&
    complete(row.finalized_context)
  )
    return {
      transaction: row.verified_transaction,
      blockHeight: row.executed_block_height,
      finalizedContext: row.finalized_context,
    };
  const repository = new CustodyAsyncTransactionsRepository(getDb(env), {
    organizationId: row.organization_id,
    projectId: row.project_id,
  });
  const fresh = await inspectFinalizedCustodyExecution(row);
  switch (fresh.kind) {
    case "failed": {
      const recorded = await repository.verificationFailed(row);
      if (recorded.verification_status === "verified")
        throw conflict("Finalized custody evidence disagrees with the recorded receipt");
      throw transactionFailed("The custody transaction failed on chain");
    }
    case "unreadable":
      return refuseCustodyExecution(repository, row, fresh.reason);
    case "instruction_mismatch":
      return refuseCustodyExecution(repository, row, "Execution instructions or authority changed");
    case "envelope_mismatch":
      return refuseCustodyExecution(repository, row, "Execution fee payer or lifetime changed");
    case "matched":
      break;
    default: {
      const exhaustive: never = fresh;
      throw conflict(`Unknown custody comparison: ${exhaustive}`);
    }
  }
  if (BigInt(fresh.feeLamports) > BigInt(MAX_CUSTODY_EXECUTION_FEE_LAMPORTS))
    return refuseCustodyExecution(
      repository,
      row,
      `the receipt fee ${fresh.feeLamports} lamports exceeds the ${MAX_CUSTODY_EXECUTION_FEE_LAMPORTS} lamport execution ceiling`
    );
  const { wire } = fresh;
  const { blockHeight, context } = await fresh.finalizedContext(
    row.finalized_context?.logs?.length ? "events" : evidence
  );
  if (!complete(context)) throw serviceUnavailable("Waiting for finalized custody evidence");
  const recorded = await repository.verified(row, wire, blockHeight, context);
  if (recorded.verification_status !== "verified")
    throw conflict("Finalized custody evidence disagrees with the recorded receipt");
  if (recorded.verified_transaction !== wire || recorded.executed_block_height !== blockHeight)
    throw conflict("Finalized custody receipt changed");
  if (recorded.finalized_context === null || !complete(recorded.finalized_context))
    throw serviceUnavailable("Waiting for finalized execution context");
  return {
    transaction: recorded.verified_transaction,
    blockHeight: recorded.executed_block_height,
    finalizedContext: recorded.finalized_context,
  };
}

/** Read-only comparison shared by the normal verifier and audited dispute review. */
export async function inspectFinalizedCustodyExecution(row: CustodyAsyncTransactionRow) {
  if (row.status !== "completed" || row.signature === null)
    throw conflict("Custody execution has not completed");
  const corroborated = MOVEMENTS[row.movement].module === "earn";
  const rpc = createClusterRpc({ corroborateFinalizedReceipts: corroborated });
  const receipt = await rpc
    .getTransaction(signature(row.signature), {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send();
  if (receipt === null || receipt.meta === null)
    throw serviceUnavailable("Waiting for finalized custody execution");
  if (receipt.meta.err !== null) return { kind: "failed" as const };
  const wire = receipt.transaction[0];
  const executed = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  if (getSignatureFromTransaction(executed) !== row.signature)
    throw conflict("Custody receipt identity changed");
  const original = getTransactionDecoder().decode(
    getBase64Encoder().encode(row.unsigned_transaction)
  );
  const decoder = getCompiledTransactionMessageDecoder();
  const requestedMessage = decoder.decode(original.messageBytes);
  const executedMessage = decoder.decode(executed.messageBytes);
  // The requested half resolves from persisted prepare-time contents, which survive a table
  // closing. The executed half uses the receipt's own loads, naming every account the landed
  // transaction used. Neither half needs a live lookup-table read during recovery.
  const requestedAddresses = row.resolved_lookup_accounts;
  const executedAddresses = executedMessageLookupTables(
    executedMessage,
    receipt.meta.loadedAddresses
  );
  let comparison: AsyncExecutionComparison;
  try {
    comparison = verifyAsyncTransactionExecution(
      row.binding.provider,
      decompileTransactionMessage(requestedMessage, {
        addressesByLookupTableAddress: requestedAddresses,
      }),
      decompileTransactionMessage(executedMessage, {
        addressesByLookupTableAddress: executedAddresses,
      })
    );
  } catch (error) {
    return {
      kind: "unreadable" as const,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const feeLamports = receipt.meta.fee.toString();
  if (comparison.kind === "instruction_mismatch") return { ...comparison, feeLamports };
  // A review can accept a transaction another account paid for. That fee is not the wallet's.
  const walletPaid = comparison.kind === "matched" || comparison.feePayer === null;
  const logs = receipt.meta.logMessages;
  return {
    ...comparison,
    feeLamports,
    wire,
    async finalizedContext(evidence: "receipt" | "timestamp" | "events") {
      const block = await rpc
        .getBlock(receipt.slot, {
          commitment: "finalized",
          transactionDetails: "none",
          rewards: false,
          maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
        })
        .send();
      if (block === null || block.blockHeight === null)
        throw serviceUnavailable("Custody execution block is unavailable");
      // Preserve the actual inclusion height as chain evidence. Legacy build validation retains
      // its original cutoff; this observed height never becomes the request's approval deadline.
      const blockHeight = block.blockHeight.toString();
      const context: CustodyFinalizedContext = {
        slot: receipt.slot.toString(),
        blockTime: (receipt.blockTime ?? block.blockTime)?.toString() ?? null,
      };
      if (walletPaid) context.feeLamports = feeLamports;
      if (corroborated) context.corroborated = true;
      if (evidence === "events" && logs?.length) context.logs = [...logs];
      return { blockHeight, context };
    },
  };
}

/**
 * Records the refusal of a finalized execution SDP never approved and fails the lane fatally:
 * the provider's transaction is on chain, so nothing here can ever be retried through.
 */
async function refuseCustodyExecution(
  repository: CustodyAsyncTransactionsRepository,
  row: CustodyAsyncTransactionRow,
  reason: string
): Promise<never> {
  const recorded = await repository.verificationRefused(row, reason);
  if (recorded.verification_status === "verified")
    throw conflict("Finalized custody evidence disagrees with the recorded receipt");
  getLogger().fatal({
    event: "sdp_api_custody_async_verification_refused",
    provider: row.binding.provider,
    execution_id: row.id,
    signature: row.signature,
    reason,
  });
  throw custodyExecutionRefused();
}

/** Resolve a recovery batch once, before any unused block-height or expiry-proof RPC reads. */
export async function asyncCustodySignatures(
  env: Env,
  requests: readonly { organizationId: string; signature: string }[]
): Promise<ReadonlySet<string>> {
  if (requests.length === 0) return new Set<string>();
  const rows = await getDb(env).queryMany<Record<string, unknown>>(
    `SELECT DISTINCT execution.signature FROM custody_async_transactions execution
     JOIN unnest(?::text[], ?::text[]) requested(organization_id, signature)
       ON requested.organization_id = execution.organization_id AND requested.signature = execution.signature
     WHERE execution.environment = ?`,
    [
      requests.map((request) => request.organizationId),
      requests.map((request) => request.signature),
      currentClusterScope().environment,
    ]
  );
  return new Set(
    z
      .array(z.object({ signature: z.string() }))
      .parse(rows)
      .map((row) => row.signature)
  );
}

/** A provider-owned signature is observation-only in every recovery lane. */
export async function isAsyncCustodySignature(
  env: Env,
  organizationId: string,
  value: string
): Promise<boolean> {
  return (await asyncCustodySignatures(env, [{ organizationId, signature: value }])).has(value);
}

/**
 * The lookup-table contents a prepared message's accounts resolve through, for the execution row
 * to persist beside the build. Empty when the message names no lookup table.
 */
export async function resolveRequestedLookupTables(
  unsignedTransaction: string
): Promise<AddressesByLookupTableAddress> {
  const message = getCompiledTransactionMessageDecoder().decode(
    getTransactionDecoder().decode(getBase64Encoder().encode(unsignedTransaction)).messageBytes
  );
  return lookupTableContents(message);
}

/** Reads the requested message's named tables once, before reserving execution. */
async function lookupTableContents(
  message: CompiledTransactionMessage
): Promise<AddressesByLookupTableAddress> {
  const lookups = message.version === 0 ? (message.addressTableLookups ?? []) : [];
  if (lookups.length === 0) return {};
  const tables = [...new Set(lookups.map((table) => table.lookupTableAddress))];
  return fetchAddressesForLookupTables(tables, createClusterRpc());
}

/** Each message lookup's indexes name positions in its table; the receipt's flat loads fill them. */
function executedMessageLookupTables(
  message: CompiledTransactionMessage,
  loaded: {
    readonly writable: readonly Address[];
    readonly readonly: readonly Address[];
  } | null
): AddressesByLookupTableAddress {
  const tables: AddressesByLookupTableAddress = {};
  if (message.version !== 0 || message.addressTableLookups === undefined) return tables;
  if (loaded === null) throw serviceUnavailable("Waiting for finalized lookup-account metadata");
  const writableCount = message.addressTableLookups.reduce(
    (count, lookup) => count + lookup.writableIndexes.length,
    0
  );
  const readonlyCount = message.addressTableLookups.reduce(
    (count, lookup) => count + lookup.readonlyIndexes.length,
    0
  );
  if (loaded.writable.length !== writableCount || loaded.readonly.length !== readonlyCount)
    throw serviceUnavailable("Finalized lookup-account metadata is incomplete");
  let writableOffset = 0;
  let readonlyOffset = 0;
  for (const lookup of message.addressTableLookups) {
    // Positions the message never names stay unfilled: the decompiler reads
    // only the indexes the lookups carry, and sizes its range check by the
    // highest one it must reach.
    const highestIndex = Math.max(0, ...lookup.writableIndexes, ...lookup.readonlyIndexes);
    const table: Address[] = new Array(highestIndex + 1);
    lookup.writableIndexes.forEach((index, i) => {
      table[index] = loaded.writable[writableOffset + i];
    });
    writableOffset += lookup.writableIndexes.length;
    lookup.readonlyIndexes.forEach((index, i) => {
      table[index] = loaded.readonly[readonlyOffset + i];
    });
    readonlyOffset += lookup.readonlyIndexes.length;
    tables[lookup.lookupTableAddress] = table;
  }
  return tables;
}
