/**
 * Earn strategy-catalogue sync, a Cron Definition (ADR 0011).
 *
 * Every run, scheduled or on Worker start, goes through `runEarnCatalogueSyncIfDue`: each
 * provider claims its own hourly Redis slot first and skips when the slot is held, so a boot run
 * and the same hour's scheduled run never both sync a provider, and neither do two Workers
 * overlapping during a deploy. A provider whose catalogue could not be read gives its slot back,
 * so the next run retries that provider alone.
 *
 * The sync iterates every registered vault-infra provider, pulls each of its
 * live strategy catalogues, and upserts them into `earn_strategies` keyed on
 * (provider, provider_reference, environment) — the only admitting writer for
 * that table. Since PRO-1742 a non-production environment is written as TWO
 * lanes: the provider's own catalogue for that environment, plus a browse-only
 * MIRROR of the production pass's accepted mainnet shelf, so the curated
 * mainnet catalogue can be reviewed outside production
 * (`isClusterFundableInEnvironment` is what keeps the mirrored rows
 * un-depositable — the reads derive `fundable: false` and every provider
 * mutation asserts the same predicate). Each lane then DEPRECATES unlisted
 * rows within the cluster sub-shelf it is the truth for
 * (`deprecateUnlistedFromCatalogue`), so the active set converges on the live
 * catalogues instead of only ever growing. Deprecated rows retain the stable
 * exit metadata anonymous holders need. This is what makes a
 * tightened catalogue gate reach rows already stored without one lane's keep
 * set tearing down the other lane's shelf. It degrades
 * provider-by-provider: one provider failing (or still being a NOT_IMPLEMENTED
 * stub) must never sink the others' pass. Adding a provider is a registry
 * change only (`EARN_PROVIDER_CLIENTS`); the sync never names providers.
 *
 * The job stays `global`: the mirror lane writes production's snapshot into a
 * non-production environment, so one pass spans both environments. Each lane's
 * provider fetch runs in its own environment's cluster scope, so a lane reads
 * only its own cluster's pool; the writes are DB-only.
 */

import { randomUUID } from "node:crypto";
import { EARN_PROVIDER_CLIENTS } from "@sdp/earn";
import { SdpEarnError } from "@sdp/earn/errors";
import { isStrategyWithinDeclaredSupport } from "@sdp/earn/support";
import type {
  EarnRuntimeContext,
  EarnVaultProvider,
  ProviderStrategySnapshot,
} from "@sdp/earn/types";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { CLUSTER_BY_SDP_ENVIRONMENT, type SolanaCluster } from "@sdp/types/well-known-tokens";
import type { EarnRepository } from "@/db/repositories/earn.repository";
import { createEarnRepository } from "@/db/repositories/repository-factory";
import { isEarnServed } from "@/lib/private-preview";
import { productionProjectsAllowed, sandboxProjectsAllowed } from "@/lib/production-entitlement";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import type { KVStore } from "@/runtime/kv";
import { createKVStoreSet } from "@/runtime/kv-redis";
import { getLogger } from "@/runtime/logger";
import { logEvent } from "@/runtime/money-path-events";
import { logVendorCallFailure } from "@/runtime/vendor-calls";
import {
  reportFigureAnomalies,
  reportShelfDisappearance,
  type StoredStrategyFigures,
} from "@/services/earn/catalogue-anomaly";
import { earnProviderEndpointUrls } from "@/services/earn/cluster-rpc";
import { isCoveredByMetricsRefresh } from "@/services/earn/strategy-figure-freshness";
import { EARN_CREDENTIAL_ENV_KEYS } from "@/services/provider-availability.service";
import type { Env } from "@/types/env";
import { defineCron } from "./define-cron";
import { whileEarnServed } from "./earn-served";

// Every run claims one Redis slot per provider first, so exactly one run per
// hourly window syncs that provider (a Worker boot run, the scheduled run, two
// Workers overlapping during a deploy) and the rest lose cleanly. The claim
// itself runs before the sync deadline starts, so it is bounded only by the
// Redis client.
//
// The slot value is a unique claim token that embeds its own expiry
// (`<expiresAtEpochMs>:<uuid>`), and every transition is atomic on the exact
// prior value: an empty slot is claimed with compareAndSet(null → token), an
// expired one is taken over with compareAndSet(staleValue → token), and a
// failed or incomplete sync releases with compareAndDelete(token) — which is a server-side
// no-op unless the claim still belongs to this run, so a sync that outlives
// its slot can never delete a newer run's claim. The expiry sits just under
// the hour so the next hourly run after expiry claims a fresh slot; a Worker
// that dies mid-sync self-heals once the token expires (worst case: one
// skipped window).
export const EARN_CATALOGUE_SYNC_SLOT_TTL_SECONDS = 3540;
const EARN_CATALOGUE_SYNC_SLOT_KEY = "cron:earn-catalogue-sync:slot";

function providerSlotKey(provider: EarnProviderId): string {
  return `${EARN_CATALOGUE_SYNC_SLOT_KEY}:${provider}`;
}

