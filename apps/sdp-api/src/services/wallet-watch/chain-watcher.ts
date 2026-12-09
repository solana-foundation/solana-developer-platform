/**
 * The cron service's wallet chain watcher: one provider websocket per environment, shared by
 * every page watching a wallet, so subscriptions never multiply with API instances or tabs.
 *
 * The API leases a wallet with `sdp_wallet_watch` while a balance stream is open; a lease lapses
 * `LEASE_TTL_MS` after its last renewal. Leases live only in memory: after a restart they return
 * with the next renewal. For each leased wallet the watcher subscribes to the wallet's address
 * (SOL), a `logsSubscribe` mentioning it (new token accounts), and every associated token
 * account it holds or a well-known mint would open. Each change becomes `sdp_wallet_changed`.
 * A wallet is reported live only once the provider confirmed every one of its subscriptions, so
 * a page stops polling only when its changes will arrive. A resync after a reconnect re-lists
 * each leased wallet's token accounts and sends a change for it, so nothing missed goes unread.
 * Observations only: nothing here signs, sends or writes a row.
 */

import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  type AccountWatchHandlers,
  type ClusterAccountWatcher,
  createClusterAccountWatcher,
} from "@sdp/rpc/subscriptions";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  isWellKnownTokenSymbol,
  SPL_TOKEN_PROGRAMS,
  WELL_KNOWN_TOKENS,
  wellKnownMint,
} from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import type { DatabaseBindings } from "@/db/client";
import {
  listenOnWalletChannel,
  notifyWalletChannel,
  WALLET_CHANGED_CHANNEL,
  WALLET_WATCH_CHANNEL,
  type WalletChange,
  type WalletChannelListener,
  type WalletWatchLease,
  walletWatchLeaseSchema,
} from "@/db/wallet-watch-notifications";
import { readOwnerAssociatedTokenAccounts } from "@/routes/payments/token-accounts";
import { getLogger } from "@/runtime/logger";

export const LEASE_TTL_MS = 180_000;
const LEASE_SWEEP_MS = 30_000;
/** A wallet's token accounts are re-listed at most this often; a later change waits its turn. */
const RESCAN_MIN_INTERVAL_MS = 10_000;
/** Per-socket subscription ceiling, under every provider's published per-connection limit. */
const MAX_SUBSCRIPTIONS = 1_000;

interface Lease {
  address: string;
  expiresAt: number;
  accounts: Set<string>;
  /** Whether the watcher took this wallet's subscriptions (false at the ceiling). */
  accepted: boolean;
  lastScanAt: number;
  /**
   * Whether the last token-account listing landed. Until it does the wallet is not live: a
   * transfer into a token account the watch does not hold need not mention the owner.
   */
  discovered: boolean;
  scan: Promise<void> | null;
  /** A rescan queued for the end of the current `RESCAN_MIN_INTERVAL_MS` window. */
  trailingScan: ReturnType<typeof setTimeout> | null;
}

interface EnvironmentWatch {
  environment: SdpEnvironment;
  watcher: ClusterAccountWatcher;
  leases: Map<string, Lease>;
}

export interface WalletChainWatcherHandle {
  stop: () => Promise<void>;
}

/**
 * Runs work inside an environment's cluster scope. The cron runner owns scopes (ADR 0007), so
 * it hands the watcher this instead of the watcher opening one.
 */
export type EnvironmentScopeRunner = <T>(environment: SdpEnvironment, work: () => T) => T;

async function wellKnownTokenAccounts(owner: string): Promise<string[]> {
  const cluster = currentClusterScope().cluster;
  const symbols = Object.keys(WELL_KNOWN_TOKENS).filter(isWellKnownTokenSymbol);
  const accounts = symbols.flatMap((symbol) => {
    const mint = wellKnownMint(symbol, cluster);
    if (!mint || symbol === "SOL") return [];
    const program = SPL_TOKEN_PROGRAMS[WELL_KNOWN_TOKENS[symbol].tokenProgram];
    return [deriveAssociatedTokenAddress(owner, mint, program)];
  });
  return Promise.all(accounts);
}

/** The wallet's token accounts: those it holds (2 RPC reads) and the well-known mints' ATAs. */
async function listTokenAccounts(owner: string): Promise<string[]> {
  const [held, wellKnown] = await Promise.all([
    readOwnerAssociatedTokenAccounts(createClusterRpc(), address(owner)).then((accounts) =>
      accounts.map(({ tokenAccount }) => String(tokenAccount))
    ),
    wellKnownTokenAccounts(owner),
  ]);
  return [...held, ...wellKnown];
}

