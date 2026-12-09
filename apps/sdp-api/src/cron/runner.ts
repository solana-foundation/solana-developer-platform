/**
 * The Worker's scheduler (ADR 0011): registers every Cron Definition on node-cron.
 *
 * Cloud Run services skip registration by default, so web replicas never run cron; the
 * always-on worker service sets `DISABLE_CRON=false`. Self-hosted runtimes keep the
 * historical enabled-by-default behavior.
 */

import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { type ScheduledTask, schedule } from "node-cron";
import { accountPiiCron } from "@/cron/account-pii";
import { adminAlertEmailsCron } from "@/cron/admin-alert-emails";
import { coalescedWake } from "@/cron/coalesced-wake";
import { custodyProviderPoliciesCron } from "@/cron/custody-provider-policies";
import { deletedOrganizationSecretsCron } from "@/cron/deleted-organization-secrets";
import { dvpTradesCron } from "@/cron/dvp-trades";
import { earnCatalogueSyncCron } from "@/cron/earn-catalogue-sync";
import { earnCompositionsRefreshCron } from "@/cron/earn-compositions-refresh";
import { earnMetricsRefreshCron } from "@/cron/earn-metrics-refresh";
import { earnVaultMovementsCron } from "@/cron/earn-vault-movements";
import { fireblocksProposalsCron } from "@/cron/fireblocks-proposals";
import { idempotencyKeyPruneCron } from "@/cron/idempotency-keys";
import { operationsCron } from "@/cron/operations";
import { paymentRequestsCron } from "@/cron/payment-requests";
import { paymentRequestsExpiryCron } from "@/cron/payment-requests-expiry";
import { paymentRequestsHotCron } from "@/cron/payment-requests-hot";
import { pendingDepositsCron } from "@/cron/pending-deposits";
import { pendingTransfersCron } from "@/cron/pending-transfers";
import { pendingWithdrawalsCron } from "@/cron/pending-withdrawals";
import { providerCredentialSecretCleanupCron } from "@/cron/provider-credential-secret-cleanup";
import { rampDeliveriesCron } from "@/cron/ramp-deliveries";
import { rampTransferStatusesCron } from "@/cron/ramp-transfer-statuses";
import { rampTransfersCron } from "@/cron/ramp-transfers";
import { custodyProposalsCron } from "@/cron/reconcile-custody-proposals";
import { recurringPaymentsCron } from "@/cron/recurring-payments";
import { ringsIndexingCron } from "@/cron/rings-indexing";
import { secretRetirementsCron } from "@/cron/secret-retirements";
import { slackDailyGrowthCron } from "@/cron/slack-daily-growth";
import { sponsorshipBudgetsCron } from "@/cron/sponsorship-budgets";
import { subscriptionAuthoritiesCron } from "@/cron/subscription-authorities";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { assertProjectEnvironmentsConfig, environmentAllowed } from "@/lib/production-entitlement";
import type { BackgroundRunner } from "@/runtime/background";
import {
  runInEnvironmentClusterScope,
  runInEnvironmentClusterScopeSync,
} from "@/runtime/cluster-scope-runs";
import { getLogger, runWithLogContext } from "@/runtime/logger";
import { startEarnTransactionObserver } from "@/services/jobs/earn-transaction-observer";
import { observeEarnTransactions } from "@/services/jobs/observe-earn-transactions";
import { startOperationWorker } from "@/services/jobs/operation-worker";
import { reconcileHotPaymentRequests } from "@/services/jobs/reconcile-payment-requests";
import { startWalletChainWatcher } from "@/services/wallet-watch/chain-watcher";
import type { Env } from "@/types/env";
import type { CronDefinition, CronRunContext } from "./define-cron";
import { type CronRegistration, logCronRun } from "./run-event";

export interface CronDeps {
  env: Env;
  bg: BackgroundRunner;
}

export interface CronHandle {
  stop(): void | Promise<void>;
}

/** Every Cron Definition the Worker runs. */
export const CRON_DEFINITIONS: readonly CronDefinition[] = [
  pendingTransfersCron,
  custodyProposalsCron,
  fireblocksProposalsCron,
  operationsCron,
  paymentRequestsHotCron,
  paymentRequestsCron,
  paymentRequestsExpiryCron,
  sponsorshipBudgetsCron,
  recurringPaymentsCron,
  subscriptionAuthoritiesCron,
  rampTransfersCron,
  rampDeliveriesCron,
  rampTransferStatusesCron,
  earnVaultMovementsCron,
  dvpTradesCron,
  ringsIndexingCron,
  pendingDepositsCron,
  pendingWithdrawalsCron,
  deletedOrganizationSecretsCron,
  secretRetirementsCron,
  providerCredentialSecretCleanupCron,
  idempotencyKeyPruneCron,
  accountPiiCron,
  custodyProviderPoliciesCron,
  earnCatalogueSyncCron,
  earnMetricsRefreshCron,
  earnCompositionsRefreshCron,
  adminAlertEmailsCron,
  slackDailyGrowthCron,
];