// Lease validity: a claim only guarantees mutual exclusion while the holder's
// work is bounded well below the claim's expiry, so the sync itself carries a
// deadline. A pass is a handful of catalogue GETs (seconds today), so ten
// minutes is generous headroom while staying far under the slot TTL — a run
// can therefore never still be syncing when its token expires and a newer run
// takes over. On the deadline the run fails loudly but keeps its claim: nothing
// can cancel the sync still running underneath, so the claim is released only
// once that sync settles (and only if it failed or was incomplete).
export const EARN_CATALOGUE_SYNC_DEADLINE_SECONDS = 600;

// The catalogue is platform-global but environment-scoped (sandbox rows carry
// devnet mints, production rows mainnet mints), so each provider syncs once per
// environment — plus, in every non-production environment, the mirrored
// production mainnet shelf (PRO-1742).
const SYNCED_ENVIRONMENTS: readonly SdpEnvironment[] = ["sandbox", "production"];

// Expected steady states, not incidents: stub integrations report
// NOT_IMPLEMENTED and environments without credentials report
// PROVIDER_NOT_CONFIGURED. Both skip quietly; anything else logs an error.
const SKIPPABLE_SYNC_ERROR_CODES: ReadonlySet<string> = new Set([
  "NOT_IMPLEMENTED",
  "PROVIDER_NOT_CONFIGURED",
]);

/**
 * The runtime a catalogue read runs under. An on-chain shelf is read from the
 * preferred endpoint of the lane's cluster scope's managed pool, never a process
 * default, so the pass reaches each cluster on every deployment and a cluster
 * with no pool skips as `PROVIDER_NOT_CONFIGURED`.
 */
function catalogueRuntime(env: Env, environment: SdpEnvironment): EarnRuntimeContext {
  return {
    env,
    environment,
    catalogueRpcUrl: (cluster) => earnProviderEndpointUrls(cluster)[0] ?? null,
  };
}

/**
 * The env a deployment that admits no production project reads production's
 * shelf with: every Earn provider credential removed, so its mirror read is a
 * public one and never calls a provider's production API as a client.
 *
 * @param env - The process env.
 * @returns The env without any key in `EARN_CREDENTIAL_ENV_KEYS`.
 */
function withoutEarnCredentials(env: Env): Env {
  const stripped: Env = { ...env };
  for (const key of EARN_CREDENTIAL_ENV_KEYS) {
    Reflect.deleteProperty(stripped, key);
  }
  return stripped;
}

/**
 * One provider, every environment. Production is fetched FIRST because its
 * accepted snapshots serve twice: as production's own catalogue, and as the
 * mirror source for every non-production environment (PRO-1742). One fetch per
 * data source per pass — the mirror is a second WRITE, never a second read of
 * the provider.
 */
async function syncProviderCatalogue(
  repo: EarnRepository,
  client: EarnVaultProvider,
  env: Env
): Promise<CataloguePassOutcome> {
  // Read on every deployment, because the sandbox mirror needs it too: a
  // devnet-only deployment lists the same browse-only Mainnet rows as any
  // other sandbox, and writes no production lane of its own. It reads with no
  // provider credential, and a provider whose mainnet read needs an RPC skips
  // as PROVIDER_NOT_CONFIGURED where no mainnet pool is configured, so those
  // shelves' mirror rows converge to empty there.
  const writesProduction = productionProjectsAllowed(env);
  const production = await fetchAcceptedSnapshots(
    client,
    catalogueRuntime(writesProduction ? env : withoutEarnCredentials(env), "production")
  );
  if (production.ok && writesProduction) {
    // The provider's own fetch is the total truth for production, so its
    // delist stays environment-wide and stray wrong-cluster rows converge away
    // (a devnet row reaching production is otherwise caught only at read time,
    // by isClusterFundableInEnvironment — see @sdp/earn support.ts).
    await writeCatalogueLane(repo, client, {
      environment: "production",
      snapshots: production.snapshots,
      observedAt: production.observedAt,
      delistScope: undefined,
    });
  }

  // A deployment that serves mainnet only has no sandbox shelf to fetch, mirror or write.
  if (!sandboxProjectsAllowed(env)) {
    return isTransientFailure(production) ? "incomplete" : "complete";
  }
  const outcomes: CataloguePassOutcome[] = [];
  for (const environment of SYNCED_ENVIRONMENTS) {
    if (environment === "production") {
      continue;
    }
    outcomes.push(await syncNonProductionEnvironment(repo, client, env, environment, production));
  }
  return outcomes.includes("incomplete") || isTransientFailure(production)
    ? "incomplete"
    : "complete";
}

