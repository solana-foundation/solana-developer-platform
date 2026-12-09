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
import { z } from "zod";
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
  /** Every subscription of `key` is confirmed on the open socket: its changes now arrive. */
  watched?: (key: string) => void;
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
  /** Whether the socket is open. */
  live: () => boolean;
  /** Whether every subscription `key` asked for is confirmed on the open socket. */
  watching: (key: string) => boolean;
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
  /** Refusals since it was last confirmed; past `MAX_SUBSCRIBE_RETRIES` the socket is replaced. */
  refusals: number;
}

const DEFAULT_MAX_SUBSCRIPTIONS = 1_000;
const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_KEEP_ALIVE_MS = 30_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** A refused subscribe is re-sent after 1 s, 2 s, then 4 s; then the watcher moves endpoints. */
const MAX_SUBSCRIBE_RETRIES = 3;

/** A reply to one of our requests: a subscription id, or an error. */
const replySchema = z.object({ id: z.number(), result: z.unknown().optional() });
/** An `accountNotification` or `logsNotification`: which subscription, at which slot. */
const notificationSchema = z.object({
  method: z.string().endsWith("Notification"),
  params: z.object({
    subscription: z.number(),
    result: z.object({ context: z.object({ slot: z.number().int().nonnegative() }) }),
  }),
});

const UNSUBSCRIBE = {
  accountSubscribe: "accountUnsubscribe",
  logsSubscribe: "logsUnsubscribe",
} as const satisfies Record<SubscriptionMethod, string>;

function subscriptionParams(method: SubscriptionMethod, address: string): unknown[] {
  return method === "accountSubscribe"
    ? [address, { commitment: "confirmed", encoding: "base64" }]
    : [{ mentions: [address] }, { commitment: "confirmed" }];
}

/** A socket frame as JSON, or undefined when it is not JSON. */
function parseFrame(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return undefined;
  }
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

  /** Whether `key` watches at least one target and every one is confirmed on the open socket. */
  function keyConfirmed(key: string): boolean {
    const targets = targetsByKey.get(key);
    if (!open || !targets || targets.size === 0) return false;
    for (const target of targets) {
      if (subscriptions.get(target)?.id == null) return false;
    }
    return true;
  }

  function confirm(subscription: Subscription, id: number): void {
    // A target dropped while its subscribe was in flight is unsubscribed on arrival.
    if (subscriptions.get(`${subscription.method} ${subscription.address}`) !== subscription) {
      if (open) send(UNSUBSCRIBE[subscription.method], [id]);
      return;
    }
    subscription.id = id;
    subscription.refusals = 0;
    subscriptionById.set(id, subscription);
    for (const key of subscription.keys) if (keyConfirmed(key)) handlers.watched?.(key);
  }

  function refused(subscription: Subscription): void {
    subscription.refusals += 1;
    handlers.failed(new Error(`${subscription.method} refused`));
    if (subscription.refusals > MAX_SUBSCRIBE_RETRIES) {
      // This endpoint will not take it: move to the next one, which re-sends every subscription.
      subscription.refusals = 0;
      dropSocket(new Error(`${subscription.method} refused ${MAX_SUBSCRIBE_RETRIES + 1} times`));
      return;
    }
    const retry = setTimeout(
      () => {
        const current = subscriptions.get(`${subscription.method} ${subscription.address}`);
        if (current === subscription && subscription.id === null) subscribe(subscription);
      },
      1_000 * 2 ** (subscription.refusals - 1)
    );
    retry.unref?.();
  }

  function onMessage(raw: unknown): void {
    const frame = parseFrame(raw);
    const reply = replySchema.safeParse(frame);
    if (reply.success) {
      const subscription = pending.get(reply.data.id);
      if (!subscription) return;
      pending.delete(reply.data.id);
      const id = reply.data.result;
      if (typeof id === "number") confirm(subscription, id);
      else refused(subscription);
      return;
    }
    const notification = notificationSchema.safeParse(frame);
    if (!notification.success) return;
    const subscription = subscriptionById.get(notification.data.params.subscription);
    if (subscription) notify(subscription, BigInt(notification.data.params.result.context.slot));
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
    const endpoint = endpoints[endpointIndex % endpoints.length];
    if (endpoint === undefined) return;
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
      const wanted = new Map<string, { method: SubscriptionMethod; address: string }>();
      for (const address of targets.accounts) {
        wanted.set(`accountSubscribe ${address}`, { method: "accountSubscribe", address });
      }
      for (const address of targets.mentions ?? []) {
        wanted.set(`logsSubscribe ${address}`, { method: "logsSubscribe", address });
      }
      const had = targetsByKey.get(key) ?? new Set<string>();
      const added = [...wanted.keys()].filter(
        (target) => !had.has(target) && !subscriptions.has(target)
      );
      if (subscriptions.size + added.length > maxSubscriptions) return false;
      for (const target of had) if (!wanted.has(target)) release(key, target);
      for (const [target, { method, address }] of wanted) {
        const existing = subscriptions.get(target);
        if (existing) {
          existing.keys.add(key);
          continue;
        }
        const subscription: Subscription = {
          method,
          address,
          keys: new Set([key]),
          id: null,
          refusals: 0,
        };
        subscriptions.set(target, subscription);
        subscribe(subscription);
      }
      targetsByKey.set(key, new Set(wanted.keys()));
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
    watching: keyConfirmed,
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
