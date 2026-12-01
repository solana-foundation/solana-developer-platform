import {
  canRequestCustodyProposalCancellation,
  isTerminalCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import type { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import type { FireblocksSigningProposalRow } from "@/db/repositories/fireblocks-signing-proposal";
import { conflict } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import {
  createOrgTransferProposalCanceller,
  createOrgTransferProposalReader,
} from "@/services/solana/signer";
import type { Env } from "@/types/env";

/** A create the provider never accepted is expired once it ages past a day unread. */
export const FIREBLOCKS_UNACCEPTED_PROPOSAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function readFireblocksSigningProposal(
  env: Env,
  repo: FireblocksProposalsRepository,
  row: FireblocksSigningProposalRow
) {
  const reader = await createOrgTransferProposalReader(
    env,
    row.organization_id,
    row.project_id,
    row.custody_wallet_id,
    row.binding
  );
  const result = await reader.read(row.id);
  if (!result) {
    if (
      row.state.providerTransactionId === null &&
      Date.now() - Date.parse(row.created_at) >= FIREBLOCKS_UNACCEPTED_PROPOSAL_MAX_AGE_MS
    )
      await repo.failUnaccepted(row.id);
    return null;
  }
  if (
    result.externalTxId !== row.id ||
    result.operation !== row.binding.operation ||
    result.assetId !== row.binding.assetId ||
    result.source?.type !== "VAULT_ACCOUNT" ||
    result.source.id !== row.binding.vaultAccountId ||
    (row.state.providerTransactionId !== null && row.state.providerTransactionId !== result.id)
  )
    throw conflict("Fireblocks proposal identity changed");
  await repo.observe(row.id, result.id, result.status);
  return result;
}

/**
 * Resolve account-bound access before the claim, so a setup failure surfaces while nothing is
 * claimed: only the provider POST runs after the claim, and only its result is uncertain enough
 * to record ambiguous. The claim persists the attempt before I/O; stale results cannot settle a
 * newer attempt.
 */
export async function cancelFireblocksSigningProposal(
  env: Env,
  repo: FireblocksProposalsRepository,
  row: FireblocksSigningProposalRow
): Promise<{ attempted: boolean; acknowledged: boolean }> {
  // The caller's row predates this tick's writes: expire, the provider read and concurrent
  // viewers may have moved it, so re-check the cancellation guard on a fresh read. Access is
  // resolved only when a claim could actually proceed, never once per tick.
  const current = await repo.require(row.id);
  if (!canRequestCustodyProposalCancellation(current.state, new Date().toISOString()))
    return { attempted: false, acknowledged: false };
  const canceller = await createOrgTransferProposalCanceller(
    env,
    current.organization_id,
    current.project_id,
    current.custody_wallet_id,
    current.binding
  );
  // A credential, binding or KMS failure never sent the POST: it throws here, before the claim
  // consumes an attempt, so the next reconciliation tick can retry immediately.
  const access = await canceller.prepare();
  const claimed = await repo.claimCancellation(row.id);
  if (!claimed) return { attempted: false, acknowledged: false };
  const providerId = claimed.state.providerTransactionId;
  if (providerId === null) throw conflict("Fireblocks proposal has no provider transaction");
  let acknowledged: boolean;
  try {
    // Only the provider POST can fail here: its result may have been accepted, so it alone
    // records cancel_ambiguous.
    acknowledged = await canceller.cancel(providerId, access);
  } catch (error) {
    await repo.recordCancellation(row.id, claimed.state.cancelAttempt, "cancel_ambiguous");
    getLogger().warn(
      { proposalId: row.id, ...describeError(error) },
      "fireblocks_proposal_cancellation_unknown"
    );
    return { attempted: true, acknowledged: false };
  }
  await repo.recordCancellation(
    row.id,
    claimed.state.cancelAttempt,
    acknowledged ? "cancel_accepted" : "cancel_declined"
  );
  return { attempted: true, acknowledged };
}

/** Viewer refresh observes without provider cancellation; the reconciliation worker owns that. */
export async function refreshFireblocksSigningProposal(
  env: Env,
  repo: FireblocksProposalsRepository,
  row: FireblocksSigningProposalRow
): Promise<{ row: FireblocksSigningProposalRow; polled: boolean }> {
  if (isTerminalCustodyProposalPhase(row.state.providerPhase) || !(await repo.claimPoll(row.id)))
    return { row: await repo.require(row.id), polled: false };
  await repo.expire(row.id);
  await readFireblocksSigningProposal(env, repo, row);
  return { row: await repo.require(row.id), polled: true };
}

/** Recovery never returns signatures or resumes a request. It can only observe and cancel. */
export async function pollFireblocksSigningProposal(
  env: Env,
  repo: FireblocksProposalsRepository,
  row: FireblocksSigningProposalRow
): Promise<{ row: FireblocksSigningProposalRow; polled: boolean }> {
  if (isTerminalCustodyProposalPhase(row.state.providerPhase))
    return { row: await repo.require(row.id), polled: false };
  await repo.expire(row.id);
  // A dashboard viewer's status-read lease only dedups the provider read; cancellation
  // keeps its own claim, so an open page cannot starve a stopped request's cancellation.
  const readRan = await repo.claimPoll(row.id);
  try {
    if (readRan) await readFireblocksSigningProposal(env, repo, row);
  } finally {
    await cancelFireblocksSigningProposal(env, repo, row);
  }
  return { row: await repo.require(row.id), polled: readRan };
}