/**
 * A non-production environment holds TWO lanes since PRO-1742, each with its
 * own truth source and its own cluster-scoped delist:
 *
 * - the provider's OWN catalogue for this environment — the fundable shelf;
 * - a browse-only MIRROR of production's accepted mainnet shelf, so the
 *   curated catalogue can be reviewed in the surface that offers it without
 *   doing that review in production. Mirrored rows arrive `fundable: false` on
 *   every read and every provider-mutation gate refuses them
 *   (isClusterFundableInEnvironment) — the honesty the old persistence guard
 *   protected lives in the read model and the UI now.
 *
 * The lanes stay independent on purpose: a mirror-source failure must not stop
 * the environment's own shelf from converging, and a mirror pass must never
 * delist the own lane's rows — its keep set knows nothing about them. That is
 * what `delistScope` is for.
 *
 * A reference MIGRATING between lanes (collided last pass, devnet-delisted
 * this pass) briefly leans on both: the own lane truthfully deprecates its devnet
 * row, and the mirror lane rewrites the reference as mainnet. If that mirror
 * write fails, the row stays absent from browse until a later pass succeeds;
 * accepted staleness, chosen deliberately over protecting the devnet row from
 * its own delist, which would keep a vault the provider DELISTED sitting
 * `fundable: true` for an hour. An hour without a browse-only mirror row beats
 * an hour offering a delisted vault a deposit path.
 *
 * The mirror carries the provider SNAPSHOT, not production's stored row: an
 * operator `paused`/`deprecated` set on the production row does not propagate
 * here (the sandbox mirror row stays visibly active while production hides
 * its own). Curation-by-hiding does propagate (the cluster-keyed hidden and
 * curated vault sets ride the accepted snapshots), and safety holds regardless
 * (`fundable: false` throughout), so this is a known fidelity gap of the
 * review surface, not a deposit path.
 */
async function syncNonProductionEnvironment(
  repo: EarnRepository,
  client: EarnVaultProvider,
  env: Env,
  environment: SdpEnvironment,
  production: CatalogueFetch
): Promise<CataloguePassOutcome> {
  const logContext = { provider: client.provider, environment };

  const own = await fetchAcceptedSnapshots(client, catalogueRuntime(env, environment));
  if (isTransientFailure(own)) {
    // No reliable read of the environment's own shelf: write nothing here. The
    // mirror lane needs the own reference set too (collision rule below), so it
    // skips along with it — stale until the next run's retry, never a wrong write.
    return "incomplete";
  }
  // A steady-state own skip (stub, or no credentials for THIS environment) is
  // a reliable "this environment has no own shelf", not an outage: the own
  // lane writes nothing, and the mirror lane proceeds with an empty reference
  // set. That is what lets a MAINNET-ONLY provider (arguably the provider
  // class the mirror exists for) be mirrored at all.

  const environmentCluster = CLUSTER_BY_SDP_ENVIRONMENT[environment];

  const ownRows: ProviderStrategySnapshot[] = [];
  if (own.ok) {
    // Successor of the old "mainnet instruments never enter a non-production
    // catalogue" guard: mainnet rows now DO enter (PRO-1742), but only through
    // the mirror lane below, which carries production's accepted shelf verbatim.
    // An own-fetch snapshot on a foreign cluster is therefore provider drift —
    // flag it and let the lane that owns that cluster state the row.
    for (const snapshot of own.snapshots) {
      if (snapshot.hostCluster !== environmentCluster) {
        getLogger().warn(
          {
            ...logContext,
            provider_reference: snapshot.providerReference,
            host_cluster: snapshot.hostCluster,
          },
          "syncEarnCatalogue: dropped an own-catalogue snapshot on a foreign cluster (the mirror lane owns it)"
        );
        continue;
      }
      ownRows.push(snapshot);
    }

    await writeCatalogueLane(repo, client, {
      environment,
      snapshots: ownRows,
      observedAt: own.observedAt,
      delistScope: environmentCluster,
    });
  }

  if (!production.ok) {
    if (production.steadyState) {
      // A steady-state skip (stub provider, production credentials absent or
      // revoked) is a reliable "no production catalogue exists", so the mirror
      // converges to EMPTY rather than serving rows production no longer
      // vouches for. This is the only delist path a previously mirrored
      // mainnet row has once the production fetch stops succeeding.
      await writeCatalogueLane(repo, client, {
        environment,
        snapshots: [],
        observedAt: production.observedAt,
        delistScope: "mainnet-beta",
        allowEmptyKeepSet: true,
      });
    } else {
      // A transient failure is worth a line — the mirrored shelf keeps its
      // stored rows until a pass can prove what production currently lists.
      getLogger().warn(
        logContext,
        "syncEarnCatalogue: mainnet mirror lane skipped — production catalogue unavailable this pass"
      );
      return "incomplete";
    }
    return "complete";
  }

  const ownReferences = new Set(ownRows.map((snapshot) => snapshot.providerReference));
  const mirrorRows: ProviderStrategySnapshot[] = [];
  const collidedReferences: string[] = [];
  for (const snapshot of production.snapshots) {
    // The mirror carries the MAINNET shelf only — the catalogue this lane
    // exists to review. The literal names the shelf's identity; it is not a
    // copy of the fundability comparison (which stays solely in
    // isClusterFundableInEnvironment).
    if (snapshot.hostCluster !== "mainnet-beta") {
      continue;
    }
    if (ownReferences.has(snapshot.providerReference)) {
      // The upsert key is (provider, reference, environment) with no cluster,
      // so a reference both sources list would flip one row between clusters
      // on alternating lanes. The environment's own (fundable) shelf wins the
      // WRITE — but the reference stays in the mirror's keep set below:
      // production still lists it, and if the own lane's upsert failed this
      // pass, the stored row is still on the mirror's cluster, where an
      // unprotected delist would read that failed write as a delisting.
      //
      // Accepted cap, recorded in ADR 0002 (PRO-1742 addendum): this skip
      // means the mirror only fully materializes for providers whose
      // references are cluster-distinct (address-keyed, like Kamino). A
      // provider keying both catalogues by a shared slug collides on every
      // pass and its mirror under-reports by exactly those references.
      // Deliberate: extending the upsert key to the cluster would
      // double-write every bare-triple consumer (updateStrategyMetrics above
      // all).
      collidedReferences.push(snapshot.providerReference);
      getLogger().warn(
        { ...logContext, provider_reference: snapshot.providerReference },
        "syncEarnCatalogue: mirror row skipped — reference collides with the environment's own shelf"
      );
      continue;
    }
    mirrorRows.push(snapshot);
  }

  await writeCatalogueLane(repo, client, {
    environment,
    snapshots: mirrorRows,
    // The mirror carries production's snapshot, so it carries that read's stamp.
    observedAt: production.observedAt,
    delistScope: "mainnet-beta",
    keepWithoutUpsert: collidedReferences,
    // Production answered reliably this pass, so an empty mainnet shelf is a
    // real all-gone delisting, not an unreadable one. The convergence asymmetry
    // flips on this lane: its rows are browse-only and re-mirrored hourly, so
    // a wrong delist costs an hour of a missing browse row, while refusing to
    // delist costs serving a "production catalogue" forever that production
    // no longer lists.
    allowEmptyKeepSet: true,
  });
  return "complete";
}