/**
 * How long a registration's run may stay in flight before the overlap guard gives up on it.
 * Without a bound, one run that never settles would turn every later slot into
 * `skipped_overlap` (which still reads as alive) until the Worker restarted. Past it the slot is
 * logged as `error` and the next slot may start. The deadline frees the registration and
 * classifies the slot; it cancels nothing (Node cannot stop an async call tree in process), so
 * the abandoned work keeps running beside its successor. Definitions that write per row tolerate
 * that through their claims and compare-and-set; a definition whose writes are set- or
 * snapshot-based holds its own lock until its work settles (the catalogue sync is the exemplar).
 * Real cancellation is HOO-2163. Ten minutes is far above any healthy run and short enough that
 * a wedged money exit resumes the same hour. It equals the catalogue sync's own 600 s deadline,
 * so a sync that runs into its deadline logs two `error` events for one slot (this one first,
 * then the sync's own rejection).
 */
const CRON_SLOT_DEADLINE_MS = 10 * 60_000;

/** A run that outlived `CRON_SLOT_DEADLINE_MS`; its registration was freed for the next slot. */
class CronSlotDeadlineExceededError extends Error {
  readonly code = "CRON_SLOT_DEADLINE_EXCEEDED";

  constructor(cron: string) {
    super(`${cron} run exceeded the ${CRON_SLOT_DEADLINE_MS / 60_000}-minute cron slot deadline`);
    this.name = "CronSlotDeadlineExceededError";
  }
}

const TRUTHY_DISABLE_CRON: ReadonlySet<string> = new Set(["true", "1"]);
const FALSY_DISABLE_CRON: ReadonlySet<string> = new Set(["false", "0"]);

// Strict whitelist so a typo (`DISABLE_CRON=treu`) fails loudly instead of
// silently enabling cron and double-firing across replicas.
function isCronDisabled(env: Pick<Env, "DISABLE_CRON" | "K_SERVICE">): boolean {
  const raw = env.DISABLE_CRON;
  if (raw === undefined) {
    return Boolean(env.K_SERVICE);
  }
  const normalised = raw.trim().toLowerCase();
  if (TRUTHY_DISABLE_CRON.has(normalised)) {
    return true;
  }
  if (FALSY_DISABLE_CRON.has(normalised)) {
    return false;
  }
  throw new Error(
    `Invalid DISABLE_CRON: ${JSON.stringify(raw)} (expected 'true', 'false', '1', or '0')`
  );
}

/**
 * Throws on an invalid DISABLE_CRON, SDP_ALLOW_PRODUCTION_PROJECTS or SDP_ALLOW_SANDBOX_PROJECTS,
 * so the entrypoint fails before it opens sockets.
 */
export function assertCronConfig(
  env: Pick<
    Env,
    "DISABLE_CRON" | "K_SERVICE" | "SDP_ALLOW_PRODUCTION_PROJECTS" | "SDP_ALLOW_SANDBOX_PROJECTS"
  >
): void {
  isCronDisabled(env);
  assertProjectEnvironmentsConfig(env);
}

/**
 * The Environments a definition is registered for: one per Environment for `cluster`, a single
 * environment-less registration for `global`. A deployment registers no work for an environment
 * whose projects it does not admit.
 *
 * @param definition - The definition to register.
 * @param env - Process environment naming which project environments are admitted.
 * @returns One entry per registration.
 */
function registrationEnvironments(
  definition: CronDefinition,
  env: Pick<Env, "SDP_ALLOW_PRODUCTION_PROJECTS" | "SDP_ALLOW_SANDBOX_PROJECTS">
): readonly (SdpEnvironment | null)[] {
  switch (definition.scope) {
    case "cluster":
      return SDP_ENVIRONMENTS.filter((environment) => environmentAllowed(env, environment));
    case "global":
      return [null];
    default: {
      const unreachable: never = definition.scope;
      throw new Error(`Unhandled cron scope: ${String(unreachable)}`);
    }
  }
}

/**
 * Run one slot of a definition's work in a log context naming the definition, under the system
 * database identity (reconciliation is cross-tenant, and row-level security denies an undeclared
 * workload) and, for a `cluster` registration, inside that Environment's cluster scope. Logs the
 * slot's outcome and rethrows a failure so the background runner records it.
 *
 * @param definition - The definition whose slot fired.
 * @param registration - The registration the slot belongs to.
 * @param env - Process environment handed to the work.
 * @returns Resolves once the work has, after logging the outcome.
 */
