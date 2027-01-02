import { createHash } from "node:crypto";
import { supportsVaultOwnerBatchRead } from "@sdp/earn/capabilities";
import { PartialEarnVaultPositionReadError } from "@sdp/earn/errors";
import type {
  EarnVaultDirectProvider,
  EarnVaultOwnerBatchCoverage,
  EarnVaultOwnerBatchProvider,
  EarnVaultOwnerPositionsRead,
  EarnVaultPositionSnapshot,
} from "@sdp/earn/types";
import { addDecimalAmounts } from "@sdp/payments/decimal";
import {
  captureRpcReadSlots,
  type RpcReadSlots,
  readStamp,
  withMinimumRpcSlot,
  withReadFloor,
} from "@sdp/rpc/read-context";
import { currentClusterScope } from "@sdp/rpc/scope";
import { isDecimalString } from "@sdp/solana/amount";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { type EarnVaultPositionIntermediate, isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/kit";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import type { AppContext } from "@/routes/earn/context";
import { getLogger } from "@/runtime/logger";
import { earnProviderEndpointUrls } from "@/services/earn/cluster-rpc";
import { resolveVaultDirectClient } from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline, type VaultDeadline } from "@/services/earn/vault-deadline";
import { readOwnerPositionsWithFailover } from "@/services/earn/vault-rpc-failover";

const MAX_IN_FLIGHT_VAULT_POSITION_READS = 256;

interface VaultPositionRead {
  snapshots: readonly EarnVaultPositionSnapshot[];
  partialFailure?: PartialEarnVaultPositionReadError;
}

/**
 * Stamp a caller takes as soon as its position rows are read, and passes as
 * `rowsReadAt`: no provider request its hydration uses was sent before it (see
 * `sharedVaultPositionRead`). Close-out trusts the rows' `updatedAt`. Same
 * clock as the providers' in-flight request sharing (`readStamp`).
 */
export function markVaultPositionRowsRead(): number {
  return readStamp();
}

/**
 * Provider reads in flight, keyed by everything a read depends on: environment,
 * RPC endpoints, provider, owner, the sorted references and the minimum slot.
 * Removed on settlement, so this is never a cache: it only stops overlapping
 * requests from repeating the same chain read.
 *
 * Join an identical read whose creator read its rows no earlier than the
 * caller did, or start one. A read is stamped with its creator's `rowsReadAt`
 * and runs under that read floor, so every provider request it uses was sent
 * after the creator's rows were read, and so after every joiner's. Every job
 * of one hydration runs under the same floor, so owners on one page still
 * share provider requests. A joiner stops waiting at its own deadline; the
 * read itself runs on the deadline of the caller that started it.
 */
function createSharedVaultPositionReads<T>() {
  const inFlight = new Map<
    string,
    { read: Promise<{ value: T; slots: RpcReadSlots | undefined }>; startedAt: number }
  >();
  return (key: string, rowsReadAt: number, deadline: VaultDeadline, read: () => Promise<T>) => {
    const existing = inFlight.get(key);
    if (existing && existing.startedAt >= rowsReadAt) {
      return deadline.run("vault position read", () => existing.read);
    }
    const entry = {
      startedAt: rowsReadAt,
      read: withReadFloor(rowsReadAt, () => captureRpcReadSlots(read)),
    };
    if (!existing && inFlight.size >= MAX_IN_FLIGHT_VAULT_POSITION_READS) {
      return entry.read;
    }
    inFlight.set(key, entry);
    const clear = () => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    };
    void entry.read.then(clear, clear);
    return entry.read;
  };
}

const sharedVaultPositionRead = createSharedVaultPositionReads<VaultPositionRead>();
const sharedOwnerPositionsRead = createSharedVaultPositionReads<EarnVaultOwnerPositionsRead>();

/**
 * The managed endpoints a read for `cluster` would use, in failover order, as a
 * hash: reads through different endpoints never share, and the key never
 * holds a URL (providers carry API keys in them).
 */
function rpcEndpointIdentity(cluster: SolanaCluster): string {
  return createHash("sha256")
    .update(JSON.stringify(earnProviderEndpointUrls(cluster)))
    .digest("hex")
    .slice(0, 16);
}

/** A persisted vault claim with the live-read owner resolved. */
export interface HydratableVaultPosition {
  id: string;
  provider: string;
  providerReference: string;
  ownerAddress: string;
  tokenMint: string;
  shareMint: string;
}

