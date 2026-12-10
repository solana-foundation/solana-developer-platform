import type { SdpEnvironment } from "@sdp/types/api-keys";
import { coalescedWake } from "@/cron/coalesced-wake";

/** The least time between two wallet-change runs of one job in one environment. */
export const WALLET_WAKE_MIN_INTERVAL_MS = 2_000;

/** Per-wallet work a watched wallet's change wakes. */
export interface WalletWakeJob {
  name: string;
  /**
   * When to run after a change. A newer change of the same wallet restarts the schedule; a run
   * costs one database check once nothing is waiting on that wallet.
   */
  delaysMs: readonly number[];
  /** The work for one wallet, run under the caller's scope and identity. */
  work: (environment: SdpEnvironment, walletId: string) => Promise<void>;
}

export interface WalletWakes {
  /** A hint that a watched wallet changed: schedule each job's runs for that wallet. */
  walletChanged: (environment: SdpEnvironment, walletId: string) => void;
  /** Drop scheduled runs and refuse new ones; a run in flight finishes through `track`. */
  stop: () => void;
}

/**
 * Wake per-wallet jobs on a watched wallet's change. Each job, per environment, runs one wallet
 * at a time, at most once per `WALLET_WAKE_MIN_INTERVAL_MS`, and the wallets queued meanwhile
 * fold into its next run. Hints only: each job reads what it settles itself.
 *
 * @param params.environments - The environments this process serves.
 * @param params.jobs - The jobs a change wakes, each with its schedule.
 * @param params.track - Receives each run, so shutdown can wait for it.
 * @param params.failed - Receives each wallet's error; the run moves on to the next wallet.
 * @returns The change hook and the stop function.
 */
export function startWalletWakes(params: {
  environments: readonly SdpEnvironment[];
  jobs: readonly WalletWakeJob[];
  track: (run: Promise<void>) => void;
  failed: (error: unknown, environment: SdpEnvironment, job: string) => void;
}): WalletWakes {
  let stopped = false;
  const lanes = new Map<string, { queued: Set<string>; wake: () => void; stop: () => void }>();
  for (const environment of params.environments) {
    for (const job of params.jobs) {
      const queued = new Set<string>();
      const lane = coalescedWake(
        WALLET_WAKE_MIN_INTERVAL_MS,
        () => {
          const run = (async () => {
            const wallets = [...queued];
            queued.clear();
            for (const walletId of wallets) {
              if (stopped) return;
              // One wallet's failure never drops the others this run took.
              try {
                await job.work(environment, walletId);
              } catch (error) {
                params.failed(error, environment, job.name);
              }
            }
          })();
          params.track(run);
          return run;
        },
        (error) => params.failed(error, environment, job.name)
      );
      lanes.set(`${job.name} ${environment}`, { queued, ...lane });
    }
  }

  const followUps = new Map<string, ReturnType<typeof setTimeout>[]>();
  return {
    walletChanged(environment, walletId) {
      if (stopped) return;
      for (const job of params.jobs) {
        const lane = lanes.get(`${job.name} ${environment}`);
        if (!lane) continue;
        const key = `${job.name} ${environment} ${walletId}`;
        for (const timer of followUps.get(key) ?? []) clearTimeout(timer);
        followUps.set(
          key,
          job.delaysMs.map((delay, index) => {
            const timer = setTimeout(() => {
              if (index === job.delaysMs.length - 1) followUps.delete(key);
              if (stopped) return;
              lane.queued.add(walletId);
              lane.wake();
            }, delay);
            timer.unref?.();
            return timer;
          })
        );
      }
    },
    stop() {
      stopped = true;
      for (const lane of lanes.values()) lane.stop();
      for (const timers of followUps.values()) for (const timer of timers) clearTimeout(timer);
      followUps.clear();
    },
  };
}
