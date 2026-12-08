import { earnDepositEligibilityQuerySchema } from "@sdp/types/earn-deposit-eligibility";
import { serviceUnavailable } from "@/lib/errors";
import { success } from "@/lib/response";
import { type AppContext, requireEarnStrategyForCaller } from "@/routes/earn/context";
import { assertVaultDepositAdmissible } from "@/routes/earn/handlers/admission";
import { parseQuery } from "@/routes/earn/handlers/shared";
import { readVaultDepositEligibility } from "@/services/earn/deposit-eligibility";
import { resolveEarnExecutionClient } from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import {
  assertCustodyWalletExecutable,
  earnOperationActor,
  resolveStrategySource,
} from "./prepare";

/** Authenticated, metered advisory read. It never prepares or authorizes a transfer. */
export async function getEarnDepositEligibility(c: AppContext) {
  const query = parseQuery(c, earnDepositEligibilityQuerySchema);
  const actor = earnOperationActor(c);
  const { strategy } = await requireEarnStrategyForCaller(c, query.strategyId);
  const source = await resolveStrategySource(c, actor, { walletId: query.walletId });
  // The wallet lookup above returns every active wallet, including one whose
  // custody provider was disabled. Share preparation's runtime check before
  // the issuer is called, so this read never approves a wallet that
  // preparation immediately rejects.
  assertCustodyWalletExecutable(source);
  const provider = await assertVaultDepositAdmissible(c, strategy);
  const client = resolveEarnExecutionClient(c.env, provider, createVaultDeadline());
  if (client === null) throw serviceUnavailable("This deposit provider is unavailable");
  const verdict = await readVaultDepositEligibility(
    client,
    earnRuntime(c.env),
    { providerReference: strategy.provider_reference, owner: source.ownerAddress },
    { organizationId: actor.organizationId, projectId: actor.projectId, database: c.env }
  );
  c.header("Cache-Control", "no-store");
  return success(c, verdict);
}