export interface HydratedVaultPositionValue {
  /** Internal evidence only. Never expose bank slots in the position response. */
  slots?: RpcReadSlots;
  /** Which share accounts the read counted; absent when it counted every one. */
  coverage?: EarnVaultOwnerBatchCoverage;
  shares: string;
  withdrawableShares: string;
  tokenValue: string | undefined;
  /** Provider-reported Unix epoch seconds; null means no active lock. */
  unlockTimestamp?: string | null;
  parIntermediate?: EarnVaultPositionIntermediate;
}

/**
 * The holding's whole deposit-token value: its shares plus any par
 * intermediate. Undefined whenever the shares' own value is.
 */
export function hydratedHoldingTokenValue(
  value: HydratedVaultPositionValue | undefined
): string | undefined {
  if (value?.tokenValue === undefined) return undefined;
  return value.parIntermediate
    ? addDecimalAmounts(value.tokenValue, value.parIntermediate.tokenValue)
    : value.tokenValue;
}

export interface VaultPositionHydrationOptions {
  sourceType: "wallet" | "address";
  minimumSlotByPositionId?: ReadonlyMap<string, number>;
  /** Bank required for reads with a minimum slot. Defaults to confirmed. */
  commitment?: "confirmed" | "finalized";
  /** `markVaultPositionRowsRead()`, taken once the positions' rows were read. */
  rowsReadAt: number;
  /** Read provider-owned holdings once; absence never synthesizes a zero balance. */
  discoverAll?: boolean;
  discoveryObservations?: { completedScopes: Set<string>; rejectedPositionIds: Set<string> };
  skipEmptyConfirmationFor?: ReadonlySet<string>;
}

/** Internal read coverage, never an owner claim or an authorization token. */
export function vaultPositionDiscoveryScope(provider: string, owner: string): string {
  return JSON.stringify([provider, owner]);
}

function recordDiscoveryObservations(
  options: VaultPositionHydrationOptions,
  provider: string,
  owner: string,
  positions: readonly HydratableVaultPosition[],
  snapshots: readonly EarnVaultPositionSnapshot[],
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  partialFailure: PartialEarnVaultPositionReadError | undefined
): void {
  if (!options.discoverAll || !options.discoveryObservations) return;
  options.discoveryObservations.completedScopes.add(vaultPositionDiscoveryScope(provider, owner));
  const observed = new Set(snapshots.map((snapshot) => snapshot.providerReference));
  const unavailable = new Set(partialFailure?.failures.map((failure) => failure.providerReference));
  for (const position of positions) {
    if (
      unavailable.has(position.providerReference) ||
      (observed.has(position.providerReference) && !live.has(position.id))
    )
      options.discoveryObservations.rejectedPositionIds.add(position.id);
  }
}

/**
 * Hydrate vault claims in bounded owner/provider batches, on the open cluster
 * scope's cluster.
 *
 * Both SDP-custody and wallet reads use this exact identity check and
 * failure posture: provider failures leave the affected value unavailable,
 * while a mismatched owner, cluster, vault, or mint is ignored rather than
 * attached to somebody else's position.
 */
export async function hydrateVaultPositions(
  c: Pick<AppContext, "env">,
  positions: readonly HydratableVaultPosition[],
  options: VaultPositionHydrationOptions
): Promise<Map<string, HydratedVaultPositionValue>> {
  const { environment, cluster } = currentClusterScope();
  const byProvider = new Map<string, HydratableVaultPosition[]>();
  for (const position of positions) {
    const providerPositions = byProvider.get(position.provider);
    if (providerPositions) providerPositions.push(position);
    else byProvider.set(position.provider, [position]);
  }

  const hydration: VaultPositionHydration = {
    env: c.env,
    options,
    environment,
    cluster,
    // One request gets one absolute provider budget. Giving every queued owner a
    // fresh deadline makes worst-case latency grow with portfolio size: eight
    // slow owners finish, then the next eight each receive another full timeout.
    // Sharing the deadline keeps the fail-soft contract while bounding the
    // route. Jobs that have not started when the budget expires are reported as
    // unavailable instead of extending caller latency indefinitely.
    deadline: createVaultDeadline(),
    live: new Map(),
  };
  const hydrationJobs = [...byProvider].flatMap(([provider, providerPositions]) =>
    providerHydrationJobs(hydration, provider, providerPositions)
  );
  if (hydrationJobs.length > 0) {
    const settled = await mapSettledWithConcurrency(hydrationJobs, 8, (job) => job.hydrate());
    hydrationJobs.forEach((job, index) => {
      const result = settled[index];
      if (result?.status === "rejected") logHydrationFailure(options, job, result.reason);
    });
  }
  return hydration.live;
}

