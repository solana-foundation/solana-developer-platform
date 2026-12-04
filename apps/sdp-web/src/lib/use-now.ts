import { useCallback, useSyncExternalStore } from "react";

interface Clock {
  now: number | null;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | undefined;
}

/** One clock per cadence, shared by every reader of it and stopped when the last one leaves. */
const clocks = new Map<number, Clock>();

function clockFor(intervalMs: number): Clock {
  let clock = clocks.get(intervalMs);
  if (clock === undefined) {
    clock = { now: null, listeners: new Set(), timer: undefined };
    clocks.set(intervalMs, clock);
  }
  return clock;
}

const serverNow = () => null;

/**
 * The current time, re-read every `intervalMs` while a component reads it. It is null on the
 * server and in the hydrating render, so both agree, and the clock stays out of render: an age
 * ("4 min ago") or a deadline check computes from this value, never from `Date.now()`.
 *
 * @param intervalMs - How often the clock ticks.
 * @returns Epoch milliseconds, or null until the component has mounted.
 *
 * @example
 * ```ts
 * const now = useNow(30_000);
 * const age = now === null ? undefined : now - readAt;
 * ```
 */
export function useNow(intervalMs: number): number | null {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const clock = clockFor(intervalMs);
      clock.listeners.add(onChange);
      if (clock.timer === undefined) {
        clock.now = Date.now();
        clock.timer = setInterval(() => {
          clock.now = Date.now();
          for (const listener of clock.listeners) listener();
        }, intervalMs);
      }
      return () => {
        clock.listeners.delete(onChange);
        if (clock.listeners.size > 0) return;
        clearInterval(clock.timer);
        clock.timer = undefined;
        clock.now = null;
      };
    },
    [intervalMs]
  );
  const read = useCallback(() => clockFor(intervalMs).now, [intervalMs]);
  return useSyncExternalStore(subscribe, read, serverNow);
}