/**
 * `observedAt` is when the provider read STARTED, never when it returned: the
 * repository applies a write only if its stamp is at least as new as the row's,
 * so a slow read must not claim to be newer than a faster one that began after
 * it (the metrics refresh stamps the same way).
 */
type CatalogueFetch =
  | { ok: true; snapshots: ProviderStrategySnapshot[]; observedAt: string }
  | { ok: false; steadyState: boolean; observedAt: string };

type CataloguePassOutcome = "complete" | "incomplete";

function isTransientFailure(fetch: CatalogueFetch): boolean {
  return !fetch.ok && !fetch.steadyState;
}

/**
 * One provider catalogue read, reduced to the snapshots the sync ACCEPTS —
 * declared-support filtering happens here, so every consumer of the result (a
 * lane write, the mirror) sees the same admitted set. Never throws: expected
 * steady states (stubs, missing credentials) come back as a quiet `ok: false`,
 * anything else logs an error and comes back the same way, so one provider can
 * never sink another's pass.
 */
async function fetchAcceptedSnapshots(
  client: EarnVaultProvider,
  ctx: EarnRuntimeContext
): Promise<CatalogueFetch> {
  const logContext = { provider: client.provider, environment: ctx.environment };

  let snapshots: ProviderStrategySnapshot[];
  const startedAt = Date.now();
  const observedAt = new Date(startedAt).toISOString();
  try {
    snapshots = await runInEnvironmentClusterScope(ctx.environment, () =>
      client.listStrategies(ctx)
    );
  } catch (err) {
    if (err instanceof SdpEarnError && SKIPPABLE_SYNC_ERROR_CODES.has(err.code)) {
      getLogger().info(
        { ...logContext, code: err.code },
        "syncEarnCatalogue: provider catalogue skipped"
      );
      return { ok: false, steadyState: true, observedAt };
    }
    logVendorCallFailure(client.provider, "listStrategies", err, startedAt);
    getLogger().error(
      { ...logContext, error: err instanceof Error ? err.message : String(err) },
      "syncEarnCatalogue: failed to list provider strategies"
    );
    return { ok: false, steadyState: false, observedAt };
  }

  const accepted: ProviderStrategySnapshot[] = [];
  for (const snapshot of snapshots) {
    // A snapshot outside the provider's declared support envelope is provider
    // drift (an unvetted deposit mint or an undeclared strategy shape) — flag
    // it and keep it out of the catalogue rather than persist it.
    if (!isStrategyWithinDeclaredSupport(client.declaredSupport, snapshot)) {
      getLogger().warn(
        {
          ...logContext,
          provider_reference: snapshot.providerReference,
          source_kind: snapshot.sourceKind,
          deposit_mints: snapshot.depositMints,
        },
        "syncEarnCatalogue: strategy outside declared support"
      );
      continue;
    }
    accepted.push({
      ...snapshot,
      rateObservedAt:
        snapshot.currentApy === undefined ? undefined : (snapshot.rateObservedAt ?? observedAt),
    });
  }
  return { ok: true, snapshots: accepted, observedAt };
}