interface VaultPositionHydration {
  env: AppContext["env"];
  options: VaultPositionHydrationOptions;
  environment: SdpEnvironment;
  cluster: SolanaCluster;
  deadline: VaultDeadline;
  live: Map<string, HydratedVaultPositionValue>;
}

interface VaultPositionHydrationJob {
  provider: string;
  owners: readonly string[];
  positionCount: number;
  hydrate: () => Promise<void>;
}

interface OwnerPositions {
  owner: string;
  minimumSlot?: number;
  positions: HydratableVaultPosition[];
}

function providerHydrationJobs(
  hydration: VaultPositionHydration,
  provider: string,
  providerPositions: readonly HydratableVaultPosition[]
): VaultPositionHydrationJob[] {
  const { options } = hydration;
  const byOwner = new Map<string, OwnerPositions>();
  for (const position of providerPositions) {
    const minimumSlot = options.minimumSlotByPositionId?.get(position.id);
    // A transfer in one vault must not constrain another holding, even when
    // both belong to the same owner and provider.
    const key = JSON.stringify([position.ownerAddress, options.discoverAll ? null : minimumSlot]);
    const batch = byOwner.get(key);
    if (batch) {
      batch.positions.push(position);
      if (options.discoverAll && minimumSlot !== undefined)
        batch.minimumSlot = Math.max(batch.minimumSlot ?? 0, minimumSlot);
    } else byOwner.set(key, { owner: position.ownerAddress, minimumSlot, positions: [position] });
  }

  const client = resolveVaultDirectClient(hydration.env, provider, hydration.deadline);
  const ownerJobs = (batches: readonly OwnerPositions[]) =>
    batches.map((batch) => ownerHydrationJob(hydration, provider, client, batch));
  if (options.discoverAll || !client || !supportsVaultOwnerBatchRead(client)) {
    return ownerJobs([...byOwner.values()]);
  }

  const byMinimumSlot = new Map<number | undefined, OwnerPositions[]>();
  for (const batch of byOwner.values()) {
    const batches = byMinimumSlot.get(batch.minimumSlot);
    if (batches) batches.push(batch);
    else byMinimumSlot.set(batch.minimumSlot, [batch]);
  }
  return [...byMinimumSlot].flatMap(([minimumSlot, batches]) =>
    batches.length > 1
      ? [ownersHydrationJob(hydration, provider, client, minimumSlot, batches)]
      : ownerJobs(batches)
  );
}

function ownerHydrationJob(
  hydration: VaultPositionHydration,
  provider: string,
  client: EarnVaultDirectProvider | null,
  { owner, minimumSlot, positions: ownerPositions }: OwnerPositions
): VaultPositionHydrationJob {
  const { options, environment, cluster, deadline, live } = hydration;
  const trustedByReference = positionsByReference(ownerPositions);
  return {
    provider,
    owners: [owner],
    positionCount: ownerPositions.length,
    hydrate: async () => {
      if (!client) return;
      const runtime = earnRuntime(hydration.env);
      const providerReferences = options.discoverAll ? [] : [...trustedByReference.keys()];
      const read = async (): Promise<VaultPositionRead> => {
        try {
          return {
            snapshots: await client.readVaultPositions(runtime, { owner, providerReferences }),
          };
        } catch (error) {
          if (!(error instanceof PartialEarnVaultPositionReadError)) throw error;
          // Carry coverage through the minimum-slot guard before accepting any snapshot.
          return { snapshots: error.snapshots, partialFailure: error };
        }
      };
      // The whole scoped read is shared, never the inner one: a joiner's
      // own minimum-slot scope would observe no RPC context and fail.
      const {
        value: { snapshots, partialFailure },
        slots,
      } = await sharedVaultPositionRead(
        JSON.stringify([
          environment,
          rpcEndpointIdentity(cluster),
          provider,
          owner,
          [...providerReferences].sort(),
          minimumSlot ?? null,
          options.commitment ?? "confirmed",
        ]),
        options.rowsReadAt,
        deadline,
        () =>
          minimumSlot === undefined
            ? read()
            : withMinimumRpcSlot(minimumSlot, read, options.commitment)
      );
      for (const snapshot of snapshots) {
        attachSnapshot(hydration, provider, owner, trustedByReference, snapshot, slots);
      }
      recordDiscoveryObservations(
        options,
        provider,
        owner,
        ownerPositions,
        snapshots,
        live,
        partialFailure
      );
      if (partialFailure) throw partialFailure;
    },
  };
}

