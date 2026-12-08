/**
 * A wake for background work that a stream of hints may call far more often than the work should
 * run: one run at a time, at most one start per `minIntervalMs`, and every wake that arrives while
 * a run is in flight or throttled folds into one more run. A wake never runs the work inline.
 *
 * @param minIntervalMs - The least time between two starts.
 * @param run - The work; a rejection is passed to `failed` and never stops later wakes.
 * @param failed - Receives a run's error.
 * @returns `wake` and `stop` (which drops a pending wake and refuses later ones).
 */
export function coalescedWake(
  minIntervalMs: number,
  run: () => Promise<void>,
  failed: (error: unknown) => void
): { wake: () => void; stop: () => void } {
  let running = false;
  let pending = false;
  let stopped = false;
  let lastStart = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const start = () => {
    timer = null;
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    const wait = lastStart + minIntervalMs - Date.now();
    if (wait > 0) {
      timer = setTimeout(start, wait);
      timer.unref?.();
      return;
    }
    pending = false;
    running = true;
    lastStart = Date.now();
    run()
      .catch(failed)
      .finally(() => {
        running = false;
        if (pending) wake();
      });
  };

  function wake(): void {
    if (stopped) return;
    pending = true;
    if (running || timer !== null) return;
    timer = setTimeout(start, 0);
    timer.unref?.();
  }

  return {
    wake,
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
