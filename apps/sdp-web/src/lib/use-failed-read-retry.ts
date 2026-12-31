"use client";

import { useEffect, useEffectEvent, useRef } from "react";

const FIRST_RETRY_DELAY_MS = 5_000;
const LONGEST_RETRY_DELAY_MS = 60_000;

/**
 * How long a read that keeps failing waits before its next try: 5 s, doubling after each failure
 * up to a minute.
 *
 * @param failures - Its failures in a row.
 * @returns The wait in milliseconds.
 */
export function failedReadRetryDelay(failures: number): number {
  return Math.min(FIRST_RETRY_DELAY_MS * 2 ** Math.max(failures - 1, 0), LONGEST_RETRY_DELAY_MS);
}

/**
 * Reads again after a failure, as often as `failedReadRetryDelay` says, until a read answers or
 * the component unmounts. Every failure restarts the wait. A retry that falls due in a hidden tab
 * waits for the tab to return, and one that falls due while the last is still out is skipped.
 *
 * @param error - Why the last read failed; undefined once one answers.
 * @param read - Reads again and resolves when that read settles. A turn that brings no new error,
 *   as when another read is already out, is followed by the next after the same wait.
 */
export function useFailedReadRetry<Failure>(
  error: Failure | undefined,
  read: () => Promise<void>
): void {
  const failures = useRef(0);
  const readAgain = useEffectEvent(read);
  useEffect(() => {
    if (error === undefined) {
      failures.current = 0;
      return;
    }
    failures.current += 1;
    let state: "waiting" | "due" | "reading" = "waiting";
    const readIfDue = async () => {
      if (state !== "due" || document.hidden) return;
      state = "reading";
      await readAgain();
      state = "waiting";
    };
    const turns = setInterval(() => {
      if (state === "reading") return;
      state = "due";
      void readIfDue();
    }, failedReadRetryDelay(failures.current));
    document.addEventListener("visibilitychange", readIfDue);
    return () => {
      clearInterval(turns);
      document.removeEventListener("visibilitychange", readIfDue);
    };
  }, [error]);
}
