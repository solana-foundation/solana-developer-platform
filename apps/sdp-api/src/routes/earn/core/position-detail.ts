import { currentClusterScope } from "@sdp/rpc/scope";
import {
  earnSwapSourceTokens,
  isEarnVaultHoldingEmpty,
  suggestedEarnPayoutMint,
} from "@sdp/types/earn";
import type { EarnCorePosition } from "@sdp/types/earn-core";
import { normalizeNullableStoredTimestamp } from "@sdp/types/timestamps";
import { isAddress } from "@solana/kit";
import type { z } from "zod";
import { getDb } from "@/db/client";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import {
  createPostgresEarnMovementsRepository,
  type EarnMovementsRepository,
  type EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
import { createOperationsRepository } from "@/db/repositories/operations.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { internalError, notFound, providerUnavailable } from "@/lib/errors";
import { isEarnPayoutSwapConfigured } from "@/lib/feature-flags";
import { success } from "@/lib/response";
import type { ValidatedContext } from "@/middleware/validate";
import { type AppContext, getEarnRepository } from "@/routes/earn/context";
import { parseQuery } from "@/routes/earn/handlers/shared";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";
import type { EarnPositionHolding } from "@/routes/earn/position-summary";
import { listReadableEarnWallets } from "@/routes/earn/wallet-scope";
import {
  offersInstantDirectWithdrawal,
  resolveVaultQueuedWithdrawClient,
} from "@/services/earn/execution-registry";
import { resolveVaultBalanceReadContext } from "@/services/earn/vault-balance-read-context";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import { isEarnPositionFeeSponsored } from "@/services/earn/vault-sponsorship";
import {
  DISCOVERED_EARN_POSITION_PREFIX,
  type DiscoveredEarnPositionLocator,
  parseDiscoveredEarnPositionLocator,
} from "./discovered-position";
import { discoveredEarnPositionRow } from "./position-discovery";
import {
  earnStrategyIdsByInstrument,
  hydrateEarnPositionRows,
  projectEarnCorePosition,
} from "./position-hydration";
import { readSettledPrincipals, settledPrincipalOf } from "./position-ledger";
import { type earnPositionParamsSchema, earnPositionQuerySchema } from "./read-schemas";

function positionSelector(positionId: string): DiscoveredEarnPositionLocator | null {
  if (!positionId.startsWith(DISCOVERED_EARN_POSITION_PREFIX)) return null;
  const selector = parseDiscoveredEarnPositionLocator(positionId);
  if (
    selector === null ||
    ("ownerAddress" in selector.source && !isAddress(selector.source.ownerAddress))
  )
    throw notFound("Earn position");
  return selector;
}

function requireDiscoveredHolding(value: HydratedVaultPositionValue | undefined): void {
  if (value === undefined) throw providerUnavailable("Earn position value is unavailable");
  if (isEarnVaultHoldingEmpty(value)) throw notFound("Earn position");
}

async function readPersistedClosure(
  repository: EarnMovementsRepository,
  row: EarnReadablePositionRow,
  holding: EarnPositionHolding,
  justClosed: boolean
): Promise<EarnPositionHolding> {
  if (!justClosed) return holding;
  // Return the persisted close time on the first refresh, while respecting a
  // deposit that has already reopened the holding.
  const current = await repository.getPositionById({
    organizationId: row.organization_id,
    environment: row.environment,
    positionId: row.id,
  });
  return { ...holding, closedAt: normalizeNullableStoredTimestamp(current?.closed_at ?? null) };
}

/** Deposits read to suggest a payout token; a longer history suggests none. */
const DEPOSIT_FUNDING_READ_LIMIT = 50;

/**
 * The stablecoin every recorded deposit into a tracked holding was swapped from, or null. A
 * discovered holding has no recorded deposits, and a history longer than the read suggests
 * nothing, since an older deposit could disagree, and so does a strategy that can also queue an
 * exit, whose instant route may be closed. Undefined, so the field is left out, where
 * this deployment doesn't offer payout swaps or the strategy has no instant direct exit.
 */
async function suggestPayoutMint(
  c: AppContext,
  row: Pick<
    EarnReadablePositionRow,
    "id" | "organization_id" | "environment" | "provider" | "token_mint"
  >,
  discovered: boolean
): Promise<string | null | undefined> {
  // A payout swap follows an instant direct exit in its transaction; a strategy whose exits
  // settle later offers none, and neither does a cluster with no swap stablecoins (devnet).
  if (
    !isEarnPayoutSwapConfigured(c.env) ||
    earnSwapSourceTokens(currentClusterScope().cluster).length === 0 ||
    !offersInstantDirectWithdrawal(c.env, row.provider, createVaultDeadline())
  )
    return undefined;
  // Where the instant exit can close and a queued one prepare instead, a default payout would
  // turn that withdrawal into a `delayed_route` 400; the caller can still name one.
  if (resolveVaultQueuedWithdrawClient(c.env, row.provider, createVaultDeadline()) !== null)
    return null;
  if (discovered || row.token_mint === null) return null;
  const fundingMints = await createOperationsRepository(getDb(c.env)).readDepositFundingMints({
    organizationId: row.organization_id,
    environment: row.environment,
    positionId: row.id,
    limit: DEPOSIT_FUNDING_READ_LIMIT + 1,
  });
  if (fundingMints.length > DEPOSIT_FUNDING_READ_LIMIT) return null;
  return suggestedEarnPayoutMint(fundingMints, row.token_mint, currentClusterScope().cluster);
}

/** Read one authorized holding without scanning its owner's other positions. */
export async function readEarnPosition(
  c: AppContext,
  positionId: string,
  query: z.output<typeof earnPositionQuerySchema>
): Promise<EarnCorePosition> {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const { environment, cluster } = currentClusterScope();
  const selector = positionSelector(positionId);
  let discovered = selector !== null;
  const wallets =
    selector && "ownerAddress" in selector.source
      ? []
      : await listReadableEarnWallets(c, auth, projectId);
  const addresses = new Map(wallets.map((wallet) => [wallet.id, wallet.publicKey]));
  const repository = createPostgresEarnMovementsRepository(getDb(c.env));
  const catalogue = getEarnRepository(c);
  const strategies: EarnStrategyRow[] = [];
  let row: EarnReadablePositionRow | null;
  if (selector) {
    if ("walletId" in selector.source && !addresses.has(selector.source.walletId))
      throw notFound("Earn position");
    const strategy = await catalogue.getStrategyById(selector.strategyId);
    if (!strategy || strategy.environment !== environment || strategy.host_cluster !== cluster)
      throw notFound("Earn position");
    row = discoveredEarnPositionRow(strategy, {
      organizationId: auth.organizationId,
      projectId,
      environment,
      source: selector.source,
    });
    if (!row?.vault_address || !row.token_mint || !row.share_mint) throw notFound("Earn position");
    const tracked = await repository.getReadablePositionByInstrument({
      organizationId: auth.organizationId,
      projectId,
      environment,
      provider: row.provider,
      providerReference: row.vault_address,
      tokenMint: row.token_mint,
      shareMint: row.share_mint,
      source: selector.source,
    });
    if (tracked !== null) {
      row = tracked;
      discovered = false;
    }
    strategies.push(strategy);
  } else {
    row = await repository.getReadablePositionById({
      organizationId: auth.organizationId,
      projectId,
      environment,
      positionId,
      custodyWalletIds: wallets.map((wallet) => wallet.id),
      includeClosed: query.afterMovementIds !== undefined,
    });
  }
  if (row === null) throw notFound("Earn position");
  if (!row.vault_address || !row.token_mint || !row.share_mint)
    throw internalError("Earn position is missing its instrument identity");
  // Most durable rows already name their strategy. A legacy row needs only its
  // exact instrument's retained metadata, never a catalogue scan.
  if (strategies.length === 0 && row.strategy_id == null) {
    const strategy = await catalogue.getStrategyByReference({
      provider: row.provider,
      providerReference: row.vault_address,
      environment,
    });
    if (strategy?.host_cluster === cluster) strategies.push(strategy);
  }
  const balanceContext = await resolveVaultBalanceReadContext(c.env, {
    movementIds: query.afterMovementIds?.split(",") ?? [],
    organizationId: auth.organizationId,
    projectId,
    custodyWalletIds: row.custody_wallet_id ? [row.custody_wallet_id] : [],
    includeAddress: row.custody_wallet_id === null,
    ownerAddress: row.owner_address ?? undefined,
    position: { id: row.id, provider: row.provider, providerReference: row.vault_address },
  });
  const liveReadStartedAt = Date.now();
  const { holdings, live, closedPositionIds } = await hydrateEarnPositionRows(c, [row], addresses, {
    sourceType: row.custody_wallet_id ? "wallet" : "address",
    discoveredIds: discovered ? new Set([row.id]) : undefined,
    minimumSlotByPositionId: balanceContext?.minimumSlotByPositionId,
  });
  const holding = holdings[0];
  if (!holding) throw internalError("Earn position is missing its instrument identity");
  const value = live.get(row.id);
  if (discovered) requireDiscoveredHolding(value);
  // The ledger reads after the live read, as the list's does.
  const [principals, current] = await Promise.all([
    readSettledPrincipals(
      repository,
      { organizationId: row.organization_id, environment: row.environment },
      [row],
      liveReadStartedAt
    ),
    readPersistedClosure(repository, row, holding, closedPositionIds.has(row.id)),
  ]);
  const position = projectEarnCorePosition(row, current, value, {
    discovered,
    feeSponsored: isEarnPositionFeeSponsored(
      c.env,
      row.provider,
      wallets.find((wallet) => wallet.id === row.custody_wallet_id)
    ),
    strategyIds: earnStrategyIdsByInstrument(strategies),
    principal: settledPrincipalOf(principals, row.id),
  });
  position.suggestedPayoutMint = await suggestPayoutMint(c, row, discovered);
  if (balanceContext) {
    position.balanceReadContext = {
      afterMovementIds: balanceContext.afterMovementIds,
      minimumSlot: balanceContext.minimumSlot,
      minimumSlotMovementId: balanceContext.minimumSlotMovementId,
    };
  }
  return position;
}

/** GET /v1/earn/positions/{positionId}. */
export async function getEarnPosition(
  c: ValidatedContext<{ param: typeof earnPositionParamsSchema }>
) {
  const { positionId } = c.req.valid("param");
  return success(c, await readEarnPosition(c, positionId, parseQuery(c, earnPositionQuerySchema)));
}
