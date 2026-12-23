import { createHash } from "node:crypto";
import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type { EarnCorePosition } from "@sdp/types/earn-core";
import { normalizeNullableStoredTimestamp, normalizeStoredTimestamp } from "@sdp/types/timestamps";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import type {
  EarnMovementsRepository,
  EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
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
import { logEvent } from "@/runtime/money-path-events";
import { DISCOVERED_EARN_POSITION_PREFIX } from "./discovered-position";
import {
  type EarnPositionPrincipal,
  type EarnSettledPrincipal,
  earnedFigures,
  type PositionLedgerRead,
  replayHolding,
} from "./position-ledger";

export interface HydratedEarnPage {
  holdings: EarnPositionHolding[];
  live: Map<string, HydratedVaultPositionValue>;
  discoveredIds?: ReadonlySet<string>;
}

export function holdingIdentity(holding: EarnPositionHolding) {
  return JSON.stringify([
    holding.ownerAddress,
    holding.provider,
    holding.providerReference,
    holding.tokenMint,
    holding.shareMint,
  ]);
}

/** A custody row and an address row can name the same token account. Persist
 * a change once, on one visible claim, so the next combined replay sees it. */
function sharedObservations(
  holdings: readonly EarnPositionHolding[],
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  totals: PositionLedgerRead["totals"],
  principals: Map<string, EarnPositionPrincipal | null>
) {
  const groups = new Map<string, { id: string; claims: EarnPositionPrincipal["claim"][] }>();
  for (const holding of holdings) {
    const position = principals.get(holding.id);
    if (!position?.claim.sharedHolding) continue;
    const key = holdingIdentity(holding);
    const group = groups.get(key) ?? { id: holding.id, claims: [] };
    if (holding.id < group.id) group.id = holding.id;
    group.claims.push(position.claim);
    groups.set(key, group);
  }
  const observations = [];
  for (const { id, claims } of groups.values()) {
    if (claims.length === 1) {
      // Detail and filtered lists can see only one claim on this account.
      // Compare the physical balance with all settled claims for this write
      // alone. Never assign another claim's principal to the visible row.
      const history = totals.get(id);
      if (!history?.siblingsReadyForObservation) continue;
      for (const events of history.siblingEvents) claims.push({ ...claims[0], events });
    }
    const value = live.get(id);
    const { observation } = replayHolding(claims, value);
    if (!observation) continue;
    if (!value?.slots) {
      principals.set(id, null);
      continue;
    }
    observations.push({
      positionId: id,
      ...observation,
      oldestSlot: value.slots.oldest,
      newestSlot: value.slots.newest,
    });
  }
  return observations;
}

/** Count verified discoveries, never empty catalogue candidates or customer watches.
 * Address and custody selectors for one physical balance share a digest. */
async function reportExternalDetections(
  repository: Pick<EarnMovementsRepository, "recordExternalDetections">,
  { organizationId, environment }: PositionLedgerRead["batch"],
  { holdings, live, discoveredIds }: HydratedEarnPage
) {
  if (!discoveredIds?.size) return;
  const holdingDigests: string[] = [];
  for (const holding of holdings) {
    if (!discoveredIds.has(holding.id) || !holding.id.startsWith(DISCOVERED_EARN_POSITION_PREFIX))
      continue;
    const value = live.get(holding.id);
    if (!value || isEarnVaultHoldingEmpty(value)) continue;
    holdingDigests.push(
      createHash("sha256")
        .update(JSON.stringify([organizationId, environment, holdingIdentity(holding)]))
        .digest("hex")
    );
  }
  if (!holdingDigests.length) return;
  try {
    const count = await repository.recordExternalDetections({
      organizationId,
      environment,
      holdingDigests,
    });
    if (count > 0)
      logEvent("info", { event: "sdp_api_earn_external_positions_detected", environment, count });
  } catch {
    // No request identifiers, addresses or database errors in metric dimensions.
    logEvent("warn", { event: "sdp_api_earn_external_detection_failed", environment });
  }
}

async function saveObservations(
  repository: Pick<EarnMovementsRepository, "recordPositionObservations">,
  batch: PositionLedgerRead["batch"]
): Promise<ReadonlySet<string>> {
  if (!batch.observations.length) return new Set();
  try {
    return await repository.recordPositionObservations(batch);
  } catch {
    // Database errors can contain the failing row. Keep wallet data out of logs.
    getLogger().warn(
      { environment: batch.environment, observationCount: batch.observations.length },
      "Earn position observations could not be saved. Withholding affected earnings."
    );
    return new Set();
  }
}

/** Save evidence before closing an empty row. A missed write leaves that row
 * visible so a later list read can retry, including after a concurrent read. */
export async function persistPositionRead(
  repository: Pick<
    EarnMovementsRepository,
    "recordExternalDetections" | "recordPositionObservations" | "closeVaultPositionIfEmpty"
  >,
  ledger: PositionLedgerRead,
  { holdings, live, discoveredIds }: HydratedEarnPage
) {
  const principals = new Map(ledger.principals);
  const shared = sharedObservations(holdings, live, ledger.totals, principals);
  const batch = { ...ledger.batch, observations: [...ledger.batch.observations, ...shared] };
  await reportExternalDetections(repository, batch, { holdings, live, discoveredIds });
  const recorded = await saveObservations(repository, batch);
  const keepOpen = new Set(ledger.unverified);
  for (const { positionId } of batch.observations) {
    if (recorded.has(positionId)) continue;
    principals.set(positionId, null);
    keepOpen.add(positionId);
  }
  const closedPositionIds = new Set<string>();
  await closeEmptyHydratedPositions(
    async (positionId, observedUpdatedAt) => {
      const value = live.get(positionId);
      if (!value?.slots) return false;
      const closed = await repository.closeVaultPositionIfEmpty({
        positionId,
        organizationId: batch.organizationId,
        observedUpdatedAt,
        oldestSlot: value.slots.oldest,
        zero: {
          readStartedAt: batch.readStartedAt,
          observedAt: batch.observedAt,
          newestSlot: value.slots.newest,
          intermediateMint: value.parIntermediate?.mint ?? null,
        },
      });
      if (closed) closedPositionIds.add(positionId);
      return closed;
    },
    holdings.filter(({ id }) => !discoveredIds?.has(id) && !keepOpen.has(id)),
    live
  );
  return { principals, closedPositionIds };
}

/** List and detail resolve the same identities before one batched provider read. */
export async function hydrateEarnPositionRows(
  c: AppContext,
  rows: readonly EarnReadablePositionRow[],
  walletAddresses: ReadonlyMap<string, string>,
  options: Omit<VaultPositionHydrationOptions, "rowsReadAt"> & {
    discoveredIds?: ReadonlySet<string>;
  }
): Promise<HydratedEarnPage> {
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
  return { holdings, live, discoveredIds };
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
