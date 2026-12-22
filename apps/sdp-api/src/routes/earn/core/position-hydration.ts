import type { EarnCorePosition } from "@sdp/types/earn-core";
import { normalizeNullableStoredTimestamp, normalizeStoredTimestamp } from "@sdp/types/timestamps";
import { getDb } from "@/db/client";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import {
  createPostgresEarnMovementsRepository,
  type EarnMovementsRepository,
  type EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
import { getAuth } from "@/lib/auth";
import { internalError } from "@/lib/errors";
import type { AppContext } from "@/routes/earn/context";
import {
  closeEmptyHydratedPositions,
  type HydratedVaultPositionValue,
  hydrateVaultPositions,
  markVaultPositionRowsRead,
  type VaultPositionHydrationOptions,
} from "@/routes/earn/handlers/vault-position-hydration";
import type { EarnPositionHolding } from "@/routes/earn/position-summary";
import { getLogger } from "@/runtime/logger";
import {
  type EarnSettledPrincipal,
  earnedFigures,
  type PositionLedgerRead,
} from "./position-ledger";

/**
 * Keep live balances available if the separate observation transaction rolls
 * back. Only positions whose accounting needed the missing evidence lose
 * their estimates, just as when another reader won the position lock.
 */
export async function recordPositionObservations(
  repository: Pick<EarnMovementsRepository, "recordPositionObservations">,
  { principals, batch }: PositionLedgerRead
) {
  if (batch.observations.length === 0) return principals;
  let recorded: ReadonlySet<string>;
  try {
    recorded = await repository.recordPositionObservations(batch);
  } catch {
    // Database errors can contain the failing row. Keep wallet data out of logs.
    getLogger().warn(
      { environment: batch.environment, observationCount: batch.observations.length },
      "Earn position observations could not be saved. Withholding affected earnings."
    );
    recorded = new Set();
  }
  const confirmed = new Map(principals);
  for (const { positionId } of batch.observations) {
    if (!recorded.has(positionId)) confirmed.set(positionId, null);
  }
  return confirmed;
}

/** List and detail resolve the same identities before one batched provider read. */
export async function hydrateEarnPositionRows(
  c: AppContext,
  rows: readonly EarnReadablePositionRow[],
  walletAddresses: ReadonlyMap<string, string>,
  options: Omit<VaultPositionHydrationOptions, "rowsReadAt"> & {
    discoveredIds?: ReadonlySet<string>;
  }
): Promise<{
  holdings: EarnPositionHolding[];
  live: Map<string, HydratedVaultPositionValue>;
  closedPositionIds: ReadonlySet<string>;
}> {
  const rowsReadAt = markVaultPositionRowsRead();
  const { discoveredIds, ...hydrationOptions } = options;
  const holdings = rows.map((row): EarnPositionHolding => {
    const ownerAddress = row.custody_wallet_id
      ? walletAddresses.get(row.custody_wallet_id)
      : row.owner_address;
    if (!ownerAddress || !row.vault_address || !row.token_mint || !row.share_mint)
      throw internalError("Earn position is missing its instrument identity");
    return {
      id: row.id,
      provider: row.provider,
      providerReference: row.vault_address,
      // The saved title when an override is active; `label` stays the raw
      // value a write must save.
      label: row.display_label,
      ownerAddress,
      tokenMint: row.token_mint,
      shareMint: row.share_mint,
      shareAtaRentFunder: row.share_ata_rent_funder,
      costBasisKnown: row.cost_basis_known !== false,
      createdAt: normalizeStoredTimestamp(row.created_at),
      closedAt: normalizeNullableStoredTimestamp(row.closed_at),
      updatedAt: row.updated_at,
    };
  });
  const live = await hydrateVaultPositions(
    c,
    holdings.map((holding) => ({
      id: holding.id,
      provider: holding.provider,
      providerReference: holding.providerReference,
      ownerAddress: holding.ownerAddress,
      tokenMint: holding.tokenMint,
      shareMint: holding.shareMint,
    })),
    { ...hydrationOptions, rowsReadAt }
  );
  const repository = createPostgresEarnMovementsRepository(getDb(c.env));
  const closedPositionIds = new Set<string>();
  await closeEmptyHydratedPositions(
    async (positionId, observedUpdatedAt) => {
      const closed = await repository.closeVaultPositionIfEmpty({
        positionId,
        organizationId: getAuth(c).organizationId,
        observedUpdatedAt,
        oldestSlot: live.get(positionId)?.slots?.oldest,
      });
      if (closed) closedPositionIds.add(positionId);
      return closed;
    },
    holdings.filter((holding) => !discoveredIds?.has(holding.id)),
    live
  );
  return { holdings, live, closedPositionIds };
}

function instrumentKey(input: {
  provider: string;
  providerReference: string;
  shareMint: string;
  tokenMint: string;
}): string {
  return JSON.stringify([
    input.provider,
    input.providerReference,
    input.shareMint,
    input.tokenMint,
  ]);
}

/** Retained catalogue metadata can name a holding even after delisting. */
export function earnStrategyIdsByInstrument(
  strategies: readonly EarnStrategyRow[]
): ReadonlyMap<string, string> {
  return new Map(
    strategies.flatMap((strategy) => {
      const shareMint = strategy.share_mint;
      if (shareMint === null) return [];
      return strategy.deposit_mints.map(
        (tokenMint) =>
          [
            instrumentKey({
              provider: strategy.provider,
              providerReference: strategy.provider_reference,
              shareMint,
              tokenMint,
            }),
            strategy.id,
          ] as const
      );
    })
  );
}

/**
 * Every position surface preserves the same source, units and unknown values.
 * `principal` is the holding's own settled ledger from `readSettledPrincipals`,
 * null when unknown.
 */
export function projectEarnCorePosition(
  row: EarnReadablePositionRow,
  holding: EarnPositionHolding,
  live: HydratedVaultPositionValue | undefined,
  input: {
    discovered: boolean;
    feeSponsored: boolean;
    strategyIds: ReadonlyMap<string, string>;
    principal: EarnSettledPrincipal | null;
  }
): EarnCorePosition {
  const { principal } = input;
  const { costBasis, earned } = earnedFigures(principal, principal?.attribution?.sdpTokenValue);
  return {
    id: row.id,
    source: row.custody_wallet_id
      ? { walletId: row.custody_wallet_id }
      : { ownerAddress: holding.ownerAddress },
    strategyId: row.strategy_id ?? input.strategyIds.get(instrumentKey(holding)),
    provider: row.provider,
    providerReference: holding.providerReference,
    label: row.display_label,
    tokenMint: holding.tokenMint,
    shareMint: holding.shareMint,
    createdAt: input.discovered ? null : holding.createdAt,
    discovered: input.discovered || undefined,
    costBasisKnown: row.cost_basis_known !== false,
    costBasis,
    earned,
    periodStartedAt: principal?.periodStartedAt,
    attribution: principal?.attribution,
    closedAt: holding.closedAt,
    feeSponsored: row.custody_wallet_id !== null && input.feeSponsored,
    shares: live?.shares,
    withdrawableShares: live?.withdrawableShares,
    unlockTimestamp: live?.unlockTimestamp,
    tokenValue: live?.tokenValue,
    parIntermediate: live?.parIntermediate,
  };
}
