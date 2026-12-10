"use client";

import { useEffect, useEffectEvent } from "react";
import { z } from "zod";
import { dashboardRequest } from "./dashboard-fetch";
import { parseDashboardPathname } from "./dashboard-project-path";
import { readServerSentEvents } from "./server-sent-events";

/**
 * The tab's change stream: one Server-Sent Events stream per open dashboard tab, carrying hints
 * that a row the Project's pages show changed (an Earn operation a worker moved, a payment
 * request the reconciler settled). A subscriber re-reads its own SWR key on a hint; a hint
 * carries no state. Every page keeps its poll, so a missed hint, a closed stream or an API
 * without the stream only costs latency.
 *
 * The stream is open while the tab is visible and something subscribes, and follows the tab's
 * Project: it reconnects when a subscriber mounts under another one.
 */

export type ProjectChangeKind = "operation" | "payment_request";

/**
 * Called with the changed row's id, or null on a resync (hints may have been missed: a reconnect,
 * the tab coming back), when a subscriber re-reads everything it shows.
 */
type ChangeHandler = (id: string | null) => void;

interface Subscriber {
  kind: ProjectChangeKind;
  /** Only this row's hints; null for every row of the kind. */
  id: string | null;
  changed: ChangeHandler;
}

const changeMessageSchema = z.object({
  kind: z.enum(["operation", "payment_request"]),
  id: z.string().min(1),
});

const MAX_RECONNECT_DELAY_MS = 30_000;

const subscribers = new Set<Subscriber>();
let controller: AbortController | null = null;
let streamProject: string | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1_000;
/** Whether a stream has opened before: every later open resyncs what it may have missed. */
let opened = false;
let listening = false;

function currentProject(): string | null {
  return parseDashboardPathname(window.location.pathname).projectId;
}

function deliver(kind: ProjectChangeKind | null, id: string | null): void {
  for (const subscriber of subscribers) {
    if (kind !== null && subscriber.kind !== kind) continue;
    if (id !== null && subscriber.id !== null && subscriber.id !== id) continue;
    subscriber.changed(kind === null ? null : id);
  }
}

function disconnect(): void {
  controller?.abort();
  controller = null;
  streamProject = null;
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null || subscribers.size === 0) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, reconnectDelay);
}

async function connect(): Promise<void> {
  const project = currentProject();
  if (controller !== null && streamProject !== project) disconnect();
  if (
    controller !== null ||
    subscribers.size === 0 ||
    project === null ||
    document.visibilityState !== "visible"
  )
    return;
  const own = new AbortController();
  controller = own;
  streamProject = project;
  try {
    const response = await dashboardRequest("/api/dashboard/changes", {
      method: "GET",
      cache: "no-store",
      signal: own.signal,
    });
    if (!response.ok || response.body === null) {
      if (controller === own) controller = null;
      // A refused stream (no access) will not start working on retry; polls carry the page. A
      // 429 is the stream quota and backs off like a server error, as the balance stream does.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return;
      throw new Error(`change stream ${response.status}`);
    }
    reconnectDelay = 1_000;
    if (opened) deliver(null, null);
    opened = true;
    for await (const message of readServerSentEvents(response.body)) {
      if (message.event === "resync") deliver(null, null);
      if (message.event !== "change") continue;
      try {
        const change = changeMessageSchema.safeParse(JSON.parse(message.data));
        if (change.success) deliver(change.data.kind, change.data.id);
      } catch {
        // Not JSON: a hint is optional, drop it.
      }
    }
  } catch {
    if (own.signal.aborted) return;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
  }
  if (controller === own) controller = null;
  // The API ends each stream every few minutes; reconnect, resyncing what passed in between.
  if (!own.signal.aborted) scheduleReconnect();
}

function onVisibility(): void {
  if (document.visibilityState === "visible") void connect();
  else disconnect();
}

/**
 * Receive the tab's change hints for one kind (and optionally one row) until the returned
 * function is called.
 *
 * @param kind - The kind of row the subscriber shows.
 * @param id - Only this row; null for every row of the kind.
 * @param changed - Called with the changed id, or null on a resync.
 * @returns The function that unsubscribes (and closes the stream after the last subscriber).
 */
export function subscribeToProjectChanges(
  kind: ProjectChangeKind,
  id: string | null,
  changed: ChangeHandler
): () => void {
  const subscriber: Subscriber = { kind, id, changed };
  subscribers.add(subscriber);
  if (!listening) {
    listening = true;
    document.addEventListener("visibilitychange", onVisibility);
  }
  void connect();
  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size > 0) return;
    disconnect();
    listening = false;
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

/**
 * Call `changed` when the tab's change stream reports a change to a row of `kind` (or the row
 * `id`) while the component is mounted. Pass `enabled: false` (or a null `id` with
 * `allRows: false`) to subscribe to nothing, as for a row that can no longer change.
 *
 * @param kind - The kind of row the component shows.
 * @param id - The row; null with `allRows` for every row of the kind, otherwise nothing.
 * @param changed - Called with the changed id, or null on a resync.
 * @param options.allRows - Subscribe to every row of the kind when `id` is null.
 */
export function useProjectChanges(
  kind: ProjectChangeKind,
  id: string | null | undefined,
  changed: ChangeHandler,
  options: { allRows?: boolean } = {}
): void {
  const onChange = useEffectEvent(changed);
  const allRows = options.allRows === true;
  useEffect(() => {
    if (!id && !allRows) return;
    return subscribeToProjectChanges(kind, id ?? null, (changedId) => onChange(changedId));
  }, [kind, id, allRows]);
}

/** Drop every subscriber and the stream, for tests. */
export function resetProjectChangesForTests(): void {
  subscribers.clear();
  disconnect();
  opened = false;
  reconnectDelay = 1_000;
  if (listening) document.removeEventListener("visibilitychange", onVisibility);
  listening = false;
}