async function runSlot(
  definition: CronDefinition,
  registration: CronRegistration,
  env: Env,
  context: CronRunContext
): Promise<void> {
  const startedAt = Date.now();
  const environment = registration.environment;
  const run = () => (definition.wakeupOnly ? definition.run(env, context) : definition.run(env));
  try {
    await runWithLogContext({ cron: definition.name }, () =>
      runWithSystemDatabaseIdentity(`cron:${definition.name}`, () =>
        environment === null ? run() : runInEnvironmentClusterScope(environment, run)
      )
    );
  } catch (error) {
    logCronRun(registration, { status: "error", durationMs: Date.now() - startedAt, cause: error });
    throw error;
  }
  if (!definition.wakeupOnly)
    logCronRun(registration, { status: "ok", durationMs: Date.now() - startedAt });
}

/**
 * Register every Cron Definition on node-cron, once per registration. A disabled definition's
 * slots only log `disabled`; an enabled one's slot is skipped as `skipped_overlap` while the
 * same registration's previous run is in flight (for at most `CRON_SLOT_DEADLINE_MS`), otherwise
 * its work runs and the promise is handed to the background runner so shutdown drains it.
 *
 * @param deps - Process environment and background runner.
 * @returns A handle that stops every registration, or `null` when cron is disabled here.
 */
/** The least time between two wallet-change wakes of one job in one environment. */
const WALLET_WAKE_MIN_INTERVAL_MS = 2_000;
/**
 * When the hot lane checks a changed wallet. A payment settles only on a finalized read: on
 * mainnet and devnet that follows the confirmed change by a slot or two, so the first checks run
 * at once and after the throttle; a cluster that still finalizes 32 slots behind (surfpool, a
 * test validator) settles at the later ones. The scheduled 30 s slot still runs.
 */
const HOT_LANE_WAKE_DELAYS_MS = [0, 2_000, 13_000, 18_000] as const;
/** The transfer tracker records `confirmed` and `finalized`, on the same schedule. */
const TRANSFER_WAKE_DELAYS_MS = [0, 2_000, 14_000] as const;

function registrationKey(cron: string, environment: SdpEnvironment | null): string {
  return `${cron} ${environment ?? "global"}`;
}

