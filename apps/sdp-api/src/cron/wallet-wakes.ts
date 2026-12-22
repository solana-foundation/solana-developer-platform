import type { SdpEnvironment } from "@sdp/types/api-keys";
import { coalescedWake } from "@/cron/coalesced-wake";

/** The least time between two wallet-change runs of one job in one environment. */
export const WALLET_WAKE_MIN_INTERVAL_MS = 2_000;

/** Per-wallet work a watched wallet's change wakes. */
export interface WalletWakeJob {
  name: string;
  /**
   * When to run after a change. A newer change of the same wallet restarts the schedule, but
   * keeps a pending run due no later than the new first one, so a wallet that keeps changing
   * still runs; a run costs one database check once nothing is waiting on that wallet.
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

  const followUps = new Map<string, { timer: ReturnType<typeof setTimeout>; atMs: number }[]>();
  return {
    walletChanged(environment, walletId) {
      if (stopped) return;
      const nowMs = Date.now();
      for (const job of params.jobs) {
        const lane = lanes.get(`${job.name} ${environment}`);
        if (!lane) continue;
        const key = `${job.name} ${environment} ${walletId}`;
        const [firstDelay = 0] = job.delaysMs;
        // A run already due no later than the new schedule's first stays; the rest restart.
        const pending = followUps.get(key) ?? [];
        const kept = pending.find((entry) => entry.atMs <= nowMs + firstDelay);
        for (const entry of pending) if (entry !== kept) clearTimeout(entry.timer);
        const delays = kept === undefined ? job.delaysMs : job.delaysMs.slice(1);
        const scheduled = delays.map((delay) => {
          const entry = {
            atMs: nowMs + delay,
            timer: setTimeout(() => {
              const left = (followUps.get(key) ?? []).filter((other) => other !== entry);
              if (left.length === 0) followUps.delete(key);
              else followUps.set(key, left);
              if (stopped) return;
              lane.queued.add(walletId);
              lane.wake();
            }, delay),
          };
          entry.timer.unref?.();
          return entry;
        });
        followUps.set(key, kept === undefined ? scheduled : [kept, ...scheduled]);
      }
    },
    stop() {
      stopped = true;
      for (const lane of lanes.values()) lane.stop();
      for (const entries of followUps.values())
        for (const { timer } of entries) clearTimeout(timer);
      followUps.clear();
    },
  };
}
