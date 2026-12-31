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
 * the component unmounts. Every failure restarts the wait, so one retry is pending at a time. A
 * retry that falls due in a hidden tab waits for the tab to return.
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
    const delay = failedReadRetryDelay(failures.current);
    let retry: "waiting" | "due" | "reading" | "stopped" = "waiting";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      retry = "waiting";
      timer = setTimeout(() => {
        retry = "due";
        void run();
      }, delay);
    };
    const run = async () => {
      if (retry !== "due" || document.hidden) return;
      retry = "reading";
      await readAgain();
      if (retry === "reading") wait();
    };
    wait();
    document.addEventListener("visibilitychange", run);
    return () => {
      retry = "stopped";
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [error]);
}
