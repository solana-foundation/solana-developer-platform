/**
 * Per-API-process fan-out of chain watcher hints to open balance streams.
 *
 * One LISTEN session on `sdp_wallet_changed` serves every stream in the process, and one lease
 * renewal per watched wallet per minute keeps the cron watcher subscribed, however many tabs
 * watch it. Opened lazily on the first stream and kept for the process's life.
 */

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { DatabaseBindings } from "@/db/client";
import {
  listenOnWalletChannel,
  notifyWalletChannel,
  WALLET_CHANGED_CHANNEL,
  WALLET_WATCH_CHANNEL,
  type WalletChange,
  type WalletChannelListener,
  walletChangeSchema,
} from "@/db/wallet-watch-notifications";
import { getLogger } from "@/runtime/logger";

/** Renewal cadence; the watcher's lease lasts three times as long. */
const LEASE_RENEW_MS = 60_000;

export interface WatchedWallet {
  environment: SdpEnvironment;
  walletId: string;
  address: string;
}

type Listener = (change: WalletChange) => void;

interface Entry {
  wallet: WatchedWallet;
  listeners: Set<Listener>;
}

let hub: {
  bindings: DatabaseBindings;
  listener: WalletChannelListener;
  entries: Map<string, Entry>;
  renewTimer: ReturnType<typeof setInterval>;
} | null = null;

function keyOf(environment: SdpEnvironment, walletId: string): string {
  return `${environment} ${walletId}`;
}

function lease(bindings: DatabaseBindings, wallet: WatchedWallet): void {
  notifyWalletChannel(bindings, WALLET_WATCH_CHANNEL, wallet).catch((error) =>
    getLogger().warn({ error, walletId: wallet.walletId }, "wallet watch: lease notify failed")
  );
}

function openHub(bindings: DatabaseBindings) {
  if (hub) return hub;
  const entries = new Map<string, Entry>();
  const listener = listenOnWalletChannel(bindings, WALLET_CHANGED_CHANNEL, walletChangeSchema, {
    received(change) {
      const entry = entries.get(keyOf(change.environment, change.walletId));
      if (!entry) return;
      for (const notify of entry.listeners) notify(change);
    },
    connected() {
      // A fresh LISTEN session may have missed changes and watching notices. Each open stream
      // re-reads its wallet (slot 0: any slot), and the re-lease makes the watcher answer again.
      for (const entry of entries.values()) {
        const { environment, walletId } = entry.wallet;
        for (const notify of entry.listeners) {
          notify({ kind: "changed", environment, walletId, slot: "0" });
        }
        lease(bindings, entry.wallet);
      }
    },
    failed: (error) => getLogger().warn({ error }, "wallet watch: change listener unavailable"),
  });
  const renewTimer = setInterval(() => {
    for (const entry of entries.values()) lease(bindings, entry.wallet);
  }, LEASE_RENEW_MS);
  renewTimer.unref();
  hub = { bindings, listener, entries, renewTimer };
  return hub;
}

/**
 * Watch `wallet` for the life of one stream.
 *
 * @returns Whether the hint listener is connected now, and the function that stops watching.
 */
export function watchWallet(
  bindings: DatabaseBindings,
  wallet: WatchedWallet,
  listener: Listener
): { listening: () => boolean; stop: () => void } {
  const open = openHub(bindings);
  const key = keyOf(wallet.environment, wallet.walletId);
  let entry = open.entries.get(key);
  if (!entry) {
    entry = { wallet, listeners: new Set() };
    open.entries.set(key, entry);
  }
  entry.listeners.add(listener);
  // Every new stream leases at once, so the watcher answers `watching` for it.
  lease(bindings, wallet);
  return {
    listening: () => open.listener.connected(),
    stop() {
      const current = open.entries.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) open.entries.delete(key);
    },
  };
}

/** Streams open in this process, for the harness. */
export function watchedWalletCount(): number {
  return hub?.entries.size ?? 0;
}
