/**
 * The cron service's wallet chain watcher: one provider websocket per environment, shared by
 * every page watching a wallet, so subscriptions never multiply with API instances or tabs.
 *
 * The API leases a wallet with `sdp_wallet_watch` while a balance stream is open; a lease lapses
 * `LEASE_TTL_MS` after its last renewal. Leases live only in memory: after a restart they return
 * with the next renewal. For each leased wallet the watcher subscribes to the wallet's address
 * (SOL), a `logsSubscribe` mentioning it (new token accounts), and every associated token
 * account it holds or a well-known mint would open. Each change becomes `sdp_wallet_changed`; a
 * resync after a reconnect sends one for every leased wallet, so no missed notification goes
 * unread. Observations only: nothing here signs, sends or writes a row.
 */

import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { type ClusterAccountWatcher, createClusterAccountWatcher } from "@sdp/rpc/subscriptions";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import type { Address } from "@solana/kit";
import type { DatabaseBindings } from "@/db/client";
import {
  listenOnWalletChannel,
  notifyWalletChannel,
  WALLET_CHANGED_CHANNEL,
  WALLET_WATCH_CHANNEL,
  type WalletChange,
  type WalletWatchLease,
  walletWatchLeaseSchema,
} from "@/db/wallet-watch-notifications";
import { readOwnerAssociatedTokenAccounts } from "@/routes/payments/token-accounts";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { getLogger } from "@/runtime/logger";

export const LEASE_TTL_MS = 180_000;
const LEASE_SWEEP_MS = 30_000;
/** A wallet's token accounts are re-listed at most this often, after a change. */
const RESCAN_MIN_INTERVAL_MS = 10_000;
/** Per-socket subscription ceiling, under every provider's published per-connection limit. */
const MAX_SUBSCRIPTIONS = 1_000;

interface Lease {
  address: string;
  expiresAt: number;
  accounts: Set<string>;
  lastScanAt: number;
  scan: Promise<void> | null;
}

interface EnvironmentWatch {
  environment: SdpEnvironment;
  watcher: ClusterAccountWatcher;
  leases: Map<string, Lease>;
  wasLive: boolean;
}

export interface WalletChainWatcherHandle {
  stop: () => Promise<void>;
}

export interface WalletChainWatcherCounters {
  leases: number;
  subscriptions: number;
  changes: number;
  rescans: number;
}

/** Process-wide counters, for the surfpool harness and logs. */
export const walletChainWatcherCounters: WalletChainWatcherCounters = {
  leases: 0,
  subscriptions: 0,
  changes: 0,
  rescans: 0,
};

async function wellKnownTokenAccounts(owner: string): Promise<string[]> {
  const cluster = currentClusterScope().cluster;
  const mints = Object.values(WELL_KNOWN_TOKENS).flatMap((token) => {
    const mint = (token.mints as Partial<Record<typeof cluster, { address: string }>>)[cluster];
    return mint && token.symbol !== "SOL"
      ? [{ mint: mint.address, program: token.tokenProgram }]
      : [];
  });
  return Promise.all(
    mints.map(({ mint, program }) =>
      deriveAssociatedTokenAddress(owner, mint, SPL_TOKEN_PROGRAMS[program])
    )
  );
}

/**
 * Start one watcher per environment inside its cluster scope, and the lease listener.
 *
 * @param env - Database bindings for LISTEN and NOTIFY.
 * @param environments - The environments this cron service serves.
 */
