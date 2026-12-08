"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { useEffect, useState } from "react";
import { useSWRConfig } from "swr";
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

/** Harness switch: `localStorage["sdp:balance-watch"] = "poll"` skips the stream. */
const WATCH_MODE_KEY = "sdp:balance-watch";
const MAX_RECONNECT_DELAY_MS = 30_000;

function watchMode(): "stream" | "poll" {
  try {
    return window.localStorage.getItem(WATCH_MODE_KEY) === "poll" ? "poll" : "stream";
  } catch {
    return "stream";
  }
}

/** A promise `use()` reads without suspending: React honours a thenable's `status` field. */
function fulfilled(value: WalletBalancesResult): Promise<WalletBalancesResult> {
  const promise = Promise.resolve(value) as Promise<WalletBalancesResult> & {
    status?: string;
    value?: WalletBalancesResult;
  };
  promise.status = "fulfilled";
  promise.value = value;
  return promise;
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
      handlers.status((JSON.parse(message.data) as { live: boolean }).live);
    } else if (message.event === "balances") {
      handlers.balances(
        (JSON.parse(message.data) as { balances: CustodyWalletTokenBalance[] }).balances
      );
    }
  }
}

/**
 * The wallet page's balances, kept current: the server's read first, then each balance the
 * API's stream pushes, or a 30 s re-read while the stream is not live. Only while the tab is
 * visible. Each new read also refreshes the page's other wallet data (activity, the card).
 *
 * @param walletId - The wallet on the page.
 * @param serverBalances - The page's server read; a new one (router.refresh) replaces the state.
 * @returns The balances promise the page's components `use()`, and how it is kept current.
 */
export function useLiveWalletBalances(
  walletId: string,
  serverBalances: Promise<WalletBalancesResult>
): { balancesPromise: Promise<WalletBalancesResult>; state: LiveBalanceState } {
  const { mutate } = useSWRConfig();
  const [current, setCurrent] = useState({ server: serverBalances, promise: serverBalances });
  const [state, setState] = useState<LiveBalanceState>("connecting");
  const promise = current.server === serverBalances ? current.promise : serverBalances;

  useEffect(() => {
    let stopped = false;
    let controller: AbortController | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectDelay = 1_000;
    let live = false;

    const apply = (balances: CustodyWalletTokenBalance[]) => {
      setCurrent({ server: serverBalances, promise: fulfilled({ balances, error: null }) });
      void mutate((key) =>
        Array.isArray(key) && key[0] === custodyQueryKeys.walletActivity({ walletId })[0]
          ? key[1] === walletId
          : key === custodyQueryKeys.walletCardBalances()
      );
    };

    const schedulePoll = () => {
      if (pollTimer !== null || stopped) return;
      pollTimer = setTimeout(async () => {
        pollTimer = null;
        if (stopped || live) return;
        if (document.visibilityState === "visible") {
          await fetchWalletBalance(walletId)
            .then(apply)
            .catch(() => {});
        }
        schedulePoll();
      }, BALANCE_REFRESH_INTERVAL_MS);
    };

    const setLive = (next: boolean) => {
      live = next;
      setState(next ? "live" : "polling");
      if (!next) schedulePoll();
    };

    const connect = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      controller = new AbortController();
      try {
        const response = await dashboardRequest(
          `/api/dashboard/wallets/${encodeURIComponent(walletId)}/balance-stream`,
          { method: "GET", cache: "no-store", signal: controller.signal }
        );
        if (!response.ok || response.body === null) {
          // A refused stream (no access, module off) will not start working on retry.
          setLive(false);
          if (response.status >= 400 && response.status < 500) return;
          throw new Error(`balance stream ${response.status}`);
        }
        reconnectDelay = 1_000;
        await consumeBalanceStream(response.body, { status: setLive, balances: apply });
      } catch {
        if (stopped) return;
        setLive(false);
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
      }
      // The API ends each stream every few minutes; reconnect, and its first read catches up.
      if (!stopped) reconnectTimer = setTimeout(() => void connect(), reconnectDelay);
    };

    const disconnect = () => {
      controller?.abort();
      controller = null;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible" && controller === null && watchMode() === "stream")
        void connect();
      if (document.visibilityState === "hidden") disconnect();
    };

    if (watchMode() === "poll") setLive(false);
    else void connect();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      disconnect();
      if (pollTimer !== null) clearTimeout(pollTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [walletId, serverBalances, mutate]);

  return { balancesPromise: promise, state };
}
