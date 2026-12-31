import type { SdpEnvironment } from "@sdp/types/api-keys";
import { logCronRun } from "@/cron/run-event";
import type { BackgroundRunner } from "@/runtime/background";
import { startEarnWorkerTelemetry } from "./earn-worker-telemetry";
import type { observeEarnTransactions } from "./observe-earn-transactions";

/** How soon rows still in flight are due again. */
const CHECK_INTERVAL_MS = 250;

interface EnvironmentLane {
  tasks: Set<Promise<void>>;
  /** The pass this lane scheduled for itself. */
  next: { timer: ReturnType<typeof setTimeout>; delayMs: number } | null;
  notified: boolean;
  saturatedRetry: boolean;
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
      { tasks: new Set(), next: null, notified: false, saturatedRetry: false },
    ])
  );
  let stopped = false;
  const telemetry = startEarnWorkerTelemetry("observer", environments, (environment) => ({
    active: lanes.get(environment)?.tasks.size ?? 0,
  }));

  function wake(environment: SdpEnvironment): void {
    const lane = lanes.get(environment);
    if (stopped || bg.draining || lane === undefined) return;
    if (lane.next !== null) {
      // The lane's own next check answers this wake too. Taking its place would find nothing due
      // yet, and a pass that finds nothing schedules no other. Only a failure's wait is cut short.
      if (lane.next.delayMs <= CHECK_INTERVAL_MS) return;
      clearTimeout(lane.next.timer);
      lane.next = null;
    }
    if (lane.tasks.size >= 2) {
      lane.notified = true;
      return;
    }
    lane.notified = false;
    let delay: number | null = null;
    const startedAt = Date.now();
    const run = async () => {
      try {
        const result = await observe(environment);
        telemetry.completed(environment);
        if (result.scanned > 0 || result.saturated) {
          lane.saturatedRetry = result.saturated;
          delay = result.saturated ? 0 : CHECK_INTERVAL_MS;
        } else if (lane.saturatedRetry) {
          // A drained page can be empty only because its pending rows are due in 250ms.
          lane.saturatedRetry = false;
          delay = CHECK_INTERVAL_MS;
        }
      } catch (error) {
        telemetry.failed(environment);
        logCronRun(
          { cron: "earn-transaction-observer", environment, worker: "observer" },
          {
            status: "error",
            durationMs: Date.now() - startedAt,
            cause: error,
          }
        );
        delay = 2_000;
      }
    };
    const task = run().finally(() => {
      lane.tasks.delete(task);
      const nextDelay = lane.notified ? 0 : delay;
      if (!stopped && !bg.draining && nextDelay !== null) {
        if (lane.next !== null) clearTimeout(lane.next.timer);
        const timer = setTimeout(() => {
          lane.next = null;
          wake(environment);
        }, nextDelay);
        timer.unref();
        lane.next = { timer, delayMs: nextDelay };
      }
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
