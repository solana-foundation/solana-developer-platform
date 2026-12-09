import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import { type DashboardCacheScope, getDashboardCacheScopeKey } from "./dashboard-cache-scope";

/**
 * What the server knows about setup: whether the open project has a wallet, and whether any of
 * the organization's keys has signed a request yet. Read once per page load by the dashboard
 * layout and refreshed while the guide is on screen.
 */
export const quickStartStatusSchema = z.object({
  /**
   * The open project lists a wallet. The wallet step links into this project (setup, then its
   * wallet list), so its state is read from the same place.
   */
  hasWallet: z.boolean(),
  apiKeyCount: z.number().int().nonnegative(),
  /** When a key last signed a request; null until the first one arrives. */
  lastCallAt: z.string().nullable(),
});
export type QuickStartStatus = z.infer<typeof quickStartStatusSchema>;

export const QUICK_START_STEP_IDS = ["custody", "first-call"] as const;
type QuickStartStepId = (typeof QUICK_START_STEP_IDS)[number];

/**
 * - done: the signal is in (the open project has a wallet, a call arrived).
 * - skipped: the person chose to leave it; only custody can be skipped.
 * - pending: waiting on the person.
 */
export type QuickStartStepState = "done" | "skipped" | "pending";

export interface QuickStartStep {
  id: QuickStartStepId;
  state: QuickStartStepState;
}

export interface QuickStartPrefs {
  dismissed: boolean;
  /** The Overview card is folded to its header. */
  collapsed: boolean;
  /** The sidebar card is folded to its header. */
  sidebarCollapsed: boolean;
  /** When each skippable step was skipped. */
  skippedAtMs: Partial<Record<"custody", number>>;
}

export const EMPTY_QUICK_START_PREFS: QuickStartPrefs = Object.freeze({
  dismissed: false,
  collapsed: false,
  sidebarCollapsed: false,
  skippedAtMs: Object.freeze({}),
});

/** A wallet in the open project wins over an earlier skip. */
function resolveCustodyState(
  status: QuickStartStatus,
  skipped: QuickStartPrefs["skippedAtMs"]
): QuickStartStepState {
  if (status.hasWallet) return "done";
  if (skipped.custody !== undefined) return "skipped";
  return "pending";
}

/**
 * Resolves each step from what the server reports plus what the person chose.
 *
 * @param input.status - The server's setup status.
 * @param input.skipped - Steps the person skipped.
 * @returns The two steps in order.
 */
export function resolveQuickStartSteps({
  status,
  skipped,
}: {
  status: QuickStartStatus;
  skipped: QuickStartPrefs["skippedAtMs"];
}): QuickStartStep[] {
  const firstCall: QuickStartStepState = status.lastCallAt ? "done" : "pending";
  return [
    { id: "custody", state: resolveCustodyState(status, skipped) },
    { id: "first-call", state: firstCall },
  ];
}

/** Steps the person no longer has to act on: done, or skipped on purpose. */
export function countSettledQuickStartSteps(steps: readonly QuickStartStep[]): number {
  return steps.filter((step) => step.state === "done" || step.state === "skipped").length;
}

/** Every signal is in, so the guide has nothing left to say and stops rendering. */
export function isQuickStartComplete(steps: readonly QuickStartStep[]): boolean {
  return steps.every((step) => step.state === "done");
}

// ── Browser preferences ─────────────────────────────────────────────────────

const CHANGE_EVENT = "sdp:quick-start-updated";
const memory = new Map<string, QuickStartPrefs>();
const parsed = new Map<string, { raw: string | null; prefs: QuickStartPrefs }>();

export function quickStartKey(scope: DashboardCacheScope): string {
  return `sdp:quick-start:v2:${getDashboardCacheScopeKey(scope)}`;
}

