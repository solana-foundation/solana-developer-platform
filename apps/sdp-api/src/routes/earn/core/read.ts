import { createHash } from "node:crypto";
import { isEarnProviderId } from "@sdp/earn";
import {
  supportsDepositEligibility,
  supportsVaultDirect,
  supportsVaultParRedemption,
  supportsVaultQueuedWithdraw,
  supportsVaultWithdraw,
} from "@sdp/earn/capabilities";
import { currentClusterScope } from "@sdp/rpc/scope";
import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type {
  EarnCorePosition,
  EarnCorePositionSummary,
  EarnCoreStrategy,
  EarnDiscoveryResponse,
  EarnPositionsResponse,
  EarnStrategyJurisdictionRules,
} from "@sdp/types/earn-core";
import type { z } from "zod";
import { getDb } from "@/db/client";
import { createEarnCompositionsRepository } from "@/db/repositories/earn-compositions.repository";
import { listActiveCustomerRoutes } from "@/db/repositories/earn-customer-routes.repository";
import {
  createPostgresEarnMovementsRepository,
  type EarnPositionRow,
  type EarnReadablePositionRow,
} from "@/db/repositories/earn-movements.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { internalError, notFound } from "@/lib/errors";
import { invalidField } from "@/lib/field-errors";
import { success } from "@/lib/response";
import type { ValidatedContext } from "@/middleware/validate";
import type { AppContext } from "@/routes/earn/context";
import { getEarnRepository } from "@/routes/earn/context";
import {
  earnJurisdictionRulesFor,
  SANCTIONED_JURISDICTIONS,
} from "@/routes/earn/handlers/jurisdictions";
import {
  decodeVaultPositionCursor,
  encodeVaultPositionCursor,
  type VaultPositionCursor,
} from "@/routes/earn/handlers/vault-position-cursor";
import {
  type HydratedVaultPositionValue,
  vaultPositionDiscoveryScope,
} from "@/routes/earn/handlers/vault-position-hydration";
import {
  collectAllEarnPositionRows,
  countsInSummary,
  type EarnPositionHolding,
  summarizeEarnPositions,
} from "@/routes/earn/position-summary";
import {
  isStrategyRowOnShelf,
  mapToEarnStrategy,
  readEarnStrategyPage,
} from "@/routes/earn/strategy-catalogue";
import { listReadableEarnWallets } from "@/routes/earn/wallet-scope";
import { earnProviderEndpointUrls } from "@/services/earn/cluster-rpc";
import {
  isEarnDirectWithdrawalConfigured,
  resolveEarnExecutionClient,
} from "@/services/earn/execution-registry";
import {
  earnJurisdictionCredentialOf,
  earnJurisdictionVerdict,
  loadEarnJurisdictionFacts,
} from "@/services/earn/jurisdiction-gate";
import { resolveVaultBalanceReadContext } from "@/services/earn/vault-balance-read-context";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import { isEarnPositionFeeSponsored } from "@/services/earn/vault-sponsorship";
import type { Env } from "@/types/env";
import { readCustomerLedgers } from "./customer-history";
import { earnCustomerTotals } from "./customer-totals";
import { parseDiscoveredEarnPositionLocator } from "./discovered-position";
import { attachPayoutSuggestions, type SuggestionRow } from "./payout-suggestion";
import { buildDiscoveredEarnPositionRows, customerPositionRows } from "./position-discovery";
import {
  earnStrategyIdsByInstrument,
  hydrateEarnPositionRows,
  projectEarnCorePosition,
} from "./position-hydration";
import {
  type EarnPositionPrincipal,
  holdingPrincipal,
  readSettledPrincipals,
  settledPrincipalOf,
} from "./position-ledger";
import type {
  earnDashboardDiscoveryQuerySchema,
  earnDashboardPositionsQuerySchema,
  earnPositionsQuerySchema,
} from "./read-schemas";

/** Why a catalogue row takes no new deposits: it is off the shelf, or no adapter can build one. */
function depositUnavailableReason(
  onShelf: boolean,
  capability: Pick<EarnCoreStrategy["capabilities"], "deposit">,
  regionAvailable: boolean
): EarnCoreStrategy["capabilities"]["depositUnavailableReason"] {
  if (!onShelf) return "catalogue_only";
  if (!capability.deposit) return "adapter_unavailable";
  if (!regionAvailable) return "region_unavailable";
  return undefined;
}