/** What the watcher talks to; tests pass their own. */
export interface WalletChainWatcherDeps {
  /** Send one notice on `sdp_wallet_changed`. */
  notify: (change: WalletChange) => Promise<void>;
  /** LISTEN for leases on `sdp_wallet_watch`. */
  listen: (handlers: {
    received: (lease: WalletWatchLease) => void;
    failed: (error: unknown) => void;
  }) => WalletChannelListener;
  /** Open an environment's provider socket; called inside its cluster scope. */
  createWatcher: (
    handlers: AccountWatchHandlers,
    options: { maxSubscriptions: number }
  ) => ClusterAccountWatcher;
  /** A wallet's token accounts; called inside its cluster scope. */
  listTokenAccounts: (owner: string) => Promise<string[]>;
}

function defaultDeps(
  env: DatabaseBindings & { DATABASE_LISTENER_URL?: string | null }
): WalletChainWatcherDeps {
  return {
    notify: (change) => notifyWalletChannel(env, WALLET_CHANGED_CHANNEL, change),
    listen: (handlers) =>
      listenOnWalletChannel(env, WALLET_WATCH_CHANNEL, walletWatchLeaseSchema, handlers),
    createWatcher: createClusterAccountWatcher,
    listTokenAccounts,
  };
}

/**
 * Start the lease listener; each environment's watcher opens on its first lease and closes
 * once its last lease lapses.
 *
 * @param env - Database bindings for LISTEN and NOTIFY.
 * @param environments - The environments this cron service serves.
 * @param runInScope - The runner's way into an environment's cluster scope.
 * @param walletChanged - Called in this process for each change, so the cron service can wake
 *   the jobs that settle against that wallet early (a hint: the jobs read the chain themselves).
 * @param deps - The database and provider collaborators; the real ones unless a test passes its own.
 */