/**
 * One write lane: the snapshots one truth source states for one environment,
 * and the cluster sub-shelf that source is allowed to delist (`delistScope`
 * undefined means the whole environment — production's own fetch).
 */
interface CatalogueLane {
  environment: SdpEnvironment;
  snapshots: readonly ProviderStrategySnapshot[];
  /** When the read behind `snapshots` started; stamps every write of the lane. */
  observedAt: string;
  delistScope: SolanaCluster | undefined;
  /**
   * References this lane's truth source lists but the lane must not WRITE —
   * the mirror's collision-dropped rows. They still belong in the delist keep
   * set: the source lists them, so deprecating them would turn a skipped (or
   * failed) write into a delisting.
   */
  keepWithoutUpsert?: readonly string[];
  /**
   * Authorizes this lane's delist to run with an EMPTY keep set. Own lanes
   * never set it (an empty own read is indistinguishable from a broken one,
   * and their rows are fundable). The mirror lane sets it because its truth
   * source can reliably answer "nothing is listed" and its rows are
   * browse-only; without it, orphaned mirror rows have no convergence path.
   */
  allowEmptyKeepSet?: true;
}

function dedupeCatalogueLane(lane: CatalogueLane): CatalogueLane {
  const snapshotsByProviderReference = new Map<string, ProviderStrategySnapshot>();
  for (const snapshot of lane.snapshots) {
    // A provider reference is unique inside one provider/environment lane.
    // Keep the last accepted snapshot so overlapping provider pages cannot
    // make one ON CONFLICT statement target the same row twice.
    snapshotsByProviderReference.set(snapshot.providerReference, snapshot);
  }
  return snapshotsByProviderReference.size === lane.snapshots.length
    ? lane
    : { ...lane, snapshots: [...snapshotsByProviderReference.values()] };
}

async function writeCatalogueLane(
  repo: EarnRepository,
  client: EarnVaultProvider,
  lane: CatalogueLane
): Promise<void> {
  const dedupedLane = dedupeCatalogueLane(lane);
  const logContext = {
    provider: client.provider,
    environment: dedupedLane.environment,
    delist_scope: dedupedLane.delistScope ?? "environment",
  };

  // The keep set for the delist pass below: references this lane accepts as
  // currently-listed. Built from the accepted snapshots (plus any
  // keep-without-upsert references), not from upsert results, so a transient
  // write failure never reads as a delisting — but any upsert failure still
  // skips the pass entirely (`upsertFailed`), because a half-applied catalogue
  // cannot say what the provider no longer lists.
  const listedProviderReferences: string[] = [...new Set(dedupedLane.keepWithoutUpsert ?? [])];
  let upsertFailed = false;

  // Figure anomaly check (PRO-1867) BEFORE the writes: the stored rows are the
  // "before". Scoped to the lane's sub-shelf, since that is the set this
  // lane's snapshots are the truth for. Read-only and never fatal: a failed
  // read costs this pass its diff, not its write.
  const storedCount = await reportLaneAnomalies(
    repo,
    client,
    dedupedLane,
    listedProviderReferences.length,
    logContext
  );

  const upserts = dedupedLane.snapshots.map((snapshot) => {
    listedProviderReferences.push(snapshot.providerReference);
    return {
      provider: client.provider,
      providerReference: snapshot.providerReference,
      name: snapshot.name,
      sourceKind: snapshot.sourceKind,
      underlyingSource: snapshot.underlyingSource ?? null,
      depositMints: snapshot.depositMints,
      shareMint: snapshot.shareMint ?? null,
      apyType: snapshot.apyType,
      currentApy: snapshot.currentApy ?? null,
      rateObservedAt: snapshot.rateObservedAt ?? null,
      liquidityTerm: snapshot.liquidityTerm,
      redemptionDelayDays: snapshot.redemptionDelayDays ?? null,
      riskMetadata: snapshot.riskMetadata ?? {},
      // Taken from the PROVIDER (production's accepted snapshot, on the
      // mirror lane), never derived from the target environment.
      hostCluster: snapshot.hostCluster,
      // The repository keeps operator pauses/deprecations sticky.
      status: "active" as const,
      environment: dedupedLane.environment,
      observedAt: dedupedLane.observedAt,
      metricsRefreshOwnsFigures: isCoveredByMetricsRefresh(
        client.provider,
        snapshot.hostCluster,
        dedupedLane.environment
      ),
    };
  });

  try {
    await repo.upsertStrategies(upserts);
  } catch (batchError) {
    // One bad provider row must not prevent valid rows from refreshing. The
    // batch statement is atomic, so isolated retries are safe and identify the
    // offending reference. A failed isolated retry still suppresses this
    // lane's delist.
    getLogger().warn(
      {
        ...logContext,
        strategies: upserts.length,
        error: batchError instanceof Error ? batchError.message : String(batchError),
      },
      "syncEarnCatalogue: batch upsert failed, retrying strategies separately"
    );
    for (const upsert of upserts) {
      try {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- fallback isolates the provider row that broke the atomic batch.
        await repo.upsertStrategy(upsert);
      } catch (err) {
        upsertFailed = true;
        getLogger().error(
          {
            ...logContext,
            provider_reference: upsert.providerReference,
            error: err instanceof Error ? err.message : String(err),
          },
          "syncEarnCatalogue: failed to upsert strategy"
        );
      }
    }
  }

  await deprecateUnlistedFromCatalogue(repo, client, dedupedLane, {
    listedProviderReferences,
    upsertFailed,
    storedCount,
    logContext,
  });
}