function ownersHydrationJob(
  hydration: VaultPositionHydration,
  provider: string,
  client: EarnVaultOwnerBatchProvider,
  minimumSlot: number | undefined,
  batches: readonly OwnerPositions[]
): VaultPositionHydrationJob {
  const { options, environment, cluster, deadline } = hydration;
  const trustedByOwner = new Map(
    batches.map((batch) => [batch.owner, positionsByReference(batch.positions)])
  );
  const holdings = [...trustedByOwner].flatMap(([owner, trustedByReference]) =>
    [...trustedByReference.keys()].map((providerReference) => ({ owner, providerReference }))
  );
  return {
    provider,
    owners: [...trustedByOwner.keys()],
    positionCount: batches.reduce((count, batch) => count + batch.positions.length, 0),
    hydrate: async () => {
      const runtime = earnRuntime(hydration.env);
      const read = () =>
        readOwnerPositionsWithFailover(holdings, (requested) =>
          client.readVaultPositionsForOwners(runtime, { holdings: requested })
        );
      const {
        value: { snapshots, failures },
        slots,
      } = await sharedOwnerPositionsRead(
        JSON.stringify([
          environment,
          rpcEndpointIdentity(cluster),
          provider,
          createHash("sha256")
            .update(
              JSON.stringify(
                holdings.map(({ owner, providerReference }) => [owner, providerReference]).sort()
              )
            )
            .digest("hex"),
          minimumSlot ?? null,
          options.commitment ?? "confirmed",
        ]),
        options.rowsReadAt,
        deadline,
        () =>
          minimumSlot === undefined
            ? read()
            : withMinimumRpcSlot(minimumSlot, read, options.commitment)
      );
      const unconfirmedEmpty = new Map<string, HydratableVaultPosition[]>();
      for (const snapshot of snapshots) {
        const trustedByReference = trustedByOwner.get(snapshot.owner);
        if (!trustedByReference) {
          getLogger().warn(
            { provider, providerReference: snapshot.providerReference, ownerMismatch: true },
            "vault position: ignored live snapshot with mismatched identity"
          );
          continue;
        }
        const positions = trustedByReference.get(snapshot.providerReference);
        if (
          positions &&
          client.ownerBatchCoverage === "associated_account_only" &&
          isEarnVaultHoldingEmpty(snapshot) &&
          positions.some(({ id }) => !options.skipEmptyConfirmationFor?.has(id))
        ) {
          const unconfirmed = unconfirmedEmpty.get(snapshot.owner);
          if (unconfirmed) unconfirmed.push(...positions);
          else unconfirmedEmpty.set(snapshot.owner, [...positions]);
          continue;
        }
        attachSnapshot(
          hydration,
          provider,
          snapshot.owner,
          trustedByReference,
          snapshot,
          slots,
          client.ownerBatchCoverage
        );
      }
      const confirmations = [...unconfirmedEmpty].map(([owner, positions]) =>
        ownerHydrationJob(hydration, provider, client, { owner, minimumSlot, positions })
      );
      const confirmed = await mapSettledWithConcurrency(confirmations, 8, (job) => job.hydrate());
      confirmed.forEach((result, index) => {
        const job = confirmations[index];
        if (job && result.status === "rejected") logHydrationFailure(options, job, result.reason);
      });
      if (failures.length > 0) {
        throw new PartialEarnVaultPositionReadError(
          snapshots,
          failures.map(({ providerReference, cause }) => ({ providerReference, cause }))
        );
      }
    },
  };
}

function positionsByReference(
  positions: readonly HydratableVaultPosition[]
): Map<string, HydratableVaultPosition[]> {
  const byReference = new Map<string, HydratableVaultPosition[]>();
  for (const position of positions) {
    const trusted = byReference.get(position.providerReference);
    if (trusted) trusted.push(position);
    else byReference.set(position.providerReference, [position]);
  }
  return byReference;
}

