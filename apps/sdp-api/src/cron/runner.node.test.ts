import { RpcTimeoutError, SdpRpcError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import type { CronRunStatus } from "@sdp/types/cron-runs";
import type { TaskOptions } from "node-cron";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  type MockInstance,
  vi,
} from "vitest";
import { z } from "zod";
import { currentDatabaseIdentity, type DatabaseIdentity } from "@/db/identity";
import type { BackgroundRunner } from "@/runtime/background";
import { getLogContext, runWithLogContext } from "@/runtime/logger";
import * as moneyPathEvents from "@/runtime/money-path-events";
import * as transactionObserver from "@/services/jobs/earn-transaction-observer";
import * as observation from "@/services/jobs/observe-earn-transactions";
import * as operationWorker from "@/services/jobs/operation-worker";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { deferred } from "@/test/helpers/deferred";
import { env } from "@/test/helpers/env";
import { installLogLineCapture } from "@/test/helpers/log-lines";
import { required } from "@/test/helpers/required";
import type { Env } from "@/types/env";
import { earnCatalogueSyncCron } from "./earn-catalogue-sync";
import { fireblocksProposalsCron } from "./fireblocks-proposals";
import { pendingTransfersCron } from "./pending-transfers";
import { CRON_RUN_EVENT, type CronRegistration } from "./run-event";
import { assertCronConfig, CRON_DEFINITIONS, type CronHandle, startCron } from "./runner";
import { slackDailyGrowthCron } from "./slack-daily-growth";

interface ScheduledFake {
  expression: string;
  fire: () => void;
  options?: TaskOptions;
  stop: Mock<() => void>;
}

interface RunObservation {
  cron: string;
  environment: SdpEnvironment | null;
  identity: DatabaseIdentity | undefined;
}

interface DiscoveredRegistration extends CronRegistration {
  schedule: string;
  ran: RunObservation[];
}

interface RecordingBackgroundRunner {
  bg: BackgroundRunner;
  runs: Promise<unknown>[];
}

interface Worker extends RecordingBackgroundRunner {
  handle: CronHandle;
  registrations: Map<string, ScheduledFake>;
  discovered: DiscoveredRegistration[];
}

const scheduler = vi.hoisted(() => {
  const tasks: ScheduledFake[] = [];
  return { tasks };
});

vi.mock("node-cron", () => ({
  schedule: (expression: string, fire: () => void, options?: TaskOptions) => {
    const task = { expression, fire, options, stop: vi.fn<() => void>() };
    scheduler.tasks.push(task);
    return task;
  },
}));

const SLOT_DEADLINE_MS = 10 * 60_000;

const observations: RunObservation[] = [];
let logEventSpy: MockInstance<typeof moneyPathEvents.logEvent>;

function openClusterEnvironment(): SdpEnvironment | null {
  try {
    return currentClusterScope().environment;
  } catch (error) {
    if (error instanceof SdpRpcError && error.code === "CLUSTER_SCOPE_MISSING") {
      return null;
    }
    throw error;
  }
}

function recordingBackgroundRunner(): RecordingBackgroundRunner {
  const runs: Promise<unknown>[] = [];
  const bg: BackgroundRunner = {
    run: (promise) => {
      runs.push(promise);
    },
    awaitAll: async () => {
      await Promise.allSettled(runs);
    },
    draining: false,
  };
  return { bg, runs };
}

const loggedRegistrationSchema = z.object({
  cron: z.string(),
  environment: z.enum(SDP_ENVIRONMENTS).nullable(),
});

function lastLoggedRegistration(): CronRegistration {
  const [, payload] = required(logEventSpy.mock.lastCall);
  return loggedRegistrationSchema.parse(payload);
}

function registrationKey(cron: string, environment: SdpEnvironment | null): string {
  return JSON.stringify([cron, environment]);
}