export function startWalletChainWatcher(
  env: DatabaseBindings & { DATABASE_LISTENER_URL?: string | null },
  environments: readonly SdpEnvironment[]
): WalletChainWatcherHandle {
  const watches = new Map<SdpEnvironment, EnvironmentWatch>();
  const logger = getLogger();

  function publish(change: WalletChange): void {
    notifyWalletChannel(env, WALLET_CHANGED_CHANNEL, change).catch((error) =>
      logger.warn({ error }, "wallet watch: notify failed")
    );
  }

  function updateCounters(): void {
    let leases = 0;
    let subscriptions = 0;
    for (const watch of watches.values()) {
      leases += watch.leases.size;
      subscriptions += watch.watcher.subscriptionCount();
    }
    walletChainWatcherCounters.leases = leases;
    walletChainWatcherCounters.subscriptions = subscriptions;
  }

  /** List the wallet's token accounts (2 RPC reads) and watch them with the well-known ones. */
  function scan(watch: EnvironmentWatch, walletId: string, lease: Lease): Promise<void> {
    if (lease.scan) return lease.scan;
    lease.lastScanAt = Date.now();
    walletChainWatcherCounters.rescans += 1;
    lease.scan = runInEnvironmentClusterScope(watch.environment, async () => {
      const [held, wellKnown] = await Promise.all([
        readOwnerAssociatedTokenAccounts(createClusterRpc(), lease.address as Address).then(
          (accounts) => accounts.map(({ tokenAccount }) => String(tokenAccount))
        ),
        wellKnownTokenAccounts(lease.address),
      ]);
      lease.accounts = new Set([lease.address, ...held, ...wellKnown]);
    })
      .catch((error) => {
        logger.warn({ error, walletId }, "wallet watch: token account scan failed");
        if (lease.accounts.size === 0) lease.accounts = new Set([lease.address]);
      })
      .finally(() => {
        lease.scan = null;
        if (watch.leases.get(walletId) !== lease) return;
        const accepted = watch.watcher.watch(walletId, {
          accounts: [...lease.accounts],
          mentions: [lease.address],
        });
        updateCounters();
        publish({
          kind: "watching",
          environment: watch.environment,
          walletId,
          live: accepted && watch.watcher.live(),
        });
      });
    return lease.scan;
  }

  /** The environment's watcher, opened on its first lease so an idle cron holds no socket. */
  function watchFor(environment: SdpEnvironment): EnvironmentWatch | null {
    if (!environments.includes(environment)) return null;
    const existing = watches.get(environment);
    if (existing) return existing;
    const leases = new Map<string, Lease>();
    const watch: EnvironmentWatch = {
      environment,
      leases,
      wasLive: false,
      // Assigned inside the environment's cluster scope just below.
      watcher: undefined as unknown as ClusterAccountWatcher,
    };
    watches.set(environment, watch);
    void runInEnvironmentClusterScope(environment, async () => {
      watch.watcher = createClusterAccountWatcher(
        {
          changed(walletId, slot) {
            walletChainWatcherCounters.changes += 1;
            publish({ kind: "changed", environment, walletId, slot: slot.toString() });
            const lease = leases.get(walletId);
            // A change can be a new token account: re-list them, at most every 10 s.
            if (lease && Date.now() - lease.lastScanAt >= RESCAN_MIN_INTERVAL_MS)
              void scan(watch, walletId, lease);
          },
          resynced(walletIds) {
            watch.wasLive = true;
            for (const walletId of walletIds) {
              publish({ kind: "watching", environment, walletId, live: true });
              publish({ kind: "changed", environment, walletId, slot: "0" });
            }
          },
          connected(provider, subscriptions) {
            logger.info({ environment, provider, subscriptions }, "wallet watch: socket open");
          },
          failed(error) {
            logger.warn({ environment, error }, "wallet watch: socket unavailable");
            if (!watch.wasLive) return;
            watch.wasLive = false;
            for (const walletId of leases.keys())
              publish({ kind: "watching", environment, walletId, live: false });
          },
        },
        { maxSubscriptions: MAX_SUBSCRIPTIONS }
      );
    });
    return watch;
  }

  function renew(lease: WalletWatchLease): void {
    const watch = watchFor(lease.environment);
    if (!watch) return;
    const existing = watch.leases.get(lease.walletId);
    if (existing && existing.address === lease.address) {
      existing.expiresAt = Date.now() + LEASE_TTL_MS;
      publish({
        kind: "watching",
        environment: lease.environment,
        walletId: lease.walletId,
        live: watch.watcher.live() && existing.scan === null,
      });
      return;
    }
    const fresh: Lease = {
      address: lease.address,
      expiresAt: Date.now() + LEASE_TTL_MS,
      accounts: new Set(),
      lastScanAt: 0,
      scan: null,
    };
    watch.leases.set(lease.walletId, fresh);
    void scan(watch, lease.walletId, fresh);
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const watch of watches.values()) {
      for (const [walletId, lease] of watch.leases) {
        if (lease.expiresAt > now) continue;
        watch.leases.delete(walletId);
        watch.watcher.unwatch(walletId);
      }
    }
    updateCounters();
  }, LEASE_SWEEP_MS);
  sweep.unref();

  const listener = listenOnWalletChannel(env, WALLET_WATCH_CHANNEL, walletWatchLeaseSchema, {
    received: renew,
    failed: (error) => logger.warn({ error }, "wallet watch: lease listener unavailable"),
  });

  return {
    async stop() {
      clearInterval(sweep);
      await listener.stop();
      for (const watch of watches.values()) watch.watcher.close();
      watches.clear();
    },
  };
}