function attachSnapshot(
  { options, cluster, live }: VaultPositionHydration,
  provider: string,
  owner: string,
  trustedByReference: ReadonlyMap<string, HydratableVaultPosition[]>,
  snapshot: EarnVaultPositionSnapshot,
  slots: RpcReadSlots | undefined,
  coverage?: EarnVaultOwnerBatchCoverage
): void {
  const trustedPositions = trustedByReference.get(snapshot.providerReference);
  if (
    !trustedPositions ||
    snapshot.owner !== owner ||
    snapshot.cluster !== cluster ||
    !isBoundedSnapshotAmount(snapshot.shares) ||
    !isBoundedSnapshotAmount(snapshot.withdrawableShares) ||
    (snapshot.tokenValue !== undefined && !isBoundedSnapshotAmount(snapshot.tokenValue)) ||
    !isBoundedOptionalEpoch(snapshot.unlockTimestamp) ||
    !isBoundedOptionalIntermediate(snapshot.parIntermediate)
  ) {
    getLogger().warn(
      {
        provider,
        ...ownerTelemetryFields(options.sourceType, owner, snapshot.owner),
        providerReference: snapshot.providerReference,
        snapshotCluster: snapshot.cluster,
        snapshotTokenMint: snapshot.tokenMint,
        snapshotShareMint: snapshot.shareMint,
      },
      "vault position: ignored live snapshot with mismatched identity"
    );
    return;
  }

  let matched = false;
  for (const trusted of trustedPositions) {
    if (snapshot.tokenMint !== trusted.tokenMint || snapshot.shareMint !== trusted.shareMint) {
      continue;
    }
    matched = true;
    live.set(trusted.id, {
      slots,
      coverage,
      shares: snapshot.shares,
      withdrawableShares: snapshot.withdrawableShares,
      tokenValue: snapshot.tokenValue,
      unlockTimestamp: snapshot.unlockTimestamp,
      ...(snapshot.parIntermediate ? { parIntermediate: snapshot.parIntermediate } : {}),
    });
  }
  if (!matched) {
    getLogger().warn(
      {
        provider,
        ...ownerTelemetryFields(options.sourceType, owner),
        providerReference: snapshot.providerReference,
        snapshotTokenMint: snapshot.tokenMint,
        snapshotShareMint: snapshot.shareMint,
      },
      "vault position: ignored live snapshot with mismatched asset identity"
    );
  }
}

function logHydrationFailure(
  options: VaultPositionHydrationOptions,
  job: VaultPositionHydrationJob,
  reason: unknown
): void {
  // Provider messages may embed the owner, so an end-user owner is
  // scrubbed from them as well as from the fields.
  const redactedOwners = options.sourceType === "address" ? job.owners : [];
  const [owner, ...otherOwners] = job.owners;
  getLogger().warn(
    {
      provider: job.provider,
      ...(owner !== undefined && otherOwners.length === 0
        ? ownerTelemetryFields(options.sourceType, owner)
        : { ownerCount: job.owners.length }),
      positionCount: job.positionCount,
      error: scrubLoggedText(
        reason instanceof Error ? reason.message : String(reason),
        redactedOwners
      ),
      causeChain: describeHydrationFailure(reason, ...redactedOwners),
    },
    reason instanceof PartialEarnVaultPositionReadError
      ? "vault position: live hydration partially unavailable"
      : "vault position: live hydration unavailable"
  );
}