/**
 * Diff the lane's incoming snapshots against the stored sub-shelf and report
 * out-of-bounds APY/TVL moves plus a shelf that reliably went empty (PRO-1867,
 * threat model EARN-010). Emits events only; the write decisions below do not
 * read its outcome. `keptWithoutUpsertCount` is the collided mirror references:
 * they are still listed by the source, so a lane whose only survivors are
 * those has not lost its shelf. Returns how many rows the lane's sub-shelf
 * holds, or null when the stored figures could not be read.
 */
async function reportLaneAnomalies(
  repo: EarnRepository,
  client: EarnVaultProvider,
  lane: CatalogueLane,
  keptWithoutUpsertCount: number,
  logContext: Record<string, unknown>
): Promise<number | null> {
  let stored: StoredStrategyFigures[];
  try {
    const rows = await repo.listStrategyFigures({
      provider: client.provider,
      environment: lane.environment,
    });
    stored = rows
      .filter((row) => lane.delistScope === undefined || row.host_cluster === lane.delistScope)
      .map((row) => ({
        providerReference: row.provider_reference,
        hostCluster: row.host_cluster,
        currentApy: row.current_apy,
        tvlUsd: row.tvl_usd,
      }));
  } catch (err) {
    getLogger().warn(
      { ...logContext, error: err instanceof Error ? err.message : String(err) },
      "syncEarnCatalogue: skipped figure anomaly check, stored figures unreadable"
    );
    return null;
  }

  reportFigureAnomalies({
    source: "catalogue_sync",
    provider: client.provider,
    environment: lane.environment,
    stored,
    incoming: lane.snapshots.map((snapshot) => ({
      providerReference: snapshot.providerReference,
      currentApy: snapshot.currentApy ?? null,
      tvlUsd: snapshot.riskMetadata?.tvlUsd,
      hostCluster: snapshot.hostCluster,
    })),
  });

  if (stored.length > 0 && lane.snapshots.length === 0 && keptWithoutUpsertCount === 0) {
    reportShelfDisappearance({
      provider: client.provider,
      environment: lane.environment,
      delistScope: lane.delistScope ?? "environment",
      previousCount: stored.length,
      willDelist: lane.allowEmptyKeepSet === true,
    });
  }
  return stored.length;
}

/**
 * Deprecate catalogue rows the provider no longer lists: the other half of
 * keeping `earn_strategies` truthful. Upserting alone only ever adds: a vault
 * the provider delists, or one a tightened gate now refuses, would otherwise
 * keep its `active` row and stay depositable forever. The deprecated row keeps
 * the durable exit metadata anonymous holders need.
 *
 * Deliberately conservative: it skips rather than deprecates whenever this
 * pass cannot prove what the provider currently lists:
 *
 * - `upsertFailed`: a partial write pass cannot distinguish "not listed" from
 *   "listed but not persisted".
 * - empty keep set: never deprecate a whole shelf off one empty response (the
 *   repository refuses this too; the log here is what makes it visible, and
 *   it stays quiet for a sub-shelf that holds no rows to deprecate),
 *   unless the lane declared its empty read reliable (`allowEmptyKeepSet`,
 *   the mirror lane), where the pass converges the sub-shelf to empty.
 *
 * A skip costs one hour of staleness. Deprecating wrongly hides a vault a
 * customer may be mid-deposit into, so the asymmetry decides the default.
 *
 * The transition is scoped to the lane's cluster sub-shelf (`delistScope`): a
 * keep set only ever describes what ITS truth source lists, so letting it reach
 * the other lane's rows would delist a shelf nobody re-read this pass.
 */