// Stored in the browser, so each field is read on its own: one bad field falls back to its
// default without throwing away the others.
const storedPrefsSchema = z.object({
  dismissed: z.boolean().catch(false),
  collapsed: z.boolean().catch(false),
  sidebarCollapsed: z.boolean().catch(false),
  skippedAtMs: z.object({ custody: z.number().optional().catch(undefined) }).catch({}),
  skipped: z.object({ custody: z.string().optional().catch(undefined) }).catch({}),
});

function parsePrefs(raw: string | null): QuickStartPrefs {
  if (!raw) return EMPTY_QUICK_START_PREFS;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return EMPTY_QUICK_START_PREFS;
  }
  const result = storedPrefsSchema.safeParse(json);
  if (!result.success) return EMPTY_QUICK_START_PREFS;
  const { skipped, skippedAtMs, ...flags } = result.data;
  const custodyAtMs = skippedAtMs.custody ?? parseStoredTimestamp(skipped.custody ?? "");
  return {
    ...flags,
    skippedAtMs: Number.isNaN(new Date(custodyAtMs).getTime()) ? {} : { custody: custodyAtMs },
  };
}

/**
 * The person's choices for this scope. Returns the same object until the stored value changes,
 * so it is safe as a `useSyncExternalStore` snapshot.
 */
export function readQuickStartPrefs(key: string): QuickStartPrefs {
  const remembered = memory.get(key);
  if (remembered) return remembered;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return EMPTY_QUICK_START_PREFS;
  }
  const cached = parsed.get(key);
  if (cached && cached.raw === raw) return cached.prefs;
  const prefs = parsePrefs(raw);
  parsed.set(key, { raw, prefs });
  return prefs;
}

function writePrefs(key: string, update: (current: QuickStartPrefs) => QuickStartPrefs): void {
  const next = update(readQuickStartPrefs(key));
  try {
    const custodyAtMs = next.skippedAtMs.custody;
    // Keep already-open pages able to read a skipped step written by this one.
    const skipped =
      custodyAtMs === undefined ? {} : { custody: new Date(custodyAtMs).toISOString() };
    window.localStorage.setItem(key, JSON.stringify({ ...next, skipped }));
    memory.delete(key);
  } catch {
    // The guide still works for this session when browser storage is unavailable.
    memory.set(key, next);
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function dismissQuickStart(key: string): void {
  writePrefs(key, (current) => ({ ...current, dismissed: true }));
}

/** Brings a dismissed guide back, unfolded on both surfaces. */
export function resumeQuickStart(key: string): void {
  writePrefs(key, (current) => ({
    ...current,
    dismissed: false,
    collapsed: false,
    sidebarCollapsed: false,
  }));
}

export function setQuickStartCollapsed(
  key: string,
  surface: "overview" | "sidebar",
  collapsed: boolean
): void {
  writePrefs(key, (current) =>
    surface === "overview" ? { ...current, collapsed } : { ...current, sidebarCollapsed: collapsed }
  );
}

export function skipQuickStartStep(key: string, step: "custody", now = new Date()): void {
  writePrefs(key, (current) => ({
    ...current,
    skippedAtMs: { ...current.skippedAtMs, [step]: now.getTime() },
  }));
}

const STATUS_STALE_EVENT = "sdp:quick-start-status-stale";

/**
 * Tells a mounted guide its server status is out of date, for flows that change it in this tab
 * (a key created, a wallet provisioned). The guide re-reads the status; nothing is written here.
 */
export function invalidateQuickStartStatus(): void {
  window.dispatchEvent(new Event(STATUS_STALE_EVENT));
}

export function subscribeQuickStartStatusStale(onStale: () => void): () => void {
  window.addEventListener(STATUS_STALE_EVENT, onStale);
  return () => window.removeEventListener(STATUS_STALE_EVENT, onStale);
}

export function subscribeQuickStart(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key) {
      memory.delete(event.key);
      parsed.delete(event.key);
    } else {
      memory.clear();
      parsed.clear();
    }
    onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}
