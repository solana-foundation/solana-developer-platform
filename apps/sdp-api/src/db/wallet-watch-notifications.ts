import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import { Client } from "pg";
import { z } from "zod";
import type { CHANGES_CHANNEL } from "./change-notifications";
import { type DatabaseBindings, getConnectionString, getDb } from "./client";

/**
 * Wallet watch hints between the API and the cron service's chain watcher. Like the operation
 * wake channel, a notification is a hint only: it never carries balances, tenant identity or
 * permission. The API resolves and authorizes the wallet before it asks for a watch, and re-reads
 * balances itself on every `changed`; the watcher only subscribes to the address it is handed.
 */
export const WALLET_WATCH_CHANNEL = "sdp_wallet_watch";
export const WALLET_CHANGED_CHANNEL = "sdp_wallet_changed";
/** API → worker: a read wants these wallets' deposits and they are due (ADR 0015). */
export const DEPOSIT_SYNC_WANTED_CHANNEL = "sdp_deposit_sync_wanted";

export const depositSyncWantedSchema = z.object({
  environment: z.enum(SDP_ENVIRONMENTS),
  walletIds: z.array(z.string().min(1).max(128)).max(200),
});
export type DepositSyncWanted = z.infer<typeof depositSyncWantedSchema>;

/** API → watcher: keep watching this wallet for another lease period. */
export const walletWatchLeaseSchema = z.object({
  environment: z.enum(SDP_ENVIRONMENTS),
  walletId: z.string().min(1).max(128),
  address: z.string().min(32).max(44),
});
export type WalletWatchLease = z.infer<typeof walletWatchLeaseSchema>;

/**
 * Watcher → API. `changed`: a watched account moved at `slot` (0 after a resync, when the
 * socket may have missed changes). `watching`: whether the watcher holds a live subscription for
 * the wallet, so the stream can tell the page to poll when it does not.
 */
export const walletChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("changed"),
    environment: z.enum(SDP_ENVIRONMENTS),
    walletId: z.string().min(1).max(128),
    slot: z.string().regex(/^\d+$/),
  }),
  z.object({
    kind: z.literal("watching"),
    environment: z.enum(SDP_ENVIRONMENTS),
    walletId: z.string().min(1).max(128),
    live: z.boolean(),
  }),
]);
export type WalletChange = z.infer<typeof walletChangeSchema>;

/** NOTIFY payloads are capped at 8000 bytes; these are a few hundred. */
export async function notifyWalletChannel(
  bindings: DatabaseBindings,
  channel: typeof WALLET_WATCH_CHANNEL | typeof WALLET_CHANGED_CHANNEL,
  payload: WalletWatchLease | WalletChange
): Promise<void> {
  await getDb(bindings).execute("SELECT pg_notify(?, ?)", [channel, JSON.stringify(payload)]);
}

export interface WalletChannelListener {
  /** Whether the LISTEN session is connected. */
  connected: () => boolean;
  stop: () => Promise<void>;
}

/**
 * One dedicated LISTEN session on `channel` (a wallet channel, or `sdp_changes`), reconnecting
 * with backoff. Payloads that fail
 * `schema` are dropped: anyone with database access can NOTIFY, and a hint is never trusted for
 * more than the wallet id the receiver already authorized.
 */
export function listenOnWalletChannel<T>(
  bindings: DatabaseBindings & { DATABASE_LISTENER_URL?: string | null },
  channel:
    | typeof WALLET_WATCH_CHANNEL
    | typeof WALLET_CHANGED_CHANNEL
    | typeof DEPOSIT_SYNC_WANTED_CHANNEL
    | typeof CHANGES_CHANNEL,
  schema: z.ZodType<T>,
  handlers: {
    received: (payload: T) => void;
    connected?: () => void;
    failed: (cause: unknown) => void;
  }
): WalletChannelListener {
  let stopped = false;
  let current: Client | null = null;
  let isConnected = false;
  let reconnectDelay = 1_000;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function retry(cause: unknown): void {
    isConnected = false;
    if (stopped) return;
    handlers.failed(cause);
    if (reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, reconnectDelay);
    reconnectTimer.unref();
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const client = new Client({
      connectionString: bindings.DATABASE_LISTENER_URL?.trim() || getConnectionString(bindings),
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
      application_name: `sdp-${channel.replaceAll("_", "-")}`,
    });
    current = client;
    const drop = (cause: unknown) => {
      if (current !== client) return;
      current = null;
      client.end().catch(() => {});
      retry(cause);
    };
    client.on("error", drop);
    client.on("end", () => drop(new Error(`${channel} session ended`)));
    client.on("notification", (notification) => {
      if (stopped || current !== client || notification.channel !== channel) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(notification.payload ?? "");
      } catch {
        return;
      }
      const result = schema.safeParse(parsed);
      if (result.success) handlers.received(result.data);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${channel}`);
      if (stopped || current !== client) return;
      isConnected = true;
      reconnectDelay = 1_000;
      handlers.connected?.();
    } catch (cause) {
      drop(cause);
    }
  }

  void connect();

  return {
    connected: () => isConnected,
    async stop() {
      stopped = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      const client = current;
      current = null;
      isConnected = false;
      await client?.end().catch(() => {});
    },
  };
}