async function deprecateUnlistedFromCatalogue(
  repo: EarnRepository,
  client: EarnVaultProvider,
  lane: CatalogueLane,
  args: {
    listedProviderReferences: readonly string[];
    upsertFailed: boolean;
    storedCount: number | null;
    logContext: Record<string, unknown>;
  }
): Promise<void> {
  const { listedProviderReferences, upsertFailed, storedCount, logContext } = args;

  const emptyKeepSet = listedProviderReferences.length === 0 && !lane.allowEmptyKeepSet;
  if (emptyKeepSet && !upsertFailed && storedCount === 0) {
    return;
  }
  if (upsertFailed || emptyKeepSet) {
    getLogger().warn(
      {
        ...logContext,
        listed_count: listedProviderReferences.length,
        upsert_failed: upsertFailed,
      },
      "syncEarnCatalogue: skipped delist pass on an unreliable catalogue pass"
    );
    return;
  }

  try {
    const delisted = await repo.deprecateUnlistedStrategies({
      provider: client.provider,
      environment: lane.environment,
      hostCluster: lane.delistScope,
      listedProviderReferences,
      allowEmptyKeepSet: lane.allowEmptyKeepSet,
      observedAt: lane.observedAt,
    });
    if (delisted.length > 0) {
      getLogger().info(
        { ...logContext, delisted_references: delisted },
        "syncEarnCatalogue: deprecated strategies the provider no longer lists"
      );
    }
  } catch (err) {
    getLogger().error(
      { ...logContext, error: err instanceof Error ? err.message : String(err) },
      "syncEarnCatalogue: failed to deprecate unlisted strategies"
    );
  }
}

export type EarnCatalogueSyncOutcome = "synced" | "incomplete" | "skipped" | "failed";

export interface EarnCatalogueSyncResult {
  outcome: EarnCatalogueSyncOutcome;
  providers: Partial<Record<EarnProviderId, EarnCatalogueSyncOutcome>>;
}

type ProviderSyncResult =
  | { provider: EarnProviderId; outcome: Exclude<EarnCatalogueSyncOutcome, "failed"> }
  | { provider: EarnProviderId; outcome: "failed"; error: unknown };

function runOutcome(results: readonly ProviderSyncResult[]): EarnCatalogueSyncOutcome {
  const outcomes = results.map((result) => result.outcome);
  if (outcomes.includes("failed")) return "failed";
  if (outcomes.includes("incomplete")) return "incomplete";
  if (outcomes.includes("synced")) return "synced";
  return "skipped";
}

