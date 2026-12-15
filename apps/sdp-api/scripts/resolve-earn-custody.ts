import { readFileSync } from "node:fs";
import { closeDatabasePools } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { getProcessEnv } from "@/lib/runtime-env";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { closeAllRedisClients } from "@/runtime/kv-redis";
import {
  custodyResolutionSchema,
  resolveEarnCustodyExecution,
} from "@/services/earn/custody-resolution";

async function main(): Promise<void> {
  if (process.argv.length !== 2 || process.stdin.isTTY)
    throw new Error("Provide one reviewed custody resolution as JSON on standard input");
  const input = custodyResolutionSchema.parse(JSON.parse(readFileSync(0, "utf8")));
  const result = await runInEnvironmentClusterScope(input.environment, () =>
    resolveEarnCustodyExecution(getProcessEnv(), input)
  );
  console.log(JSON.stringify(result));
}

runWithSystemDatabaseIdentity("script:resolve-earn-custody", main)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Custody resolution failed");
    process.exitCode = 1;
  })
  .finally(() => Promise.all([closeDatabasePools(), closeAllRedisClients()]));