async function startWorker(workerEnv: Env = env): Promise<Worker> {
  const { bg, runs } = recordingBackgroundRunner();
  const handle = required(startCron({ env: workerEnv, bg }));
  await bg.awaitAll();
  const registrations = new Map<string, ScheduledFake>();
  const discovered: DiscoveredRegistration[] = [];
  for (const task of scheduler.tasks) {
    const observed = observations.length;
    task.fire();
    await bg.awaitAll();
    const ran = observations.slice(observed);
    const { cron, environment } = ran.at(-1) ?? lastLoggedRegistration();
    registrations.set(registrationKey(cron, environment), task);
    discovered.push({
      cron,
      environment,
      schedule: task.expression,
      ran,
    });
  }
  logEventSpy.mockClear();
  observations.length = 0;
  return { bg, runs, handle, registrations, discovered };
}

function fire(
  worker: Worker,
  cron: string,
  environment: SdpEnvironment | null
): Promise<unknown>[] {
  const handed = worker.runs.length;
  required(worker.registrations.get(registrationKey(cron, environment))).fire();
  return worker.runs.slice(handed);
}

function runEvents(cron: string, environment: SdpEnvironment | null) {
  return logEventSpy.mock.calls.filter(
    ([, payload]) =>
      payload.event === CRON_RUN_EVENT &&
      payload.cron === cron &&
      payload.environment === environment
  );
}

function slotEvent(cron: string, environment: SdpEnvironment | null, status: CronRunStatus) {
  return { event: CRON_RUN_EVENT, cron, environment, status, monitor: `sdp-api-${cron}` };
}

function okEvent(cron: string, environment: SdpEnvironment | null) {
  return ["info", { ...slotEvent(cron, environment, "ok"), duration_ms: expect.any(Number) }];
}

function deadlineEvent(cron: string, environment: SdpEnvironment | null) {
  return [
    "error",
    {
      ...slotEvent(cron, environment, "error"),
      duration_ms: SLOT_DEADLINE_MS,
      error_name: "CronSlotDeadlineExceededError",
      error_code: "CRON_SLOT_DEADLINE_EXCEEDED",
    },
  ];
}

