import type { EarnMovementDirection } from "@sdp/types/earn";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import { getBase58Decoder } from "@solana/kit";
import { getDb } from "@/db/client";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";

/** The fund and settlement token every seeded WisdomTree order uses. */
export const WISDOMTREE_ORDER_FUND = WISDOMTREE_FUNDS[0];
export const WISDOMTREE_ORDER_USDC = required(wellKnownMint("USDC", "mainnet-beta"));

/**
 * Record a WisdomTree order whose source transaction is final and whose
 * delivery SDP has not seen.
 *
 * @param order.source - The order's own transaction signature.
 * @param order.amount - USDC for a deposit, shares for a withdrawal.
 */
export async function seedOpenWisdomTreeOrder(order: {
  organizationId: string;
  projectId: string;
  ownerAddress: string;
  direction: EarnMovementDirection;
  source: string;
  amount: string;
}) {
  const { organizationId, direction, source, amount } = order;
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const builds = createPostgresEarnWalletTransactionsRepository(getDb(env));
  const holding = {
    organizationId,
    projectId: order.projectId,
    environment: "production" as const,
    provider: "wisdomtree",
    vaultAddress: WISDOMTREE_ORDER_FUND.mint,
    ownerAddress: order.ownerAddress,
    shareMint: WISDOMTREE_ORDER_FUND.mint,
  };
  const signed = async (kind: EarnMovementDirection, signature: string, positionId?: string) => {
    const build = await builds.create({
      ...holding,
      id: `wt-build-${crypto.randomUUID()}`,
      direction: kind,
      tokenMint: WISDOMTREE_ORDER_USDC,
      label: WISDOMTREE_ORDER_FUND.name,
      positionId,
      denomination: kind === "deposit" ? WISDOMTREE_ORDER_USDC : WISDOMTREE_ORDER_FUND.mint,
      amountRequested: amount,
      createsShareAccount: false,
      unsignedTransaction: "AQID",
      lastValidBlockHeight: "100",
    });
    return {
      ...holding,
      walletTransactionId: build.id,
      signature,
      signedTransaction: "AQID",
      lastValidBlockHeight: "100",
      requestId: crypto.randomUUID(),
      idempotencyFingerprint: crypto.randomUUID(),
    };
  };
  // A redemption needs a holding: a deposit that fails, so only the redemption stays open.
  const holdingSource = getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(64)));
  const deposit = await ledger.createSignedWalletDepositIntent({
    ...(await signed("deposit", direction === "deposit" ? source : holdingSource)),
    tokenMint: WISDOMTREE_ORDER_USDC,
    label: WISDOMTREE_ORDER_FUND.name,
    requestedAmount: amount,
  });
  let { movement } = deposit;
  if (direction === "withdrawal") {
    await ledger.advanceVaultMovement({
      movementId: movement.id,
      organizationId,
      toStatus: "failed",
      failureReason: "Independent existing holding",
    });
    ({ movement } = await ledger.createSignedWalletWithdrawalIntent({
      ...(await signed("withdrawal", source, deposit.position.id)),
      positionId: deposit.position.id,
      requestedShares: amount,
    }));
  }
  const observedAt = new Date().toISOString();
  await ledger.advanceVaultMovement({
    movementId: movement.id,
    organizationId,
    toStatus: "confirmed",
    confirmedAt: observedAt,
  });
  await ledger.recordVaultMovementChainFinalization({
    movementId: movement.id,
    organizationId,
    observedAt,
  });
  return {
    movementId: movement.id,
    /** The order's movement as it stands now. */
    read: async () =>
      required(await ledger.getMovementById({ organizationId, movementId: movement.id })),
  };
}