export function startCron(deps: CronDeps): CronHandle | null {
  if (isCronDisabled(deps.env)) {
    return null;
  }

  // node-cron's `task.stop()` halts future scheduling but doesn't promise
  // to interrupt a tick already mid-flight. A `stopping` flag short-circuits
  // any callback that fires concurrent with shutdown so no extra background
  // work gets registered after the awaitAll() snapshot is taken.
  let stopping = false;
  const tasks: ScheduledTask[] = [];
  const operationEnvironments = registrationEnvironments(operationsCron, deps.env).filter(
    (environment): environment is SdpEnvironment => environment !== null
  );
  const transactionObserver = startEarnTransactionObserver(
    deps.bg,
    operationEnvironments,
    (environment) =>
      runWithLogContext({ cron: "earn-transaction-observer" }, () =>
        runWithSystemDatabaseIdentity("cron:earn-transaction-observer", () =>
          runInEnvironmentClusterScope(environment, () => observeEarnTransactions(deps.env))
        )
      )
  );
  const operationWorker = startOperationWorker(deps.env, deps.bg, operationEnvironments, {
    wakeObserver: (environment) => transactionObserver.wake(environment),
    run: (environment, consume) =>
      runWithLogContext({ cron: "reconcile-operations" }, () =>
        runWithSystemDatabaseIdentity("cron:reconcile-operations", () =>
          runInEnvironmentClusterScope(environment, consume)
        )
      ),
  });

  // Wallet changes the chain watcher sees wake the jobs that settle against that wallet: the
  // payment-request hot lane for the wallet, and the pending-transfer tracker. Hints only: each
  // job reads the chain itself, and its schedule still runs.
  const registrationWakes = new Map<string, () => void>();
  const hotWallets = new Map<SdpEnvironment, Set<string>>();
  const walletWakes = new Map<SdpEnvironment, { hot: () => void; transfers: () => void }>();
  const stopWalletWakes: (() => void)[] = [];
  for (const environment of operationEnvironments) {
    const hot = coalescedWake(
      WALLET_WAKE_MIN_INTERVAL_MS,
      () => {
        // Handed to the background runner so shutdown waits for a check mid-settlement.
        const run = (async () => {
          const wallets = [...(hotWallets.get(environment) ?? [])];
          hotWallets.get(environment)?.clear();
          for (const walletId of wallets) {
            if (stopping) return;
            await runWithLogContext({ cron: `${paymentRequestsHotCron.name}:wallet` }, () =>
              runWithSystemDatabaseIdentity(`cron:${paymentRequestsHotCron.name}`, () =>
                runInEnvironmentClusterScope(environment, () =>
                  reconcileHotPaymentRequests(deps.env, walletId)
                )
              )
            );
          }
        })();
        deps.bg.run(run);
        return run;
      },
      (error) => getLogger().warn({ error, environment }, "wallet wake: hot lane failed")
    );
    const transfers = coalescedWake(
      WALLET_WAKE_MIN_INTERVAL_MS,
      async () =>
        registrationWakes.get(registrationKey(pendingTransfersCron.name, environment))?.(),
      (error) => getLogger().warn({ error, environment }, "wallet wake: transfers failed")
    );
    walletWakes.set(environment, { hot: hot.wake, transfers: transfers.wake });
    stopWalletWakes.push(hot.stop, transfers.stop);
  }

  // A change arrives at `confirmed`, but a payment settles and a transfer finalizes only on a
  // finalized read. So each wake is followed by checks spaced to the cluster's finality, and a
  // newer change of the same wallet restarts them. A follow-up costs one database check once
  // nothing is waiting on that wallet.
  const followUps = new Map<string, ReturnType<typeof setTimeout>[]>();
  const wakeLater = (key: string, delays: readonly number[], wake: () => void) => {
    for (const timer of followUps.get(key) ?? []) clearTimeout(timer);
    followUps.set(
      key,
      delays.map((delay, index) => {
        const timer = setTimeout(() => {
          if (index === delays.length - 1) followUps.delete(key);
          if (!stopping) wake();
        }, delay);
        timer.unref();
        return timer;
      })
    );
  };
  stopWalletWakes.push(() => {
    for (const timers of followUps.values()) for (const timer of timers) clearTimeout(timer);
    followUps.clear();
  });

  // Balance-stream hints for wallets a page or a payer is watching (PRO-2729); idle until the
  // first lease.
  const walletChainWatcher = startWalletChainWatcher(
    deps.env,
    operationEnvironments,
    (environment, work) =>
      runWithLogContext({ cron: "wallet-chain-watcher" }, () =>
        runInEnvironmentClusterScopeSync(environment, work)
      ),
    (environment, walletId) => {
      if (stopping) return;
      const wakes = walletWakes.get(environment);
      if (!wakes) return;
      wakeLater(`hot ${environment} ${walletId}`, HOT_LANE_WAKE_DELAYS_MS, () => {
        let wallets = hotWallets.get(environment);
        if (!wallets) {
          wallets = new Set();
          hotWallets.set(environment, wallets);
        }
        wallets.add(walletId);
        wakes.hot();
      });
      wakeLater(`transfers ${environment} ${walletId}`, TRANSFER_WAKE_DELAYS_MS, wakes.transfers);
    }
  );

  for (const definition of CRON_DEFINITIONS) {
    const enabled = definition.enabled(deps.env);
    for (const environment of registrationEnvironments(definition, deps.env)) {
      const registration: CronRegistration = {
        cron: definition.name,
        environment,
      };
      if (definition.wakeupOnly) registration.wakeupOnly = true;
      // The in-flight run's own token, so a run abandoned at the deadline that settles later
      // cannot free the registration from under its successor.
      let inFlight: symbol | null = null;
      /** A wake that arrived while a run was in flight: run once more when it settles. */
      let rerun = false;
      const fire = () => {
        if (stopping) {
          return;
        }
        if (!enabled) {
          logCronRun(registration, { status: "disabled" });
          return;
        }
        if (inFlight !== null) {
          logCronRun(registration, { status: "skipped_overlap" });
          return;
        }
        const slot = Symbol(definition.name);
        inFlight = slot;
        const deadline = setTimeout(() => {
          if (inFlight !== slot) {
            return;
          }
          inFlight = null;
          logCronRun(registration, {
            status: "error",
            durationMs: CRON_SLOT_DEADLINE_MS,
            cause: new CronSlotDeadlineExceededError(definition.name),
          });
        }, CRON_SLOT_DEADLINE_MS);
        deadline.unref();
        deps.bg.run(
          runSlot(definition, registration, deps.env, {
            wakeOperations: operationWorker.wake,
          }).finally(() => {
            clearTimeout(deadline);
            if (inFlight === slot) {
              inFlight = null;
            }
            if (rerun) {
              rerun = false;
              fire();
            }
          })
        );
      };
      registrationWakes.set(registrationKey(definition.name, environment), () => {
        if (inFlight !== null) rerun = true;
        else fire();
      });
      tasks.push(schedule(definition.schedule, fire));
      if (definition.runOnStart === true) {
        fire();
      }
    }
  }

  return {
    async stop() {
      stopping = true;
      for (const task of tasks) {
        task.stop();
      }
      for (const stopWake of stopWalletWakes) stopWake();
      await Promise.all([
        operationWorker.stop(),
        transactionObserver.stop(),
        walletChainWatcher.stop(),
      ]);
    },
  };
}
