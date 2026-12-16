import { readFileSync } from "node:fs";
import { closeDatabasePools } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { getProcessEnv } from "@/lib/runtime-env";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { closeAllRedisClients } from "@/runtime/kv-redis";
import { recoveryReviewRequest } from "@/services/earn/redemption-release-approval";
import {
  parseRedemptionReleaseRecoveryArgs,
  recoverCurrentRedemptionRelease,
} from "@/services/earn/redemption-release-recovery";

async function main(): Promise<void> {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "--print-review") {
    console.log(JSON.stringify(recoveryReviewRequest(parseRedemptionReleaseRecoveryArgs(args))));
    return;
  }
  const [runId, ...fields] = args;
  if (mode !== "--approval-run" || !runId || process.stdin.isTTY)
    throw new Error(
      "Provide --approval-run RUN_ID and the dispatcher's GitHub credential on stdin"
    );
  const credential = { runId, token: readFileSync(0, "utf8").trim() };
  const input = parseRedemptionReleaseRecoveryArgs(fields);
  const result = await runInEnvironmentClusterScope(input.environment, () =>
    recoverCurrentRedemptionRelease(getProcessEnv(), input, credential)
  );
  console.log(JSON.stringify(result));
}

runWithSystemDatabaseIdentity("script:recover-redemption-release", main)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => Promise.all([closeDatabasePools(), closeAllRedisClients()]));