/** Bounds on the cause chain one hydration warning carries. */
const MAX_LOGGED_CAUSES = 16;
const MAX_LOGGED_CAUSE_DEPTH = 16;
const MAX_LOGGED_TEXT_LENGTH = 300;
// An RPC endpoint carries its API key in the path (Alchemy, Triton, QuickNode)
// or the query string (Helius), so a URL is dropped whole, as is a bare query.
const LOGGED_URL = /\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s"'<>]+/gi;
const LOGGED_QUERY = /\?[^\s"'<>=]*=[^\s"'<>]*/g;

/**
 * The rejection's cause tree, flattened depth-first into `name[code]: message`
 * lines, so the warning says WHY a value is unavailable. Providers wrap the
 * transport failure several layers deep and nest per-vault failures in an
 * `AggregateError`, none of which the top-level message shows.
 */
export function describeHydrationFailure(error: unknown, ...redactedOwners: string[]): string[] {
  const chain: string[] = [];
  const seen = new Set<Error>();
  const visit = (node: unknown, depth: number): void => {
    if (chain.length >= MAX_LOGGED_CAUSES || depth > MAX_LOGGED_CAUSE_DEPTH) return;
    if (!(node instanceof Error)) {
      if (typeof node === "string") chain.push(scrubLoggedText(node, redactedOwners));
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    const code = (node as { code?: unknown }).code;
    const name =
      typeof code === "string" || typeof code === "number" ? `${node.name}[${code}]` : node.name;
    chain.push(scrubLoggedText(`${name}: ${node.message}`, redactedOwners));
    if (node instanceof AggregateError) {
      for (const member of node.errors) visit(member, depth + 1);
    }
    visit(node.cause, depth + 1);
  };
  visit(error, 0);
  return chain;
}

function scrubLoggedText(text: string, redactedOwners: readonly string[]): string {
  // Redact the owner before clipping, so a cut cannot leave part of it behind.
  const anonymous = redactedOwners.reduce(
    (scrubbed, owner) => scrubbed.split(owner).join("[owner]"),
    text
  );
  const clipped =
    anonymous.length > MAX_LOGGED_TEXT_LENGTH
      ? `${anonymous.slice(0, MAX_LOGGED_TEXT_LENGTH)}...`
      : anonymous;
  return clipped.replace(LOGGED_URL, "[url]").replace(LOGGED_QUERY, "[query]");
}

/** End-user owner addresses are omitted before the payload reaches the logger. */
function ownerTelemetryFields(
  sourceType: VaultPositionHydrationOptions["sourceType"],
  owner: string,
  snapshotOwner?: string
): { owner?: string; snapshotOwner?: string; ownerMismatch?: boolean } {
  if (sourceType === "address") {
    return snapshotOwner === undefined ? {} : { ownerMismatch: snapshotOwner !== owner };
  }
  return {
    owner,
    ...(snapshotOwner === undefined ? {} : { snapshotOwner }),
  };
}

function isBoundedSnapshotAmount(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && isDecimalString(value);
}

function isBoundedOptionalIntermediate(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const intermediate = value as Partial<Record<keyof EarnVaultPositionIntermediate, unknown>>;
  return (
    typeof intermediate.mint === "string" &&
    isAddress(intermediate.mint) &&
    isBoundedSnapshotAmount(intermediate.amount) &&
    isBoundedSnapshotAmount(intermediate.withdrawableAmount) &&
    isBoundedSnapshotAmount(intermediate.tokenValue)
  );
}

function isBoundedOptionalEpoch(value: unknown): value is string | null | undefined {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string" || value.length > 20 || !/^\d+$/.test(value)) return false;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds)) return false;
  return Number.isFinite(new Date(seconds * 1_000).getTime());
}

/**
 * Close holdings the live read has just proven empty.
 *
 * Settlement closes a position when its exit empties it, but a position exited
 * before that close-out existed, or whose close-out lost its chain read, would
 * otherwise stay open with zero shares and keep counting as live. The next read
 * that observes an exact "0" closes it. The repository refuses while a movement
 * is unsettled or when the row changed after the snapshot was taken, and a
 * later deposit re-opens the row, so this can only ever retire a holding that
 * is truly empty. Fail-soft: this page still answers as
 * observed, and the close is retried by the next read.
 */
export async function closeEmptyHydratedPositions(
  close: (positionId: string, observedUpdatedAt: string) => Promise<boolean>,
  positions: ReadonlyArray<{ id: string; closedAt: string | null; updatedAt: string }>,
  live: ReadonlyMap<string, HydratedVaultPositionValue>
): Promise<void> {
  const empty = positions.filter((position) => {
    const value = live.get(position.id);
    return position.closedAt === null && value !== undefined && isEarnVaultHoldingEmpty(value);
  });
  const settled = await mapSettledWithConcurrency(empty, 8, (position) =>
    // `updatedAt` was read with the row, BEFORE the live balance: it is the
    // snapshot boundary the repository checks under the position lock.
    close(position.id, position.updatedAt)
  );
  settled.forEach((result, index) => {
    if (result.status !== "rejected") return;
    getLogger().warn(
      { positionId: empty[index]?.id, error: result.reason },
      "vault position close-out on read failed; the next read retries"
    );
  });
}
