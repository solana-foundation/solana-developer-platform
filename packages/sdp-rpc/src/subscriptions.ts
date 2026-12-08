/**
 * Account-change hints over a cluster's managed pool websockets.
 *
 * One socket per watcher, opened against the first subscription endpoint in the pool's failover
 * order that proves its genesis and accepts the connection. Observations only: a notification
 * says an account changed at a slot, and the caller re-reads through `createClusterRpc()`.
 * Subscriptions do not survive a reconnect on any provider, so every (re)connect re-sends each
 * one and calls `resynced`, letting the caller re-read whatever the socket missed. The endpoint
 * URLs carry provider keys and never leave this package.
 */

import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  proveSubscriptionEndpoint,
  type SubscriptionEndpoint,
  subscriptionEndpoints,
} from "./factory";
import { currentClusterScope } from "./scope";

/** What one watch key observes: accounts by `accountSubscribe`, addresses by `logsSubscribe`. */
export interface AccountWatchTargets {
  /** Accounts whose data or lamports changing is a hint (token accounts, the wallet itself). */
  accounts: readonly string[];
  /** Addresses any transaction mentioning is a hint (new token accounts, SOL moves). */
  mentions?: readonly string[];
}

export interface AccountWatchHandlers {
  /** A target of `key` changed at `slot` (confirmed). Debounced per key by `debounceMs`. */
  changed: (key: string, slot: bigint) => void;
  /** The socket (re)connected and every watch is subscribed again; re-read every key. */
  resynced: (keys: readonly string[]) => void;
  /** The socket opened on `provider` (a provider name, never a URL). */
  connected?: (provider: string, subscriptions: number) => void;
  /** The socket could not connect or dropped; the watcher retries on its own. */
  failed: (cause: unknown) => void;
}

/** How the watcher reaches endpoints; tests pass their own, production takes the default. */
export interface AccountWatchConnector {
  endpoints: (cluster: SolanaCluster) => SubscriptionEndpoint[];
  prove: (cluster: SolanaCluster, endpoint: SubscriptionEndpoint) => Promise<void>;
  open: (url: string) => WebSocket;
}

const DEFAULT_CONNECTOR: AccountWatchConnector = {
  endpoints: subscriptionEndpoints,
  prove: proveSubscriptionEndpoint,
  open: (url) => new WebSocket(url),
};

export interface AccountWatcherOptions {
  /** Endpoint discovery, genesis proof and socket factory; the managed pool by default. */
  connector?: AccountWatchConnector;
  /** Ceiling on live subscriptions; `watch` refuses a key that would pass it. */
  maxSubscriptions?: number;
  /** Notifications for one key within this window collapse into one `changed`. */
  debounceMs?: number;
  /** Interval for the keep-alive frame some providers need to keep an idle socket open. */
  keepAliveMs?: number;
}

export interface ClusterAccountWatcher {
  /**
   * Watch `targets` under `key`, replacing what `key` watched before.
   *
   * @returns `false` when the subscription ceiling would be passed; nothing changes then.
   */
  watch: (key: string, targets: AccountWatchTargets) => boolean;
  unwatch: (key: string) => void;
  /** Whether the socket is open and subscribed. */
  live: () => boolean;
  /** Live subscriptions, for telemetry and the ceiling. */
  subscriptionCount: () => number;
  close: () => void;
}

type SubscriptionMethod = "accountSubscribe" | "logsSubscribe";

interface Subscription {
  method: SubscriptionMethod;
  address: string;
  keys: Set<string>;
  /** The id the socket gave it; null until confirmed on the current socket. */
  id: number | null;
}

const DEFAULT_MAX_SUBSCRIPTIONS = 1_000;
const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_KEEP_ALIVE_MS = 30_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;

const UNSUBSCRIBE: Record<SubscriptionMethod, string> = {
  accountSubscribe: "accountUnsubscribe",
  logsSubscribe: "logsUnsubscribe",
};

function subscriptionParams(method: SubscriptionMethod, address: string): unknown[] {
  return method === "accountSubscribe"
    ? [address, { commitment: "confirmed", encoding: "base64" }]
    : [{ mentions: [address] }, { commitment: "confirmed" }];
}