beforeEach(() => {
  vi.spyOn(transactionObserver, "startEarnTransactionObserver").mockReturnValue({
    wake: () => {},
    stop: async () => {},
  });
  vi.spyOn(operationWorker, "startOperationWorker").mockImplementation(() => ({
    wake: () => {},
    stop: async () => {},
  }));
  scheduler.tasks.length = 0;
  observations.length = 0;
  logEventSpy = vi.spyOn(moneyPathEvents, "logEvent").mockImplementation(() => {});
  for (const definition of CRON_DEFINITIONS) {
    vi.spyOn(definition, "enabled").mockReturnValue(true);
    vi.spyOn(definition, "run").mockImplementation(async () => {
      observations.push({
        cron: definition.name,
        environment: openClusterEnvironment(),
        identity: currentDatabaseIdentity(),
      });
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("startCron", () => {
  it("opens observer and operation consumer scopes through the real runner callbacks", async () => {
    const calls: Array<{
      cron: string | undefined;
      scope: ReturnType<typeof currentClusterScope>;
      identity: DatabaseIdentity | undefined;
    }> = [];
    const capture = async () => {
      await Promise.resolve();
      calls.push({
        cron: getLogContext().cron,
        scope: currentClusterScope(),
        identity: currentDatabaseIdentity(),
      });
    };
    vi.spyOn(observation, "observeEarnTransactions").mockImplementation(async () => {
      await capture();
      return { scanned: 0, saturated: false };
    });
    const worker = await startWorker();
    const observe = required(
      vi.mocked(transactionObserver.startEarnTransactionObserver).mock.lastCall
    )[2];
    const options = required(vi.mocked(operationWorker.startOperationWorker).mock.lastCall)[3];
    await runWithLogContext({ cron: "unrelated-parent" }, async () => {
      await observe("sandbox");
      expect(getLogContext().cron).toBe("unrelated-parent");
      await options.run("production", capture);
      expect(getLogContext().cron).toBe("unrelated-parent");
    });
    expect(calls).toMatchObject([
      {
        cron: "earn-transaction-observer",
        scope: { projectId: null, environment: "sandbox" },
        identity: { kind: "system", component: "cron:earn-transaction-observer" },
      },
      {
        cron: "reconcile-operations",
        scope: { projectId: null, environment: "production" },
        identity: { kind: "system", component: "cron:reconcile-operations" },
      },
    ]);
    await worker.handle.stop();
  });

  it("registers operation recovery in each environment with its own system identity", async () => {
    const worker = await startWorker();
    const registrations = worker.discovered.filter((item) => item.cron === "reconcile-operations");
    expect(registrations).toHaveLength(SDP_ENVIRONMENTS.length);
    expect(
      registrations.map(({ environment, schedule, ran }) => ({ environment, schedule, ran }))
    ).toEqual(
      SDP_ENVIRONMENTS.map((environment) => ({
        environment,
        schedule: "*/2 * * * * *",
        ran: [
          {
            cron: "reconcile-operations",
            environment,
            identity: { kind: "system", component: "cron:reconcile-operations" },
          },
        ],
      }))
    );
    await Promise.all(fire(worker, "reconcile-operations", "sandbox"));
    expect(runEvents("reconcile-operations", "sandbox")).toEqual([]);
    await worker.handle.stop();
  });

  it("keeps Fireblocks polling independent of a failing or overlapping Solana settlement slot", async () => {
    const worker = await startWorker();
    vi.mocked(pendingTransfersCron.run).mockRejectedValueOnce(
      new Error("Solana batch settlement failed")
    );
    const failed = fire(worker, pendingTransfersCron.name, "sandbox");
    expect((await Promise.allSettled(failed))[0]?.status).toBe("rejected");
    const hanging = deferred<void>();
    vi.mocked(pendingTransfersCron.run).mockReturnValueOnce(hanging.promise);
    fire(worker, pendingTransfersCron.name, "sandbox");
    fire(worker, pendingTransfersCron.name, "sandbox");
    vi.mocked(fireblocksProposalsCron.run).mockClear();
    await Promise.all(fire(worker, fireblocksProposalsCron.name, "sandbox"));
    expect(fireblocksProposalsCron.run).toHaveBeenCalledTimes(1);
    expect(
      runEvents(pendingTransfersCron.name, "sandbox").some(
        ([, event]) => event.status === "skipped_overlap"
      )
    ).toBe(true);
    expect(runEvents(fireblocksProposalsCron.name, "sandbox")).toContainEqual(
      okEvent(fireblocksProposalsCron.name, "sandbox")
    );
    hanging.resolve();
    await worker.bg.awaitAll();
    await worker.handle.stop();
  });

  it("registers a cluster definition once per environment inside its scope and a global one once outside any scope", async () => {
    const worker = await startWorker();

    const expected = CRON_DEFINITIONS.flatMap((definition) => {
      const environments: readonly (SdpEnvironment | null)[] =
        definition.scope === "cluster" ? SDP_ENVIRONMENTS : [null];
      return environments.map((environment) => ({
        cron: definition.name,
        environment,
        schedule: definition.schedule,
        scopes: [environment],
      }));
    });
    const registered = worker.discovered.map(({ cron, environment, schedule, ran }) => ({
      cron,
      environment,
      schedule,
      scopes: ran.map((run) => run.environment),
    }));
    expect(registered).toHaveLength(expected.length);
    expect(registered).toEqual(expect.arrayContaining(expected));
    expect(scheduler.tasks.map(({ options }) => options?.timezone)).toEqual(
      scheduler.tasks.map(() => "UTC")
    );
  });

  it.each(["2026-03-07", "2026-03-08", "2026-10-31", "2026-11-01"])(
    "fires the first daily report slot at 15:00 UTC on %s",
    async (day) => {
      vi.useFakeTimers({ now: new Date(`${day}T14:59:59.000Z`) });
      const { schedule } = await vi.importActual<typeof import("node-cron")>("node-cron");
      const worker = await startWorker();
      const registration = required(
        worker.registrations.get(registrationKey(slackDailyGrowthCron.name, null))
      );
      vi.mocked(slackDailyGrowthCron.run).mockClear();
      const task = schedule(registration.expression, registration.fire, registration.options);

      try {
        expect(task.getNextRun()?.toISOString()).toBe(`${day}T15:00:00.000Z`);
        await vi.advanceTimersByTimeAsync(1_010);
        await worker.bg.awaitAll();
        expect(slackDailyGrowthCron.run).toHaveBeenCalledTimes(1);
        expect(task.getNextRun()?.toISOString()).toBe(`${day}T16:00:00.000Z`);
      } finally {
        await task.destroy();
        await worker.handle.stop();
      }
    }
  );

  it("registers no production work on a deployment that admits no production project", async () => {
    const worker = await startWorker({ ...env, SDP_ALLOW_PRODUCTION_PROJECTS: "false" });

    const environments = worker.discovered.map((registration) => registration.environment);
    expect(environments).not.toContain("production");
    expect(environments).toContain("sandbox");
    expect(worker.discovered).toHaveLength(
      CRON_DEFINITIONS.reduce(
        (count, definition) =>
          count + (definition.scope === "cluster" ? SDP_ENVIRONMENTS.length - 1 : 1),
        0
      )
    );
  });

  it("runs every slot under the system database identity named for its definition", async () => {
    const worker = await startWorker();

    const ran = worker.discovered.flatMap((registration) => registration.ran);
    expect(ran).toHaveLength(scheduler.tasks.length);
    expect(ran.map((run) => run.identity)).toEqual(
      ran.map((run) => ({ kind: "system", component: `cron:${run.cron}` }))
    );
  });

  it("logs only disabled for a definition whose enabled decision was false, deciding it once", async () => {
    vi.mocked(earnCatalogueSyncCron.enabled).mockReturnValue(false);
    const worker = await startWorker();

    expect(fire(worker, earnCatalogueSyncCron.name, null)).toEqual([]);
    expect(fire(worker, earnCatalogueSyncCron.name, null)).toEqual([]);

    const disabled = ["info", slotEvent(earnCatalogueSyncCron.name, null, "disabled")];
    expect(runEvents(earnCatalogueSyncCron.name, null)).toEqual([disabled, disabled]);
    expect(earnCatalogueSyncCron.run).not.toHaveBeenCalled();
    expect(earnCatalogueSyncCron.enabled).toHaveBeenCalledExactlyOnceWith(env);
  });

  it("skips a slot while the same registration's run is in flight, and runs the next slot once it settles", async () => {
    const worker = await startWorker();
    const held = deferred<void>();
    vi.mocked(pendingTransfersCron.run).mockImplementationOnce(() => held.promise);
    const name = pendingTransfersCron.name;

    const [first] = fire(worker, name, "production");
    expect(fire(worker, name, "production")).toEqual([]);
    const [sandbox] = fire(worker, name, "sandbox");
    await sandbox;
    held.resolve();
    await first;
    const [next] = fire(worker, name, "production");
    await next;

    expect(runEvents(name, "production")).toEqual([
      ["warn", slotEvent(name, "production", "skipped_overlap")],
      okEvent(name, "production"),
      okEvent(name, "production"),
    ]);
    expect(runEvents(name, "sandbox")).toEqual([okEvent(name, "sandbox")]);
  });

  it("frees a registration whose run outlives the slot deadline, logging it as error, so the next slot starts a new run", async () => {
    vi.useFakeTimers();
    const worker = await startWorker();
    const abandoned = deferred<void>();
    vi.mocked(pendingTransfersCron.run).mockImplementationOnce(() => abandoned.promise);
    const name = pendingTransfersCron.name;

    expect(fire(worker, name, "production")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SLOT_DEADLINE_MS);
    const [next] = fire(worker, name, "production");
    await next;

    expect(runEvents(name, "production")).toEqual([
      deadlineEvent(name, "production"),
      okEvent(name, "production"),
    ]);
  });

  it("keeps a registration owned by its newer run when the run abandoned at the deadline settles", async () => {
    vi.useFakeTimers();
    const worker = await startWorker();
    const abandoned = deferred<void>();
    const successor = deferred<void>();
    vi.mocked(pendingTransfersCron.run)
      .mockImplementationOnce(() => abandoned.promise)
      .mockImplementationOnce(() => successor.promise);
    const name = pendingTransfersCron.name;

    const [abandonedRun] = fire(worker, name, "production");
    await vi.advanceTimersByTimeAsync(SLOT_DEADLINE_MS);
    const [successorRun] = fire(worker, name, "production");
    abandoned.resolve();
    await abandonedRun;
    expect(fire(worker, name, "production")).toEqual([]);
    successor.resolve();
    await successorRun;

    expect(runEvents(name, "production")).toEqual([
      deadlineEvent(name, "production"),
      okEvent(name, "production"),
      ["warn", slotEvent(name, "production", "skipped_overlap")],
      okEvent(name, "production"),
    ]);
  });

  it("logs no deadline error for a run that settled before the slot deadline", async () => {
    vi.useFakeTimers();
    const worker = await startWorker();
    const name = pendingTransfersCron.name;

    const [run] = fire(worker, name, "production");
    await run;
    await vi.advanceTimersByTimeAsync(2 * SLOT_DEADLINE_MS);

    expect(logEventSpy.mock.calls).toEqual([okEvent(name, "production")]);
  });

  it("logs a failed run as error with its name and code, hands the failure to the background runner, and runs the next slot", async () => {
    const worker = await startWorker();
    const timeout = new RpcTimeoutError(30_000);
    vi.mocked(pendingTransfersCron.run).mockRejectedValueOnce(timeout);
    const name = pendingTransfersCron.name;

    const [failed] = fire(worker, name, "sandbox");
    await expect(failed).rejects.toBe(timeout);
    const [next] = fire(worker, name, "sandbox");
    await next;

    expect(runEvents(name, "sandbox")).toEqual([
      [
        "error",
        {
          ...slotEvent(name, "sandbox", "error"),
          duration_ms: expect.any(Number),
          error_name: "RpcTimeoutError",
          error_code: "SOLANA_RPC_ERROR",
        },
      ],
      okEvent(name, "sandbox"),
    ]);
    expect(observations).toEqual([
      {
        cron: name,
        environment: "sandbox",
        identity: { kind: "system", component: `cron:${name}` },
      },
    ]);
  });

  it("runs a runOnStart definition once as soon as it is registered", async () => {
    const { bg, runs } = recordingBackgroundRunner();

    startCron({ env, bg });

    expect(runs).toHaveLength(1);
    await bg.awaitAll();
    expect(observations).toEqual([
      {
        cron: earnCatalogueSyncCron.name,
        environment: null,
        identity: { kind: "system", component: `cron:${earnCatalogueSyncCron.name}` },
      },
    ]);
    expect(runEvents(earnCatalogueSyncCron.name, null)).toEqual([
      okEvent(earnCatalogueSyncCron.name, null),
    ]);
  });

  it("logs disabled at registration for a disabled runOnStart definition and runs nothing", () => {
    vi.mocked(earnCatalogueSyncCron.enabled).mockReturnValue(false);
    const { bg, runs } = recordingBackgroundRunner();

    startCron({ env, bg });

    expect(runs).toEqual([]);
    expect(earnCatalogueSyncCron.run).not.toHaveBeenCalled();
    expect(runEvents(earnCatalogueSyncCron.name, null)).toEqual([
      ["info", slotEvent(earnCatalogueSyncCron.name, null, "disabled")],
    ]);
  });

  it("stops every task, and a slot that fires after stop() does nothing", async () => {
    const worker = await startWorker();

    await worker.handle.stop();

    expect(scheduler.tasks.map((task) => task.stop.mock.calls.length)).toEqual(
      scheduler.tasks.map(() => 1)
    );
    expect(fire(worker, pendingTransfersCron.name, "production")).toEqual([]);
    expect(logEventSpy).not.toHaveBeenCalled();
    expect(observations).toEqual([]);
  });

  it("lets a run in flight at stop() finish through the background runner and log its outcome", async () => {
    const worker = await startWorker();
    const held = deferred<void>();
    vi.mocked(pendingTransfersCron.run).mockImplementationOnce(() => held.promise);
    const name = pendingTransfersCron.name;

    expect(fire(worker, name, "production")).toHaveLength(1);
    await worker.handle.stop();
    held.resolve();
    await worker.bg.awaitAll();

    expect(runEvents(name, "production")).toEqual([okEvent(name, "production")]);
  });
});

describe("a slot's RPC lines", () => {
  const rpc = installClusterRpcStub();
  const lines = installLogLineCapture();

  it("carry the definition's name and no route", async () => {
    rpc.answer("getBlockHeight", 900);
    const worker = await startWorker();
    vi.mocked(pendingTransfersCron.run).mockImplementationOnce(async () => {
      await createClusterRpc().getBlockHeight().send();
    });

    const [run] = fire(worker, pendingTransfersCron.name, "sandbox");
    await run;

    expect(
      lines
        .filter((line) => line.event === "sdp_rpc_attempt" && line.method === "getBlockHeight")
        .map((line) => ({ cron: line.cron, route: line.route, sample_weight: line.sample_weight }))
    ).toEqual([{ cron: pendingTransfersCron.name, sample_weight: 1 }]);
  });
});

describe("DISABLE_CRON", () => {
  it.each(["true", "1", "  TRUE  "])("does not start when DISABLE_CRON is %j", (value) => {
    expect(() => assertCronConfig({ DISABLE_CRON: value })).not.toThrow();
    expect(
      startCron({ env: { ...env, DISABLE_CRON: value }, bg: recordingBackgroundRunner().bg })
    ).toBeNull();
    expect(scheduler.tasks).toEqual([]);
  });

  it("does not start in a Cloud Run service that leaves DISABLE_CRON unset", () => {
    expect(
      startCron({ env: { ...env, K_SERVICE: "sdp-api" }, bg: recordingBackgroundRunner().bg })
    ).toBeNull();
    expect(scheduler.tasks).toEqual([]);
  });

  it.each(["false", "0"])("starts a Cloud Run service that sets DISABLE_CRON to %j", (value) => {
    const cloudRunEnv = { ...env, K_SERVICE: "sdp-api-worker", DISABLE_CRON: value };

    expect(() => assertCronConfig(cloudRunEnv)).not.toThrow();
    expect(startCron({ env: cloudRunEnv, bg: recordingBackgroundRunner().bg })).not.toBeNull();
    expect(scheduler.tasks).not.toEqual([]);
  });

  it("refuses an SDP_ALLOW_PRODUCTION_PROJECTS that is neither true nor false", () => {
    expect(() => assertCronConfig({ SDP_ALLOW_PRODUCTION_PROJECTS: "no" })).toThrow(
      'Invalid SDP_ALLOW_PRODUCTION_PROJECTS: "no"'
    );
  });

  it.each(["treu", "yes", "   "])("refuses DISABLE_CRON %j before scheduling anything", (value) => {
    const message = `Invalid DISABLE_CRON: ${JSON.stringify(value)}`;

    expect(() => assertCronConfig({ DISABLE_CRON: value })).toThrow(message);
    expect(() =>
      startCron({ env: { ...env, DISABLE_CRON: value }, bg: recordingBackgroundRunner().bg })
    ).toThrow(message);
    expect(scheduler.tasks).toEqual([]);
  });
});
