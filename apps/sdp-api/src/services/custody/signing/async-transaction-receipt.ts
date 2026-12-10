import { verifyAsyncTransactionExecution } from "@sdp/custody/client";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import {
  decompileTransactionMessage,
  fetchAddressesForLookupTables,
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
import { AppError, conflict, serviceUnavailable } from "@/lib/errors";
import type { Env } from "@/types/env";

/** Reads finalized chain bytes for accounting only. These bytes must never enter an SDP broadcaster. */
export async function verifiedAsyncTransactionReceipt(env: Env, row: CustodyAsyncTransactionRow) {
  if (row.status !== "completed" || row.signature === null)
    throw conflict("Custody execution has not completed");
  if (row.verification_status === "failed")
    throw new AppError("TRANSACTION_FAILED", "The custody transaction failed on chain");
  if (row.verification_status === "verified")
    return { transaction: row.verified_transaction, blockHeight: row.executed_block_height };
  const repository = new CustodyAsyncTransactionsRepository(getDb(env), {
    organizationId: row.organization_id,
    projectId: row.project_id,
  });
  const rpc = createClusterRpc();
  const receipt = await rpc
    .getTransaction(signature(row.signature), {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send();
  if (receipt === null || receipt.meta === null)
    throw serviceUnavailable("Waiting for finalized custody execution");
  if (receipt.meta.err !== null) {
    const recorded = await repository.verificationFailed(row);
    if (recorded.verification_status === "verified")
      throw conflict("Finalized custody evidence disagrees with the recorded receipt");
    throw new AppError("TRANSACTION_FAILED", "The custody transaction failed on chain");
  }
  const wire = receipt.transaction[0];
  const executed = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  if (getSignatureFromTransaction(executed) !== row.signature)
    throw conflict("Custody receipt identity changed");
  const original = getTransactionDecoder().decode(Buffer.from(row.unsigned_transaction, "base64"));
  const decoder = getCompiledTransactionMessageDecoder();
  const requestedMessage = decoder.decode(original.messageBytes);
  const executedMessage = decoder.decode(executed.messageBytes);
  const tables = [
    ...new Set(
      [requestedMessage, executedMessage].flatMap((message) =>
        message.version === 0
          ? (message.addressTableLookups ?? []).map((table) => table.lookupTableAddress)
          : []
      )
    ),
  ];
  const addressesByLookupTableAddress =
    tables.length === 0 ? {} : await fetchAddressesForLookupTables(tables, rpc);
  verifyAsyncTransactionExecution(
    row.binding.provider,
    decompileTransactionMessage(requestedMessage, { addressesByLookupTableAddress }),
    decompileTransactionMessage(executedMessage, { addressesByLookupTableAddress })
  );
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
  // A finalized nonce advance consumed this nonce at the inclusion height. This is an observed
  // upper bound on its usability, never the input blockhash's approval deadline.
  const blockHeight = block.blockHeight.toString();
  const recorded = await repository.verified(row, wire, blockHeight);
  if (recorded.verification_status !== "verified")
    throw conflict("Finalized custody evidence disagrees with the recorded receipt");
  if (recorded.verified_transaction !== wire || recorded.executed_block_height !== blockHeight)
    throw conflict("Finalized custody receipt changed");
  return {
    transaction: recorded.verified_transaction,
    blockHeight: recorded.executed_block_height,
  };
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