function notificationSlot(message: unknown): bigint | null {
  const slot = (message as { params?: { result?: { context?: { slot?: unknown } } } }).params
    ?.result?.context?.slot;
  return typeof slot === "number" ? BigInt(slot) : null;
}

/**
 * Open an account watcher on the open cluster scope's subscription endpoints. Call inside the
 * scope (the cron watcher's environment scope); reconnects re-enter it.
 *
 * @param handlers - Change, resync and failure callbacks; they must not throw.
 * @param options - Ceiling, debounce and keep-alive.
 * @returns The watcher; it connects in the background and retries until closed.
 */
export function createClusterAccountWatcher(
  handlers: AccountWatchHandlers,
  options: AccountWatcherOptions = {}
): ClusterAccountWatcher {
  const cluster: SolanaCluster = currentClusterScope().cluster;
  const maxSubscriptions = options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
  const connector = options.connector ?? DEFAULT_CONNECTOR;

  /** Subscriptions by `${method} ${address}`, shared by every key that names the target. */
  const subscriptions = new Map<string, Subscription>();
  const targetsByKey = new Map<string, Set<string>>();
  const subscriptionById = new Map<number, Subscription>();
  /** Request ids awaiting a subscription id, to the subscription they confirm. */
  const pending = new Map<number, Subscription>();
  const debounces = new Map<string, { timer: ReturnType<typeof setTimeout>; slot: bigint }>();

  let socket: WebSocket | null = null;
  let open = false;
  let closed = false;
  let nextRequestId = 1;
  let endpointIndex = 0;
  let reconnectDelay = 1_000;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepAlive: ReturnType<typeof setInterval> | null = null;

  function send(method: string, params: unknown[]): number {
    const id = nextRequestId++;
    socket?.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  }

  function subscribe(subscription: Subscription): void {
    if (!open) return;
    const id = send(
      subscription.method,
      subscriptionParams(subscription.method, subscription.address)
    );
    pending.set(id, subscription);
  }

  function unsubscribe(subscription: Subscription): void {
    if (subscription.id === null) return;
    subscriptionById.delete(subscription.id);
    if (open) send(UNSUBSCRIBE[subscription.method], [subscription.id]);
    subscription.id = null;
  }

  function notify(subscription: Subscription, slot: bigint): void {
    for (const key of subscription.keys) {
      const waiting = debounces.get(key);
      if (waiting) {
        if (slot > waiting.slot) waiting.slot = slot;
        continue;
      }
      const entry = {
        slot,
        timer: setTimeout(() => {
          debounces.delete(key);
          handlers.changed(key, entry.slot);
        }, debounceMs),
      };
      entry.timer.unref?.();
      debounces.set(key, entry);
    }
  }

  function onMessage(raw: unknown): void {
    let message: {
      id?: unknown;
      result?: unknown;
      error?: unknown;
      method?: unknown;
      params?: { subscription?: unknown };
    };
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const subscription = pending.get(message.id);
      if (!subscription) return;
      pending.delete(message.id);
      if (typeof message.result === "number") {
        // A target dropped while its subscribe was in flight is unsubscribed on arrival.
        if (subscriptions.get(`${subscription.method} ${subscription.address}`) !== subscription) {
          if (open) send(UNSUBSCRIBE[subscription.method], [message.result]);
          return;
        }
        subscription.id = message.result;
        subscriptionById.set(message.result, subscription);
      } else {
        handlers.failed(new Error(`${subscription.method} refused`));
      }
      return;
    }
    if (typeof message.method === "string" && message.method.endsWith("Notification")) {
      const id = message.params?.subscription;
      const subscription = typeof id === "number" ? subscriptionById.get(id) : undefined;
      const slot = notificationSlot(message);
      if (subscription && slot !== null) notify(subscription, slot);
    }
  }

  function dropSocket(cause: unknown): void {
    const was = socket;
    socket = null;
    open = false;
    pending.clear();
    subscriptionById.clear();
    for (const subscription of subscriptions.values()) subscription.id = null;
    if (keepAlive !== null) clearInterval(keepAlive);
    keepAlive = null;
    try {
      was?.close();
    } catch {
      // Already closed.
    }
    if (closed) return;
    handlers.failed(cause);
    endpointIndex += 1;
    if (reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // Timers keep the async context they were set in, so the cluster scope is still open.
      void connect();
    }, reconnectDelay);
    reconnectTimer.unref?.();
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
  }

  async function connect(): Promise<void> {
    if (closed) return;
    let endpoints: SubscriptionEndpoint[];
    try {
      endpoints = connector.endpoints(cluster);
    } catch (cause) {
      dropSocket(cause);
      return;
    }
    if (endpoints.length === 0) {
      dropSocket(new Error(`No ${cluster} endpoint serves websocket subscriptions`));
      return;
    }
    const endpoint = endpoints[endpointIndex % endpoints.length] as SubscriptionEndpoint;
    try {
      await connector.prove(cluster, endpoint);
    } catch (cause) {
      dropSocket(cause);
      return;
    }
    if (closed) return;
    const next = connector.open(endpoint.wsUrl);
    socket = next;
    const connectDeadline = setTimeout(() => {
      if (socket === next && !open) dropSocket(new Error("Websocket connect timed out"));
    }, CONNECT_TIMEOUT_MS);
    connectDeadline.unref?.();
    next.addEventListener("open", () => {
      clearTimeout(connectDeadline);
      if (socket !== next) return;
      open = true;
      reconnectDelay = 1_000;
      handlers.connected?.(endpoint.provider, subscriptions.size);
      for (const subscription of subscriptions.values()) subscribe(subscription);
      keepAlive = setInterval(() => {
        // Solana pubsub has no ping method; a cheap request keeps idle-timeout providers open.
        if (open) send("slotUnsubscribe", [0]);
      }, keepAliveMs);
      keepAlive.unref?.();
      handlers.resynced([...targetsByKey.keys()]);
    });
    next.addEventListener("message", (event) => {
      if (socket === next) onMessage(event.data);
    });
    next.addEventListener("close", () => {
      clearTimeout(connectDeadline);
      if (socket === next) dropSocket(new Error(`${endpoint.provider} websocket closed`));
    });
    next.addEventListener("error", () => {
      clearTimeout(connectDeadline);
      if (socket === next) dropSocket(new Error(`${endpoint.provider} websocket failed`));
    });
  }

  function release(key: string, subscriptionKey: string): void {
    const subscription = subscriptions.get(subscriptionKey);
    if (!subscription) return;
    subscription.keys.delete(key);
    if (subscription.keys.size > 0) return;
    subscriptions.delete(subscriptionKey);
    unsubscribe(subscription);
  }

  void connect();

  return {
    watch(key, targets) {
      const wanted = new Set<string>([
        ...targets.accounts.map((address) => `accountSubscribe ${address}`),
        ...(targets.mentions ?? []).map((address) => `logsSubscribe ${address}`),
      ]);
      const had = targetsByKey.get(key) ?? new Set<string>();
      const added = [...wanted].filter((target) => !had.has(target) && !subscriptions.has(target));
      if (subscriptions.size + added.length > maxSubscriptions) return false;
      for (const target of had) if (!wanted.has(target)) release(key, target);
      for (const target of wanted) {
        const existing = subscriptions.get(target);
        if (existing) {
          existing.keys.add(key);
          continue;
        }
        const [method, address] = target.split(" ") as [SubscriptionMethod, string];
        const subscription: Subscription = { method, address, keys: new Set([key]), id: null };
        subscriptions.set(target, subscription);
        subscribe(subscription);
      }
      targetsByKey.set(key, wanted);
      return true;
    },
    unwatch(key) {
      for (const target of targetsByKey.get(key) ?? []) release(key, target);
      targetsByKey.delete(key);
      const waiting = debounces.get(key);
      if (waiting) clearTimeout(waiting.timer);
      debounces.delete(key);
    },
    live: () => open,
    subscriptionCount: () => subscriptions.size,
    close() {
      closed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      for (const { timer } of debounces.values()) clearTimeout(timer);
      debounces.clear();
      dropSocket(new Error("closed"));
    },
  };
}
