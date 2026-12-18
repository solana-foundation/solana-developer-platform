import * as solanaRpc from "@sdp/rpc/solana";
import type { PaymentTransferStatus } from "@sdp/types/payments";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address, signature } from "@solana/kit";
import { vi } from "vitest";
import type {
  PaymentTransferDirection,
  PaymentTransferRow,
} from "@/db/repositories/payments.repository";
import * as tokenAccounts from "@/routes/payments/token-accounts";
import type { ObservedMovement } from "@/routes/payments/transfers/observed-transfers";
import * as observedTransfers from "@/routes/payments/transfers/observed-transfers";

/**
 * A wallet's chain as the deposit sync reads it (ADR 0015), behind spies on the three reads it
 * makes: signature history, token accounts and transaction bodies.
 */
export interface FakeChain {
  /** Signature history per address, newest first. */
  history: Map<string, { signature: string; err: unknown; slot: bigint }[]>;
  /** Movements per signature. */
  movements: Map<string, ObservedMovement[]>;
  /** What a signature with no `movements` entry reads as: no body yet, or an empty transaction. */
  unlisted: "no-body" | "empty";
  /** Signatures whose body the node does not have on their next read only. */
  missingOnce: Set<string>;
  tokenAccounts: string[];
  /** Each token account's mint; one not listed holds devnet USDC. */
  tokenAccountMints: Map<string, string>;
  signatureCalls: number;
  bodyReads: number;
}

export function createFakeChain(unlisted: FakeChain["unlisted"]): FakeChain {
  return {
    history: new Map(),
    movements: new Map(),
    unlisted,
    missingOnce: new Set(),
    tokenAccounts: [],
    tokenAccountMints: new Map(),
    signatureCalls: 0,
    bodyReads: 0,
  };
}

/**
 * Answer the sync's chain reads from `chain`. Call in `beforeEach`, with `installClusterRpcStub`
 * registered so the sync can build its client and nothing reaches the network.
 */
export function installFakeChain(chain: FakeChain): void {
  vi.spyOn(solanaRpc, "getSignaturesForAddress").mockImplementation(
    async (_rpc, account, options) => {
      chain.signatureCalls++;
      const all = chain.history.get(String(account)) ?? [];
      const start =
        options?.before === undefined
          ? 0
          : all.findIndex((entry) => entry.signature === options.before) + 1;
      const untilIndex =
        options?.until === undefined
          ? all.length
          : all.findIndex((entry) => entry.signature === options.until);
      const end = untilIndex === -1 ? all.length : untilIndex;
      return all
        .slice(start, end)
        .slice(0, options?.limit ?? 100)
        .map((entry) => ({
          signature: signature(entry.signature),
          slot: entry.slot,
          err: entry.err,
          blockTime: 1_789_000_000n,
          confirmationStatus: "finalized",
        }));
    }
  );
  vi.spyOn(tokenAccounts, "getSplTokenAccountMints").mockImplementation(async () =>
    chain.tokenAccounts.map((account) => ({
      tokenAccount: address(account),
      mint: chain.tokenAccountMints.get(account) ?? WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
    }))
  );
  vi.spyOn(observedTransfers, "readObservedMovements").mockImplementation(async (entry) => {
    chain.bodyReads++;
    const key = String(entry.signature);
    if (chain.missingOnce.delete(key)) return null;
    const movements = chain.movements.get(key);
    if (movements !== undefined) return movements;
    return chain.unlisted === "no-body" ? null : [];
  });
}

/** A complete observed transfer row, as `readObservedMovements` builds one. */
export function observedRow(fields: {
  walletId: string;
  signature: string;
  sourceAddress: string;
  destinationAddress: string;
  token: string;
  amount: string;
  direction: PaymentTransferDirection;
  status?: PaymentTransferStatus;
}): PaymentTransferRow {
  const createdAt = "2026-12-15T10:00:00.000Z";
  return {
    id: `observed:${fields.signature}`,
    organization_id: "org_observed",
    project_id: "prj_observed",
    custody_wallet_id: null,
    wallet_id: fields.walletId,
    counterparty_id: null,
    source_address: fields.sourceAddress,
    destination_address: fields.destinationAddress,
    token: fields.token,
    amount: fields.amount,
    memo: null,
    type: "transfer",
    kind: fields.direction === "inbound" ? "deposit" : "pay",
    direction: fields.direction,
    status: fields.status ?? "confirmed",
    provider: null,
    provider_reference: null,
    provider_observed_at: null,
    delivery_mode: null,
    fiat_currency: null,
    fiat_amount: null,
    ramps_memo: {},
    provider_data: {},
    signature: fields.signature,
    serialized_tx: null,
    signed_transaction: null,
    last_valid_block_height: null,
    submission_started_at: null,
    slot: 100,
    block_time: null,
    fee: null,
    error: null,
    initiated_by_key_id: null,
    initiated_by_principal: null,
    idempotency_key: null,
    idempotency_fingerprint: null,
    confirmed_at: null,
    finalization_last_polled_at: null,
    recorded_movement: null,
    audit_intent_id: null,
    created_at: createdAt,
    updated_at: createdAt,
    proposal: null,
  };
}