export function startWalletChainWatcher(
  env: DatabaseBindings & { DATABASE_LISTENER_URL?: string | null },
  environments: readonly SdpEnvironment[],
  runInScope: EnvironmentScopeRunner,
  walletChanged: (environment: SdpEnvironment, walletId: string) => void = () => {},
  deps: WalletChainWatcherDeps = defaultDeps(env)
): WalletChainWatcherHandle {
  const watches = new Map<SdpEnvironment, EnvironmentWatch>();
  const logger = getLogger();

  function publish(change: WalletChange): void {
    deps.notify(change).catch((error) => logger.warn({ error }, "wallet watch: notify failed"));
  }

  function publishWatching(watch: EnvironmentWatch, walletId: string, lease: Lease): void {
    publish({
      kind: "watching",
      environment: watch.environment,
      walletId,
      live:
        lease.accepted &&
        lease.discovered &&
        lease.scan === null &&
        watch.watcher.watching(walletId),
    });
  }

  /** Hand the wallet's targets to the socket; refused at the ceiling, retried on later sweeps. */
  function subscribeLease(watch: EnvironmentWatch, walletId: string, lease: Lease): void {
    lease.accepted = watch.watcher.watch(walletId, {
      accounts: [...lease.accounts],
      mentions: [lease.address],
    });
    if (!lease.accepted) logger.warn({ walletId }, "wallet watch: subscription ceiling reached");
    publishWatching(watch, walletId, lease);
  }

  /** List the wallet's token accounts (2 RPC reads) and watch them with the well-known ones. */
  function scan(watch: EnvironmentWatch, walletId: string, lease: Lease): Promise<void> {
    if (lease.scan) return lease.scan;
    lease.lastScanAt = Date.now();
    lease.scan = runInScope(watch.environment, async () => {
      const accounts = await deps.listTokenAccounts(lease.address);
      lease.accounts = new Set([lease.address, ...accounts]);
      lease.discovered = true;
    })
      .catch((error) => {
        // Keep watching what is known, report not live, and let the sweep list again.
        logger.warn({ error, walletId }, "wallet watch: token account scan failed");
        lease.discovered = false;
        if (lease.accounts.size === 0) lease.accounts = new Set([lease.address]);
      })
      .finally(() => {
        lease.scan = null;
        if (watch.leases.get(walletId) === lease) subscribeLease(watch, walletId, lease);
      });
    return lease.scan;
  }

  /** Re-list after a change, at most once per window; a change inside it queues one at its end. */
  function rescanSoon(watch: EnvironmentWatch, walletId: string, lease: Lease): void {
    const wait = lease.lastScanAt + RESCAN_MIN_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      void scan(watch, walletId, lease);
      return;
    }
    if (lease.trailingScan !== null) return;
    lease.trailingScan = setTimeout(() => {
      lease.trailingScan = null;
      if (watch.leases.get(walletId) === lease) void scan(watch, walletId, lease);
    }, wait);
    lease.trailingScan.unref();
  }

  function createWatch(environment: SdpEnvironment): EnvironmentWatch {
    const leases = new Map<string, Lease>();
    const watcher = runInScope(environment, () =>
      deps.createWatcher(
        {
          changed(walletId, slot) {
            publish({ kind: "changed", environment, walletId, slot: slot.toString() });
            walletChanged(environment, walletId);
            const lease = leases.get(walletId);
            // A change can be a new token account for a mint the watch does not cover yet.
            if (lease) rescanSoon(watch, walletId, lease);
          },
          watched(walletId) {
            const lease = leases.get(walletId);
            if (lease) publishWatching(watch, walletId, lease);
          },
          resynced(walletIds) {
            // The socket missed whatever happened while it was down, new token accounts and
            // payments included: refresh balances and wake settlement as for a change.
            for (const walletId of walletIds) {
              publish({ kind: "changed", environment, walletId, slot: "0" });
              walletChanged(environment, walletId);
              const lease = leases.get(walletId);
              if (lease) void scan(watch, walletId, lease);
            }
          },
          connected(provider, subscriptions) {
            logger.info({ environment, provider, subscriptions }, "wallet watch: socket open");
          },
          failed(error) {
            logger.warn({ environment, error }, "wallet watch: socket unavailable");
            for (const [walletId, lease] of leases) publishWatching(watch, walletId, lease);
          },
        },
        { maxSubscriptions: MAX_SUBSCRIPTIONS }
      )
    );
    const watch: EnvironmentWatch = { environment, watcher, leases };
    return watch;
  }

  /** The environment's watcher, opened on its first lease so an idle cron holds no socket. */
  function watchFor(environment: SdpEnvironment): EnvironmentWatch | null {
    if (!environments.includes(environment)) return null;
    const existing = watches.get(environment);
    if (existing) return existing;
    const created = createWatch(environment);
    watches.set(environment, created);
    return created;
  }

  function renew(lease: WalletWatchLease): void {
    const watch = watchFor(lease.environment);
    if (!watch) return;
    const existing = watch.leases.get(lease.walletId);
    if (existing && existing.address === lease.address) {
      existing.expiresAt = Date.now() + LEASE_TTL_MS;
      // A wallet refused at the ceiling tries again; space may have opened since.
      if (!existing.accepted && existing.scan === null) {
        subscribeLease(watch, lease.walletId, existing);
      } else {
        publishWatching(watch, lease.walletId, existing);
      }
      return;
    }
    const fresh: Lease = {
      address: lease.address,
      expiresAt: Date.now() + LEASE_TTL_MS,
      accounts: new Set(),
      accepted: false,
      lastScanAt: 0,
      discovered: false,
      scan: null,
      trailingScan: null,
    };
    watch.leases.set(lease.walletId, fresh);
    void scan(watch, lease.walletId, fresh);
  }

  /** Drop lapsed leases, retry unfinished ones, and close the socket when none are left. */
  function sweepWatch(watch: EnvironmentWatch, now: number): void {
    for (const [walletId, lease] of watch.leases) {
      if (lease.expiresAt > now) continue;
      watch.leases.delete(walletId);
      if (lease.trailingScan !== null) clearTimeout(lease.trailingScan);
      watch.watcher.unwatch(walletId);
    }
    for (const [walletId, lease] of watch.leases) {
      if (lease.scan !== null) continue;
      if (!lease.discovered) void scan(watch, walletId, lease);
      else if (!lease.accepted) subscribeLease(watch, walletId, lease);
    }
    // No page watches this environment: close its socket; the next lease opens it again.
    if (watch.leases.size === 0) {
      watch.watcher.close();
      watches.delete(watch.environment);
    }
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const watch of watches.values()) sweepWatch(watch, now);
  }, LEASE_SWEEP_MS);
  sweep.unref();

  const listener = deps.listen({
    received: renew,
    failed: (error) => logger.warn({ error }, "wallet watch: lease listener unavailable"),
  });

  return {
    async stop() {
      clearInterval(sweep);
      await listener.stop();
      for (const watch of watches.values()) {
        for (const lease of watch.leases.values()) {
          if (lease.trailingScan !== null) clearTimeout(lease.trailingScan);
        }
        watch.watcher.close();
      }
      watches.clear();
    },
  };
}
