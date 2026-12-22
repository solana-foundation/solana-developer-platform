import type { EarnVaultQueuedWithdrawalRequest } from "@sdp/earn/types";
import { currentClusterScope } from "@sdp/rpc/scope";
import { compareDecimalAmounts } from "@sdp/solana/amount";
import type { EarnVaultWithdrawalRequestRow } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { conflict } from "@/lib/errors";
import type {
  QueuedWithdrawalActor,
  QueuedWithdrawalPosition,
} from "./vault-queued-withdraw.service";
import { withdrawalNotCancellable } from "./vault-refusals";

/** A cancellation may give back only what the authorized position's own request holds. */
export function assertWithdrawalCancelSource(
  request: EarnVaultWithdrawalRequestRow,
  actor: QueuedWithdrawalActor,
  position: QueuedWithdrawalPosition
): void {
  if (
    request.organization_id !== actor.organizationId ||
    request.project_id !== actor.projectId ||
    request.environment !== currentClusterScope().environment ||
    request.position_id !== position.id ||
    request.provider !== position.provider ||
    request.vault_address !== position.vaultAddress ||
    request.owner_address !== position.ownerAddress ||
    request.custody_wallet_id !== (position.custodyWalletId ?? null) ||
    request.token_mint !== position.tokenMint ||
    request.share_mint !== position.shareMint
  )
    throw conflict("The pending withdrawal does not match its position and source");
}

/** Expiry alone is insufficient: the same live request cycle must retain its shares. */
export function assertExpiredStrategyEscrow(
  request: EarnVaultWithdrawalRequestRow,
  live: EarnVaultQueuedWithdrawalRequest
): void {
  if (
    live.status !== "expiredCancelable" ||
    live.requestAddress !== request.request_address ||
    live.providerReference !== request.vault_address ||
    live.owner !== request.owner_address ||
    live.assetMint !== request.token_mint ||
    live.nonce !== request.nonce ||
    live.creationTimestamp !== request.creation_timestamp ||
    live.maturityTimestamp !== request.maturity_timestamp ||
    live.deadlineTimestamp !== request.deadline_timestamp ||
    compareDecimalAmounts(live.shares, request.shares) !== 0 ||
    compareDecimalAmounts(live.assets, request.quoted_assets) !== 0 ||
    compareDecimalAmounts(live.shares, "0") <= 0 ||
    BigInt(live.deadlineTimestamp) >= BigInt(Math.floor(Date.now() / 1000))
  )
    throw withdrawalNotCancellable();
}
