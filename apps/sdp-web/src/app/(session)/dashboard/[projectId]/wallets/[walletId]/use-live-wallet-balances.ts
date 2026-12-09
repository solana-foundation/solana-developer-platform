"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { useEffect, useState } from "react";
import { useSWRConfig } from "swr";
import { z } from "zod";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import {
  BALANCE_REFRESH_INTERVAL_MS,
  fetchWalletBalance,
} from "@/app/(session)/dashboard/[projectId]/wallets/wallet-balances.data";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import type { WalletBalancesResult } from "./wallet-detail.shared";

/**
 * `live`: the API pushes each change as the chain watcher sees it. `polling`: no watcher holds
 * the wallet (or the stream is down), so the page re-reads every 30 s, the overview's cadence.
 */
export type LiveBalanceState = "connecting" | "live" | "polling";

const MAX_RECONNECT_DELAY_MS = 30_000;

/** A promise `use()` reads without suspending: React honours a thenable's `status` field. */
function fulfilled(value: WalletBalancesResult): Promise<WalletBalancesResult> {
  return Object.assign(Promise.resolve(value), { status: "fulfilled", value });
}

/** One SSE block (`event:` and `data:` lines) as `{ event, data }`, or null without data. */
function parseServerSentEvent(block: string): { event: string; data: string } | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  return data.length > 0 ? { event, data: data.join("\n") } : null;
}

/** Split an SSE byte stream into `{ event, data }` messages. */
async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const message = parseServerSentEvent(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      if (message) yield message;
      boundary = buffer.indexOf("\n\n");
    }
  }
}

const statusMessageSchema = z.object({ live: z.boolean() });
/** The fields the page reads; the API sends the balances route's full shape. */
const balancesMessageSchema = z.object({
  balances: z.array(
    z
      .object({
        token: z.string(),
        mint: z.string(),
        amount: z.string(),
        uiAmount: z.string(),
        decimals: z.number(),
        usdPrice: z.number().optional(),
        usdValue: z.number().optional(),
      })
      .loose()
  ),
});

