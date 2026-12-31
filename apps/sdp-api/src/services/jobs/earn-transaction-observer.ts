import type { SdpEnvironment } from "@sdp/types/api-keys";
import { logCronRun } from "@/cron/run-event";
import type { BackgroundRunner } from "@/runtime/background";
import { startEarnWorkerTelemetry } from "./earn-worker-telemetry";
import type { observeEarnTransactions } from "./observe-earn-transactions";

/** How soon rows still in flight are due again. */
const CHECK_INTERVAL_MS = 250;
const FAILURE_WAIT_MS = 2_000;

interface EnvironmentLane {
  tasks: Set<Promise<void>>;
  /** The pass this lane planned for itself. */
  next: { timer: ReturnType<typeof setTimeout>; at: number } | null;
  /** When the rows the lane last left in flight are due again. */
  recheckAt: number;
  notified: boolean;
}

/** Notifications wake bounded, competing batches; a slow pass leaves room for fresh work. */
export function startEarnTransactionObserver(
  bg: BackgroundRunner,
  environments: readonly SdpEnvironment[],
  observe: (environment: SdpEnvironment) => ReturnType<typeof observeEarnTransactions>
): { wake(environment: SdpEnvironment): void; stop(): Promise<void> } {
  const lanes = new Map<SdpEnvironment, EnvironmentLane>(
    environments.map((environment) => [
      environment,
      { tasks: new Set(), next: null, recheckAt: 0, notified: false },
    ])
  );
  let stopped = false;
  const telemetry = startEarnWorkerTelemetry("observer", environments, (environment) => ({
    active: lanes.get(environment)?.tasks.size ?? 0,
  }));

  /** Plan the lane's next pass, unless one is planned for sooner: that one plans its own. */
  function plan(environment: SdpEnvironment, lane: EnvironmentLane, at: number): void {
    if (lane.next !== null) {
      if (lane.next.at <= at) return;
      clearTimeout(lane.next.timer);
    }
    const timer = setTimeout(() => {
      lane.next = null;
      wake(environment);
    }, at - Date.now());
    timer.unref();
    lane.next = { timer, at };
  }

  function wake(environment: SdpEnvironment): void {
    const lane = lanes.get(environment);
    if (stopped || bg.draining || lane === undefined) return;
    if (lane.next !== null) {
      // A pass planned this soon answers the wake too. Only a failure's wait is cut short.
      if (lane.next.at - Date.now() <= CHECK_INTERVAL_MS) return;
      clearTimeout(lane.next.timer);
      lane.next = null;
    }
    if (lane.tasks.size >= 2) {
      lane.notified = true;
      return;
    }
    lane.notified = false;
    let outcome: "done" | "saturated" | "failed" = "done";
    const startedAt = Date.now();
    const run = async () => {
      try {
        const result = await observe(environment);
        telemetry.completed(environment);
        if (result.saturated) outcome = "saturated";
        if (result.scanned > 0 || result.saturated) lane.recheckAt = Date.now() + CHECK_INTERVAL_MS;
      } catch (error) {
        outcome = "failed";
        telemetry.failed(environment);
        logCronRun(
          { cron: "earn-transaction-observer", environment, worker: "observer" },
          {
            status: "error",
            durationMs: Date.now() - startedAt,
            cause: error,
          }
        );
      }
    };
    const task = run().finally(() => {
      lane.tasks.delete(task);
      if (stopped || bg.draining) return;
      const now = Date.now();
      if (lane.notified || outcome === "saturated") plan(environment, lane, now);
      // This pass looked before the rows in flight were due, whichever pass left them.
      else if (lane.recheckAt > startedAt) plan(environment, lane, Math.max(lane.recheckAt, now));
      else if (outcome === "failed") plan(environment, lane, now + FAILURE_WAIT_MS);
    });
    lane.tasks.add(task);
    bg.run(task);
  }

  return {
    wake,
    async stop() {
      stopped = true;
      telemetry.stop();
      for (const lane of lanes.values()) if (lane.next !== null) clearTimeout(lane.next.timer);
      await Promise.all([...lanes.values()].flatMap((lane) => [...lane.tasks]));
    },
  };
}