/**
 * The rules the deposit gate applies to a row, published to every caller
 * whatever its own verdict: an exempt organization's API key screens its
 * customers against them itself.
 */
function jurisdictionRulesOf(row: {
  provider: string;
  provider_reference: string;
}): EarnStrategyJurisdictionRules {
  return isEarnProviderId(row.provider)
    ? earnJurisdictionRulesFor(row.provider, row.provider_reference)
    : { basis: "unreviewed", prohibited: [...SANCTIONED_JURISDICTIONS].sort(), qualifiedOnly: [] };
}

/** The one source a positions read discovers holdings for, when it names one. */
function discoverySourceOf(
  query: Pick<z.output<typeof earnPositionsQuerySchema>, "walletId" | "ownerAddress">
): { walletId: string } | { ownerAddress: string } | null {
  if (query.walletId) return { walletId: query.walletId };
  if (query.ownerAddress) return { ownerAddress: query.ownerAddress };
  return null;
}

/**
 * The Earn shelf (`@sdp/types/earn-shelf`), without provider I/O. Catalogue-only
 * rows appear only on request, so the shelf decides what is listed as well as
 * what takes deposits.
 */
export async function readEarnDiscovery(
  c: AppContext,
  query: z.output<typeof earnDashboardDiscoveryQuerySchema>
): Promise<EarnDiscoveryResponse> {
  const { rows, total, environment } = await readEarnStrategyPage(c, query, {
    includeCatalogueOnly: query.includeCatalogueOnly === true,
  });
  const compositions = await createEarnCompositionsRepository(getDb(c.env)).read(rows);
  // One organization read per page, production only: the same facts and rule
  // the deposit gate applies, so discovery never advertises a deposit it refuses.
  const jurisdiction =
    environment === "production"
      ? await loadEarnJurisdictionFacts(getDb(c.env), getAuth(c).organizationId)
      : null;
  // An API key of a vetted business sees what its deposits admit; a dashboard session stays gated.
  const credential = earnJurisdictionCredentialOf(getAuth(c));
  const regionAvailable = (row: (typeof rows)[number]) =>
    jurisdiction === null ||
    !isEarnProviderId(row.provider) ||
    earnJurisdictionVerdict(
      jurisdiction,
      environment,
      { provider: row.provider, providerReference: row.provider_reference },
      credential
    ).available;
  const capabilities = new Map<string, EarnCoreStrategy["capabilities"]>();
  const deadline = createVaultDeadline();
  return {
    strategies: rows.map((row) => {
      let capability = capabilities.get(row.provider);
      if (!capability) {
        // Client construction is I/O-free. Resolve once per provider, not row.
        const client = resolveEarnExecutionClient(c.env, row.provider, deadline);
        const gated = client !== null && supportsDepositEligibility(client);
        capability = {
          deposit: client !== null && supportsVaultDirect(client),
          withdraw:
            client !== null &&
            ((isEarnDirectWithdrawalConfigured(c.env, row.provider) &&
              supportsVaultWithdraw(client)) ||
              supportsVaultQueuedWithdraw(client) ||
              supportsVaultParRedemption(client)),
          // One capability enables preflight and supplies the issuer's guidance.
          depositEligibilityOnboarding: gated ? client.depositEligibilityOnboarding : null,
        };
        capabilities.set(row.provider, capability);
      }
      const onShelf = isStrategyRowOnShelf(row);
      const inRegion = regionAvailable(row);
      return {
        ...mapToEarnStrategy(row, environment, c.env),
        composition: compositions.get(row.id),
        jurisdictionRules: jurisdictionRulesOf(row),
        rate: {
          value: row.current_apy,
          measure: "apy",
          basis: "provider_reported",
          observedAt: row.rate_observed_at ?? null,
          source: { provider: row.provider, providerReference: row.provider_reference },
        },
        capabilities: {
          ...capability,
          deposit: capability.deposit && onShelf && inRegion,
          depositUnavailableReason: depositUnavailableReason(onShelf, capability, inRegion),
        },
      };
    }),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * GET /v1/earn/discovery. An API key reads its project's shelf only; a
 * dashboard session may also name a cluster, for the Strategies tab's mainnet preview.
 */
export async function listEarnDiscovery(
  c: ValidatedContext<{ query: typeof earnDashboardDiscoveryQuerySchema }>
) {
  return success(c, await readEarnDiscovery(c, c.req.valid("query")));
}

function newestFirst(left: EarnPositionRow, right: EarnPositionRow): number {
  // Use the same comparison as the continuation bound for mixed-case discovery IDs.
  if (left.created_at !== right.created_at) return left.created_at > right.created_at ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id > right.id ? -1 : 1;
}

/** Merge independently scoped sources before applying their shared page limit. */
export function mergeEarnPositionPages(
  pages: readonly { rows: EarnReadablePositionRow[]; hasMore: boolean }[],
  limit: number
) {
  const rows = pages.flatMap((page) => page.rows).sort(newestFirst);
  return {
    rows: rows.slice(0, limit),
    hasMore: pages.some((page) => page.hasMore) || rows.length > limit,
  };
}

function positionSummary(
  holdings: readonly EarnPositionHolding[],
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  discoveredIds: ReadonlySet<string>,
  observedIds: ReadonlySet<string>,
  principals: ReadonlyMap<string, EarnPositionPrincipal | null>,
  query: z.output<typeof earnPositionsQuerySchema>,
  unavailable: readonly EarnPositionHolding[],
  customers: Awaited<ReturnType<typeof readCustomerLedgers>>["customers"] | undefined
): EarnCorePositionSummary | undefined {
  if (!query.includeSummary) return undefined;
  // Historical wallet-ID and owner-address claims can name one physical holding.
  // Its live value counts once, against every claim's ledger together.
  const unique = new Map<
    string,
    { holding: EarnPositionHolding; claims: (EarnPositionPrincipal | null)[] }
  >();
  for (const holding of holdings) {
    if (discoveredIds.has(holding.id) && !observedIds.has(holding.id)) continue;
    const identity = JSON.stringify([
      holding.ownerAddress,
      holding.provider,
      holding.providerReference,
      holding.tokenMint,
      holding.shareMint,
    ]);
    const principal = settledPrincipalOf(principals, holding.id);
    const existing = unique.get(identity);
    if (!existing) {
      unique.set(identity, { holding, claims: [principal] });
    } else {
      existing.claims.push(principal);
      if (holding.costBasisKnown === false) existing.holding.costBasisKnown = false;
    }
  }
  const entries = [...unique.values()];
  for (const holding of unavailable) entries.push({ holding, claims: [null] });
  const scope = entries.map((entry) => entry.holding);
  const counted = scope.filter((holding) => countsInSummary(live.get(holding.id)));
  const unknownCostBasisPositionCount = scope.filter(
    (holding) => holding.costBasisKnown === false
  ).length;
  // One holding without acquisition history leaves every total's cost basis
  // and earnings unknown, so no total reads as complete.
  const scopePrincipals = new Map(
    entries.map((entry) => [
      entry.holding.id,
      unknownCostBasisPositionCount > 0
        ? null
        : holdingPrincipal(entry.claims, live.get(entry.holding.id)?.shares),
    ])
  );
  const summary = summarizeEarnPositions(
    scope,
    live,
    {
      includeOwnerAddresses: query.includeOwnerAddresses ?? false,
      includePositions: query.includePositions ?? false,
    },
    scopePrincipals
  );
  return {
    ...summary,
    customerHistory: query.includeOwnerAddresses ? customers?.history : undefined,
    customerTotals: customers
      ? earnCustomerTotals(customers.history.positions, counted, live, customers.membership)
      : undefined,
    costBasisCoverage: unknownCostBasisPositionCount > 0 ? "unknown" : "complete",
    unknownCostBasisPositionCount,
    totalsByStrategy: summary.totalsByStrategy.map((strategy) => ({
      ...strategy,
      positions: strategy.positions?.map((position) =>
        discoveredIds.has(position.id)
          ? { ...position, createdAt: null, discovered: true }
          : position
      ),
    })),
  };
}

const MAX_IN_FLIGHT_POSITION_SUMMARIES = 256;
const inFlightPositionSummaries = new WeakMap<Env, Map<string, Promise<EarnPositionsResponse>>>();
type ReadableWallets = Awaited<ReturnType<typeof listReadableEarnWallets>>;

/**
 * Read tracked holdings with the existing wallet and exact-project boundaries.
 * Summaries scan the complete selected scope and share this one hydration.
 */
export async function readEarnPositions(
  c: AppContext,
  query: z.output<typeof earnDashboardPositionsQuerySchema>
): Promise<EarnPositionsResponse> {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const { environment, cluster } = currentClusterScope();
  const before = query.before
    ? decodeVaultPositionCursor(
        query.before,
        (id) => query.discover === true && parseDiscoveredEarnPositionLocator(id) !== null
      )
    : null;
  if (query.before && !before)
    throw invalidField("before", "invalid_value", "Invalid Earn position pagination cursor");
  const includeCustody = query.sourceType !== "address" && query.ownerAddress === undefined;
  const allWallets = includeCustody ? await listReadableEarnWallets(c, auth, projectId) : [];
  const wallets = query.walletId
    ? allWallets.filter((wallet) => wallet.id === query.walletId)
    : allWallets;
  if (query.walletId && wallets.length === 0) throw notFound("Earn wallet");
  // Authorize each caller before joining. A confirmation-aware refresh keeps
  // its own provider read and observed-slot floor.
  if (!query.includeSummary || query.afterMovementIds !== undefined) {
    return loadEarnPositions(c, query, wallets, before);
  }
  const key = JSON.stringify([
    auth.organizationId,
    projectId,
    environment,
    auth.walletAccess,
    createHash("sha256")
      .update(JSON.stringify(earnProviderEndpointUrls(cluster)))
      .digest("hex"),
    query,
    wallets
      .map(({ id, publicKey }) => [id, publicKey] as const)
      .sort(([left], [right]) => left.localeCompare(right)),
    c.env.EARN_VAULT_FEE_SPONSORSHIP_ENABLED,
    c.env.EARN_JUPITER_LEND_SPONSORSHIP_ENABLED,
    c.env.EARN_HASTRA_SPONSORSHIP_ENABLED,
    c.env.EARN_PLUME_SPONSORSHIP_ENABLED,
    c.env.EARN_VEDA_SPONSORSHIP_ENABLED,
    Boolean(c.env.KORA_DEVNET_URL?.trim()),
    Boolean(c.env.KORA_MAINNET_URL?.trim()),
  ]);
  let reads = inFlightPositionSummaries.get(c.env);
  if (!reads) {
    reads = new Map();
    inFlightPositionSummaries.set(c.env, reads);
  }
  const existing = reads.get(key);
  if (existing) return existing;
  const read = loadEarnPositions(c, query, wallets, before);
  if (reads.size >= MAX_IN_FLIGHT_POSITION_SUMMARIES) return read;
  reads.set(key, read);
  const clear = () => {
    if (reads.get(key) === read) reads.delete(key);
  };
  void read.then(clear, clear);
  return read;
}

/** A dashboard list read's payout suggestions, only where it passed `includePayoutSuggestions`. */
async function attachRequestedPayoutSuggestions(
  c: AppContext,
  query: z.output<typeof earnDashboardPositionsQuerySchema>,
  positions: EarnCorePosition[],
  rows: readonly SuggestionRow[],
  discoveredIds: ReadonlySet<string>
): Promise<void> {
  if (query.includePayoutSuggestions !== true) return;
  await attachPayoutSuggestions(
    c.env,
    positions,
    rows.map((row) => ({ row, discovered: discoveredIds.has(row.id) }))
  );
}

async function loadEarnPositions(
  c: AppContext,
  query: z.output<typeof earnDashboardPositionsQuerySchema>,
  wallets: ReadableWallets,
  before: VaultPositionCursor | null
): Promise<EarnPositionsResponse> {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const { environment, cluster } = currentClusterScope();
  const includeAddress = query.sourceType !== "wallet" && query.walletId === undefined;
  const custodyWalletIds = wallets.map((wallet) => wallet.id);
  const balanceContext = await resolveVaultBalanceReadContext(c.env, {
    movementIds: query.afterMovementIds?.split(",") ?? [],
    organizationId: auth.organizationId,
    projectId,
    custodyWalletIds,
    includeAddress,
    ownerAddress: query.ownerAddress,
  });
  const repo = createPostgresEarnMovementsRepository(getDb(c.env));
  const scope = { organizationId: auth.organizationId, environment };
  const readPage = async (cursor: VaultPositionCursor | null, limit: number) => {
    const pages = await Promise.all([
      custodyWalletIds.length > 0
        ? repo.listVaultPositions({ ...scope, custodyWalletIds, before: cursor, limit })
        : Promise.resolve({ rows: [], hasMore: false }),
      includeAddress
        ? repo.listWalletPositions({
            ...scope,
            projectId,
            ownerAddress: query.ownerAddress,
            customerDepositRoutesOnly: query.includeCustomerRoutes,
            before: cursor,
            limit,
          })
        : Promise.resolve({ rows: [], hasMore: false }),
    ]);
    return mergeEarnPositionPages(pages, limit);
  };
  // Read watches first. If cron retires one in favor of a tracked position
  // between reads, the tracked row wins and the balance still counts once.
  const routes = query.includeCustomerRoutes
    ? await listActiveCustomerRoutes(getDb(c.env), { ...scope, projectId })
    : [];
  let page =
    query.includeSummary || query.discover
      ? {
          rows: await collectAllEarnPositionRows((cursor) => readPage(cursor, 100)),
          hasMore: false,
        }
      : await readPage(before, query.limit);
  const readCatalogue = () =>
    getEarnRepository(c).listShareMintedStrategies({ environment, hostCluster: cluster });
  const discoverySource = discoverySourceOf(query);
  const discoveryCatalogue =
    query.discover || routes.length > 0 ? await readCatalogue() : undefined;
  const customers = customerPositionRows(
    routes,
    discoveryCatalogue ?? [],
    { ...scope, projectId },
    page.rows
  );
  const discoveredRows =
    discoveryCatalogue && discoverySource
      ? buildDiscoveredEarnPositionRows(
          discoveryCatalogue,
          {
            source: discoverySource,
            organizationId: auth.organizationId,
            projectId,
            environment,
          },
          page.rows
        )
      : customers.rows;
  const discoveredIds = new Set(discoveredRows.map((row) => row.id));
  for (const holding of customers.unavailable) discoveredIds.add(holding.id);
  const candidateRows =
    discoveredRows.length > 0 ? [...page.rows, ...discoveredRows].sort(newestFirst) : page.rows;
  const addresses = new Map(wallets.map((wallet) => [wallet.id, wallet.publicKey]));
  const discoveryObservations = {
    completedScopes: new Set<string>(),
    rejectedPositionIds: new Set<string>(),
  };
  const hydrate = (rows: readonly EarnReadablePositionRow[]) =>
    hydrateEarnPositionRows(c, rows, addresses, {
      sourceType: includeAddress ? "address" : "wallet",
      minimumSlotByPositionId: balanceContext?.minimumSlotByPositionId,
      discoveredIds,
      discoverAll: query.discover,
      discoveryObservations: query.discover ? discoveryObservations : undefined,
    });
  // One cutoff for every live read below, continuation pages included.
  const liveReadStartedAt = Date.now();
  const { holdings, live, closedPositionIds } = await hydrate(candidateRows);
  const hydratedRows = [...candidateRows];
  const observedRows = candidateRows.filter((row) => {
    if (closedPositionIds.has(row.id)) return false;
    if (!discoveredIds.has(row.id)) return true;
    const observed = live.get(row.id);
    // A previously observed customer holding stays unavailable on read failure.
    return observed ? !isEarnVaultHoldingEmpty(observed) : query.includeCustomerRoutes === true;
  });
  // A closure can empty a selected page. Advance past scanned rows and read
  // a full batch of unseen holdings to avoid one-at-a-time closure reads.
  while (page.hasMore && observedRows.length < query.limit) {
    const lastScanned = page.rows.at(-1);
    if (!lastScanned) throw internalError("Earn position page has no continuation row");
    page = await readPage({ createdAt: lastScanned.created_at, id: lastScanned.id }, query.limit);
    const next = await hydrate(page.rows);
    hydratedRows.push(...page.rows);
    holdings.push(...next.holdings);
    for (const [id, value] of next.live) live.set(id, value);
    observedRows.push(...page.rows.filter((row) => !next.closedPositionIds.has(row.id)));
  }
  const holdingsById = new Map(holdings.map((holding) => [holding.id, holding]));
  const observedIds = new Set(observedRows.map((row) => row.id));
  const eligible =
    query.includeSummary || query.discover
      ? observedRows.filter(
          (row) =>
            !(query.includeCustomerRoutes && discoveredIds.has(row.id)) &&
            (before === null ||
              row.created_at < before.createdAt ||
              (row.created_at === before.createdAt && row.id < before.id))
        )
      : observedRows;
  const visible = eligible.slice(0, query.limit);
  const hasMore = page.hasMore || eligible.length > query.limit;
  const readLedgers = () =>
    query.includeCustomerRoutes
      ? readCustomerLedgers(
          getDb(c.env),
          repo,
          { ...scope, projectId },
          hydratedRows,
          live,
          liveReadStartedAt
        )
      : readSettledPrincipals(
          repo,
          scope,
          query.includeSummary ? hydratedRows : visible,
          liveReadStartedAt
        ).then((principals) => ({ principals, customers: undefined }));
  const [{ principals, customers: customerLedgers }, strategies] = await Promise.all([
    // After every live read, so each movement those reads reflect has a ledger row.
    readLedgers(),
    // Only legacy rows missing a strategy ID need retained catalogue metadata.
    discoveryCatalogue ?? (visible.some((row) => row.strategy_id == null) ? readCatalogue() : []),
  ]);
  const strategyIds = earnStrategyIdsByInstrument(strategies);
  const custodyWallets = new Map<string | null, ReadableWallets[number]>(
    wallets.map((wallet) => [wallet.id, wallet])
  );
  const positions: EarnCorePosition[] = visible.map((row) => {
    const holding = holdingsById.get(row.id);
    if (!holding) throw internalError("Earn position is missing its instrument identity");
    return projectEarnCorePosition(row, holding, live.get(row.id), {
      discovered: discoveredIds.has(row.id),
      feeSponsored: isEarnPositionFeeSponsored(
        c.env,
        row.provider,
        custodyWallets.get(row.custody_wallet_id)
      ),
      strategyIds,
      principal: settledPrincipalOf(principals, row.id),
    });
  });
  await attachRequestedPayoutSuggestions(c, query, positions, visible, discoveredIds);
  const summary = positionSummary(
    holdings,
    live,
    discoveredIds,
    observedIds,
    principals,
    query,
    customers.unavailable,
    customerLedgers
  );
  const last = visible.at(-1);
  return {
    positions,
    hasMore,
    nextCursor: hasMore && last ? encodeVaultPositionCursor(last.created_at, last.id) : null,
    balanceReadContext: balanceContext
      ? {
          afterMovementIds: balanceContext.afterMovementIds,
          minimumSlot: balanceContext.minimumSlot,
        }
      : undefined,
    summary,
    coverage: query.discover ? "integrated_catalogue_positions" : "sdp_tracked_positions",
    discovery: query.discover
      ? {
          strategyCount: discoveryCatalogue?.length ?? 0,
          unavailableStrategyCount: discoveredRows.filter((row) => {
            const holding = holdingsById.get(row.id);
            return (
              !holding ||
              discoveryObservations.rejectedPositionIds.has(row.id) ||
              !discoveryObservations.completedScopes.has(
                vaultPositionDiscoveryScope(row.provider, holding.ownerAddress)
              )
            );
          }).length,
        }
      : undefined,
  };
}

/** GET /v1/earn/positions. */
export async function listEarnPositions(
  c: ValidatedContext<{ query: typeof earnDashboardPositionsQuerySchema }>
) {
  return success(c, await readEarnPositions(c, c.req.valid("query")));
}