/** `data` parsed and checked against `schema`, or null when it is not JSON or not that shape. */
function parseMessage<T>(data: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Hand each stream message to its handler: `status` sets liveness, `balances` the figures. */
async function consumeBalanceStream(
  body: ReadableStream<Uint8Array>,
  handlers: {
    status: (live: boolean) => void;
    balances: (balances: CustodyWalletTokenBalance[]) => void;
  }
): Promise<void> {
  for await (const message of readServerSentEvents(body)) {
    if (message.event === "status") {
      const status = parseMessage(message.data, statusMessageSchema);
      if (status) handlers.status(status.live);
    } else if (message.event === "balances") {
      const update = parseMessage(message.data, balancesMessageSchema);
      if (update) handlers.balances(update.balances);
    }
  }
}

/**
 * Keep one wallet's balances coming: the API's push stream while the tab is visible,
 * reconnecting when it ends, and a 30 s re-read whenever the stream is not live.
 *
 * @param walletId - The wallet to watch.
 * @param handlers - `balances` receives each read; `live` reports whether pushes are flowing.
 * @returns A stop function that aborts the stream and clears every timer and listener.
 */
export function watchWalletBalances(
  walletId: string,
  handlers: {
    balances: (balances: CustodyWalletTokenBalance[]) => void;
    live: (live: boolean) => void;
    /** A poll read failed (true) or a read landed after one did (false); polling keeps going. */
    refreshFailed: (failed: boolean) => void;
  }
): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  /** Every pending timer (poll, reconnect), so `stop` clears them all. */
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let polling = false;
  let reconnectDelay = 1_000;
  let live = false;
  /** Bumped by each pushed read, so a poll that was in flight when one landed is dropped. */
  let pushes = 0;

  const later = (delay: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, delay);
    timers.add(timer);
  };

  const schedulePoll = () => {
    if (polling || stopped) return;
    polling = true;
    later(BALANCE_REFRESH_INTERVAL_MS, async () => {
      polling = false;
      if (stopped || live) return;
      if (document.visibilityState === "visible") {
        const pushesBefore = pushes;
        const superseded = () => stopped || live || pushes !== pushesBefore;
        await fetchWalletBalance(walletId).then(
          (balances) => {
            if (superseded()) return;
            handlers.refreshFailed(false);
            handlers.balances(balances);
          },
          () => {
            if (!superseded()) handlers.refreshFailed(true);
          }
        );
      }
      schedulePoll();
    });
  };

  const setLive = (next: boolean) => {
    live = next;
    handlers.live(next);
    if (!next) schedulePoll();
  };

  const connect = async () => {
    // One stream at a time: a reconnect timer and a tab coming back can both call this.
    if (stopped || controller !== null || document.visibilityState !== "visible") return;
    const own = new AbortController();
    controller = own;
    try {
      const response = await dashboardRequest(
        `/api/dashboard/wallets/${encodeURIComponent(walletId)}/balance-stream`,
        { method: "GET", cache: "no-store", signal: own.signal }
      );
      if (!response.ok || response.body === null) {
        // A refused stream (no access, module off) will not start working on retry; a 429 is the
        // stream quota and backs off like a server error.
        setLive(false);
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          if (controller === own) controller = null;
          return;
        }
        throw new Error(`balance stream ${response.status}`);
      }
      reconnectDelay = 1_000;
      await consumeBalanceStream(response.body, {
        status: setLive,
        balances: (balances) => {
          pushes += 1;
          handlers.refreshFailed(false);
          handlers.balances(balances);
        },
      });
      // A stream that ended is no longer pushing: poll until the next one says it is live.
      if (!stopped) setLive(false);
    } catch {
      if (stopped) return;
      setLive(false);
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    }
    if (controller === own) controller = null;
    // The API ends each stream every few minutes; reconnect, and its first read catches up.
    if (!stopped) later(reconnectDelay, () => void connect());
  };

  const disconnect = () => {
    controller?.abort();
    controller = null;
  };

  const onVisibility = () => {
    if (document.visibilityState === "visible") void connect();
    if (document.visibilityState === "hidden") disconnect();
  };

  // Poll from the start: a stream that never connects or never says live must not leave the
  // page on its first read. The poll stands down once a stream reports live.
  schedulePoll();
  void connect();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    disconnect();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

/**
 * The wallet page's balances, kept current: the server's read first, then each balance
 * `watchWalletBalances` delivers. Each new read also refreshes the page's other wallet data
 * (activity, the card).
 *
 * @param walletId - The wallet on the page.
 * @param serverBalances - The page's server read; a new one (router.refresh) replaces the state.
 * @returns The balances promise the page's components `use()`, and how it is kept current.
 */
export function useLiveWalletBalances(
  walletId: string,
  serverBalances: Promise<WalletBalancesResult>
): {
  balancesPromise: Promise<WalletBalancesResult>;
  state: LiveBalanceState;
  /** The last poll read failed; the page shows its previous balances and says so. */
  refreshFailed: boolean;
} {
  const { mutate } = useSWRConfig();
  const [current, setCurrent] = useState({ server: serverBalances, promise: serverBalances });
  const [state, setState] = useState<LiveBalanceState>("connecting");
  const [refreshFailed, setRefreshFailed] = useState(false);
  const promise = current.server === serverBalances ? current.promise : serverBalances;

  useEffect(() => {
    const stop = watchWalletBalances(walletId, {
      balances(balances) {
        setCurrent({ server: serverBalances, promise: fulfilled({ balances, error: null }) });
        void mutate((key) =>
          Array.isArray(key) && key[0] === custodyQueryKeys.walletActivity({ walletId })[0]
            ? key[1] === walletId
            : key === custodyQueryKeys.walletCardBalances()
        );
      },
      live: (live) => setState(live ? "live" : "polling"),
      refreshFailed: setRefreshFailed,
    });
    return stop;
  }, [walletId, serverBalances, mutate]);

  return { balancesPromise: promise, state, refreshFailed };
}
