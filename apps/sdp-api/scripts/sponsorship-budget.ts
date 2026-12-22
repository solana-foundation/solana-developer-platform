import { z } from "zod";
import { closeDatabasePools, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import {
  SponsorshipBudgetRepository,
  type SponsorshipNetwork,
} from "@/db/repositories/sponsorship-budget.repository";
import { getProcessEnv } from "@/lib/runtime-env";
import { closeAllRedisClients } from "@/runtime/kv-redis";
import { SponsorshipBudgetRedis } from "@/runtime/sponsorship-budget-redis";
import {
  isPolicyControlInSync,
  parseSponsorshipNetwork,
  parseSponsorshipPolicyLimits,
  parseSponsorshipScope,
  toRedisLuaSafePolicyLimits,
} from "@/services/sponsorship-budget-operator";

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

function requireArg(name: string): string {
  const value = readArg(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function parseNetwork(): SponsorshipNetwork {
  return parseSponsorshipNetwork(readArg("network"));
}

// kill must stay dispatchable from memory in an emergency; resume (and set) are
// deliberate writes that must lose to a newer stop, so they carry the version
// read from `status` and the repository compare-and-swaps on it.
const expectedVersionSchema = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number);

function parseExpectedVersion(command: "kill" | "resume" | "set"): number | undefined {
  const text = readArg("expected-version");
  if (command === "kill") {
    if (text !== undefined) throw new Error("kill does not accept --expected-version");
    return undefined;
  }
  const expectedVersion = expectedVersionSchema.safeParse(text);
  if (!expectedVersion.success) {
    throw new Error(
      `${command} requires a non-negative integer --expected-version (the version shown by status; 0 if no policy exists)`
    );
  }
  return expectedVersion.data;
}

async function persistGlobalEnabled(enabled: boolean, expectedVersion: number | undefined) {
  const env = getProcessEnv();
  const repository = new SponsorshipBudgetRepository(getDb(env));
  const network = parseNetwork();
  const policy = await repository.setPolicyEnabled({
    network,
    scopeType: "global",
    scopeId: null,
    enabled,
    operator: requireArg("operator"),
    reason: requireArg("reason"),
    expectedVersion,
  });
  if (!policy) {
    const current = (await repository.listPolicies(network)).find(
      (candidate) => candidate.scopeType === "global" && candidate.scopeId === null
    );
    if (!current) {
      throw new Error("No matching policy exists; use `set` with explicit limits first");
    }
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      throw new Error(
        `Policy version is ${current.version}, not ${expectedVersion}: it changed after ` +
          "the version was read. Re-run status and re-dispatch against the current version."
      );
    }
    console.log(JSON.stringify(current, null, 2));
    return;
  }
  await new SponsorshipBudgetRedis(env).syncPolicy(policy);
  console.log(JSON.stringify(policy, null, 2));
}

async function main() {
  const command = process.argv[2];
  const env = getProcessEnv();
  const repository = new SponsorshipBudgetRepository(getDb(env));

  if (command === "status") {
    const network = parseNetwork();
    const policies = await repository.listPolicies(network);
    const redis = new SponsorshipBudgetRedis(env);
    const status = await Promise.all(
      policies.map(async (policy) => {
        const control = await redis.getPolicyControl(policy);
        return {
          ...policy,
          redisControl: control,
          inSync: isPolicyControlInSync(policy, control),
        };
      })
    );
    const open = await repository.countOpenReservations(network);
    const openReservations = { ...open, total: open.active + open.redisUnsettled };
    console.log(JSON.stringify({ policies: status, openReservations }, null, 2));
    console.log(`open ${network} reservations: ${openReservations.total}`);
    if (status.some((policy) => !policy.inSync)) process.exitCode = 2;
    return;
  }
  if (command === "kill") {
    await persistGlobalEnabled(false, parseExpectedVersion("kill"));
    return;
  }
  if (command === "resume") {
    await persistGlobalEnabled(true, parseExpectedVersion("resume"));
    return;
  }
  if (command !== "set") {
    throw new Error("Usage: sponsorship:budget <status|set|kill|resume> [flags]");
  }

  const network = parseNetwork();
  const { scopeType, scopeId } = parseSponsorshipScope(readArg("scope"), readArg("scope-id"));
  const enabledArg = readArg("enabled") ?? "true";
  if (enabledArg !== "true" && enabledArg !== "false") {
    throw new Error("--enabled must be true or false");
  }
  const limits = toRedisLuaSafePolicyLimits(
    parseSponsorshipPolicyLimits({
      perTransactionLamports: readArg("per-tx-lamports"),
      hourlyLamports: readArg("hourly-lamports"),
      dailyLamports: readArg("daily-lamports"),
    })
  );
  const policy = await repository.upsertPolicy({
    network,
    scopeType,
    scopeId,
    enabled: enabledArg === "true",
    ...limits,
    operator: requireArg("operator"),
    reason: requireArg("reason"),
    expectedVersion: parseExpectedVersion("set"),
  });
  await new SponsorshipBudgetRedis(env).syncPolicy(policy);
  console.log(JSON.stringify(policy, null, 2));
}

runWithSystemDatabaseIdentity("script:sponsorship-budget", main)
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => Promise.all([closeDatabasePools(), closeAllRedisClients()]));