function outcomeLogLevel(outcome: EarnCatalogueSyncOutcome): "info" | "warn" | "error" {
  switch (outcome) {
    case "synced":
    case "skipped":
      return "info";
    case "incomplete":
      return "warn";
    case "failed":
      return "error";
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

/**
 * One catalogue sync for every provider whose hourly window has not had one: each provider claims
 * its own slot, then syncs beside the others. A provider that loses its claim skips.
 *
 * A provider's slot is released when its pass was incomplete (a catalogue could not be read) or
 * failed, so the next run retries that provider instead of waiting out the hour, and the others
 * keep their slots. A pass past its deadline fails WITHOUT releasing: the deadline only stops
 * waiting, the pass itself keeps running in this long-lived Worker, and freeing the slot would let
 * the next run sync beside it and delist rows from a newer snapshot. Its claim is released once
 * the pass settles incomplete or failed, or expires with the token. The release is
 * compareAndDelete on this run's claim token, so it atomically no-ops if a newer run has taken the
 * slot over.
 *
 * Logs `sdp_earn_catalogue_sync` with the run's outcome and each provider's, so a provider that
 * did not sync is visible next to the run's `sdp_cron_run` event. Rethrows the first provider
 * failure once every provider has settled.
 *
 * @param env - Process environment.
 * @returns The run's outcome and each provider's.
 */
export async function runEarnCatalogueSyncIfDue(env: Env): Promise<EarnCatalogueSyncResult> {
  const cache = createKVStoreSet(env).cache;
  const repo = createEarnRepository(env);

  const results = await Promise.all(
    Object.values(EARN_PROVIDER_CLIENTS).map(async (client): Promise<ProviderSyncResult> => {
      try {
        return {
          provider: client.provider,
          outcome: await runProviderSyncIfDue(cache, repo, client, env),
        };
      } catch (error) {
        return { provider: client.provider, outcome: "failed", error };
      }
    })
  );

  const outcome = runOutcome(results);
  const providers: EarnCatalogueSyncResult["providers"] = {};
  for (const result of results) {
    providers[result.provider] = result.outcome;
  }
  logEvent(outcomeLogLevel(outcome), { event: "sdp_earn_catalogue_sync", outcome, providers });

  for (const result of results) {
    if (result.outcome === "failed") {
      throw result.error;
    }
  }
  return { outcome, providers };
}

async function runProviderSyncIfDue(
  cache: KVStore,
  repo: EarnRepository,
  client: EarnVaultProvider,
  env: Env
): Promise<Exclude<EarnCatalogueSyncOutcome, "failed">> {
  const slotKey = providerSlotKey(client.provider);
  const claimToken = await claimEarnCatalogueSyncSlot(cache, slotKey);
  if (claimToken === null) {
    return "skipped";
  }

  const pass = syncProviderCatalogue(repo, client, env);
  const releasedUnlessComplete = pass.then(
    (passOutcome) =>
      passOutcome === "complete"
        ? undefined
        : releaseEarnCatalogueSyncSlot(cache, slotKey, claimToken),
    () => releaseEarnCatalogueSyncSlot(cache, slotKey, claimToken)
  );
  let passOutcome: CataloguePassOutcome;
  try {
    passOutcome = await withSyncDeadline(pass);
  } catch (err) {
    if (!(err instanceof EarnCatalogueSyncDeadlineError)) {
      await releasedUnlessComplete;
    }
    throw err;
  }
  await releasedUnlessComplete;
  return passOutcome === "complete" ? "synced" : "incomplete";
}

/**
 * Release this run's claim on a provider's hourly slot.
 *
 * Atomic owner check and delete in one step: no-ops unless the slot still holds this run's
 * token, so a newer run's takeover can never be cancelled from here. Log-and-continue: a release
 * failure must never mask the sync error, and the token's embedded expiry bounds the damage to
 * one skipped window.
 *
 * @param cache - The KV store holding the slot.
 * @param slotKey - The provider's slot.
 * @param claimToken - The token this run claimed the slot with.
 * @returns Resolves once the release was attempted; never rejects.
 */
async function releaseEarnCatalogueSyncSlot(
  cache: KVStore,
  slotKey: string,
  claimToken: string
): Promise<void> {
  try {
    await cache.compareAndDelete(slotKey, claimToken);
  } catch (releaseErr) {
    getLogger().error(
      {
        slot_key: slotKey,
        error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
      },
      "syncEarnCatalogue: failed to release hourly slot after an unfinished sync"
    );
  }
}

/**
 * The Cron Definition's work: a slotted sync.
 *
 * @param env - Process environment.
 * @returns Resolves once every provider has synced or skipped.
 */
async function syncEarnCatalogueIfDue(env: Env): Promise<void> {
  await runEarnCatalogueSyncIfDue(env);
}

/**
 * Hourly in effect: catalogue drift is slow (a provider onboarding or delisting a vault). The
 * schedule is every five minutes and each provider's Redis slot keeps it to one sync per window,
 * because the window starts at whichever run first claims it: a Worker booting at 12:05 holds the slot until
 * 13:04, so a top-of-hour schedule would skip 13:00 and leave the shelf unsynced until 14:00.
 * Runs on Worker start too, so a fresh database never serves an empty shelf until the next slot.
 */
export const earnCatalogueSyncCron = defineCron({
  name: "sync-earn-catalogue",
  schedule: "*/5 * * * *",
  scope: "global",
  effect: "observes",
  enabled: isEarnServed,
  run: whileEarnServed("sync-earn-catalogue", syncEarnCatalogueIfDue),
  runOnStart: true,
});

/** A sync that outlived `EARN_CATALOGUE_SYNC_DEADLINE_SECONDS`; it is still running underneath. */
export class EarnCatalogueSyncDeadlineError extends Error {
  readonly code = "EARN_CATALOGUE_SYNC_DEADLINE_EXCEEDED";

  constructor() {
    super(`earn catalogue sync exceeded its ${EARN_CATALOGUE_SYNC_DEADLINE_SECONDS}s deadline`);
    this.name = "EarnCatalogueSyncDeadlineError";
  }
}

// Rejects when the sync outlives its deadline, enforcing the lease-validity
// invariant above. The losing promise is not cancelled, which is why the
// caller keeps the claim until it settles. The timer is unref'd/cleared so a
// fast pass neither leaks it nor holds the process open.
async function withSyncDeadline<T>(sync: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new EarnCatalogueSyncDeadlineError());
    }, EARN_CATALOGUE_SYNC_DEADLINE_SECONDS * 1000);
    timer.unref();
  });
  try {
    return await Promise.race([sync, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Claim token wire format: `<expiresAtEpochMs>:<uuid>`. Wall-clock epoch is
// deliberate — expiry must be comparable across Worker processes (a monotonic
// reading is process-local); NTP keeps cross-instance skew far below the
// minute granularity that matters here.
function makeSlotToken(): string {
  return `${Date.now() + EARN_CATALOGUE_SYNC_SLOT_TTL_SECONDS * 1000}:${randomUUID()}`;
}

// A value that doesn't parse reads as expired, so it is taken over rather
// than wedging the slot.
function slotExpiresAtMs(value: string): number {
  const separator = value.indexOf(":");
  if (separator === -1) {
    return 0;
  }
  const expiresAtMs = Number(value.slice(0, separator));
  return Number.isFinite(expiresAtMs) ? expiresAtMs : 0;
}

/**
 * Claim a provider's hourly slot, returning this run's token, or null when the
 * slot is held by a live claim (or a racer wins the same transition). Both
 * claim shapes are single compareAndSet transitions on the exact observed
 * value, so two runs can never both win: null → token for an empty slot,
 * staleValue → token for an expired one.
 */
async function claimEarnCatalogueSyncSlot(cache: KVStore, slotKey: string): Promise<string | null> {
  const token = makeSlotToken();
  const existing = await cache.get(slotKey);
  if (existing === null) {
    const won = await cache.compareAndSet(slotKey, null, token);
    return won ? token : null;
  }
  if (slotExpiresAtMs(existing) > Date.now()) {
    return null;
  }
  const won = await cache.compareAndSet(slotKey, existing, token);
  return won ? token : null;
}
