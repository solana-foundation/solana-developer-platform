/**
 * Per-API-process fan-out of database hints to open dashboard streams.
 *
 * - Balance streams: one LISTEN session on `sdp_wallet_changed` serves every stream in the
 *   process, and one lease renewal per watched wallet per minute keeps the cron watcher
 *   subscribed, however many tabs watch it.
 * - Change streams (one per open dashboard tab): one LISTEN session on `sdp_changes` serves every
 *   tab in the process, keyed by project.
 *
 * Each session opens lazily on its first stream and is kept for the process's life.
 */

import type { SdpEnvironment } from "@sdp/types/api-keys";
import { CHANGES_CHANNEL, type ChangeHint, changeHintSchema } from "@/db/change-notifications";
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

type ChangeListener = (hint: ChangeHint) => void;

let changeHub: {
  listener: WalletChannelListener;
  projects: Map<string, Set<ChangeListener>>;
  /** Called when the LISTEN session (re)connects, so streams can tell pages to catch up. */
  reconnected: Set<() => void>;
} | null = null;

function openChangeHub(bindings: DatabaseBindings) {
  if (changeHub) return changeHub;
  const projects = new Map<string, Set<ChangeListener>>();
  const reconnected = new Set<() => void>();
  const listener = listenOnWalletChannel(bindings, CHANGES_CHANNEL, changeHintSchema, {
    received(hint) {
      for (const notify of projects.get(keyOf(hint.environment, hint.projectId)) ?? []) {
        notify(hint);
      }
    },
    connected() {
      for (const notify of reconnected) notify();
    },
    failed: (error) => getLogger().warn({ error }, "change stream: hint listener unavailable"),
  });
  changeHub = { listener, projects, reconnected };
  return changeHub;
}

/**
 * Receive the change hints of one project for the life of one stream.
 *
 * @param bindings - Database bindings for the process's LISTEN session.
 * @param project - The project the stream's caller was authorized for.
 * @param listener - Called with each hint for that project.
 * @param onReconnect - Called when the LISTEN session reconnects (hints may have been missed).
 * @returns Whether the hint listener is connected now, and the function that stops receiving.
 */
export function watchProjectChanges(
  bindings: DatabaseBindings,
  project: { environment: SdpEnvironment; projectId: string },
  listener: ChangeListener,
  onReconnect: () => void
): { listening: () => boolean; stop: () => void } {
  const open = openChangeHub(bindings);
  const key = keyOf(project.environment, project.projectId);
  let listeners = open.projects.get(key);
  if (!listeners) {
    listeners = new Set();
    open.projects.set(key, listeners);
  }
  listeners.add(listener);
  open.reconnected.add(onReconnect);
  return {
    listening: () => open.listener.connected(),
    stop() {
      open.reconnected.delete(onReconnect);
      const current = open.projects.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) open.projects.delete(key);
    },
  };
}
