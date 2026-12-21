import { serviceUnavailable } from "@/lib/errors";
import { success } from "@/lib/response";
import type { ValidatedContext } from "@/middleware/validate";
import { requireEarnStrategyForCaller } from "@/routes/earn/context";
import { assertVaultDepositAdmissible } from "@/routes/earn/handlers/admission";
import { custodyExecutionProfile } from "@/services/custody/execution-mode";
import { custodyProviderMaxTransactionVersion } from "@/services/custody/transaction-version";
import { readVaultDepositEligibility } from "@/services/earn/deposit-eligibility";
import { checkDepositSwapRoutes } from "@/services/earn/deposit-swap-routes";
import { resolveEarnExecutionClient } from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import {
  assertCustodyWalletExecutable,
  earnOperationActor,
  resolveStrategySource,
} from "./prepare";
import type { earnDepositEligibilityQuerySchema } from "./read-schemas";

/** Authenticated, metered advisory read. It never prepares or authorizes a transfer. */
export async function getEarnDepositEligibility(
  c: ValidatedContext<{ query: typeof earnDepositEligibilityQuerySchema }>
) {
  const query = c.req.valid("query");
  const actor = earnOperationActor(c);
  const { strategy } = await requireEarnStrategyForCaller(c, query.strategyId);
  const source = await resolveStrategySource(c, actor, { walletId: query.walletId });
  // The wallet lookup above returns every active wallet, including one whose
  // custody provider was disabled. Share preparation's runtime check before
  // the issuer is called, so this read never approves a wallet that
  // preparation immediately rejects.
  assertCustodyWalletExecutable(source);
  const provider = await assertVaultDepositAdmissible(c, strategy);
  const deadline = createVaultDeadline();
  const client = resolveEarnExecutionClient(c.env, provider, deadline);
  if (client === null) throw serviceUnavailable("This deposit provider is unavailable");
  const verdict = await readVaultDepositEligibility(
    client,
    earnRuntime(c.env),
    { providerReference: strategy.provider_reference, owner: source.ownerAddress },
    { organizationId: actor.organizationId, projectId: actor.projectId, database: c.env }
  );
  const dashboard = actor.auth.authType === "clerk";
  const routes =
    dashboard && verdict.eligible && query.swapMints && source.wallet
      ? await checkDepositSwapRoutes(c.env, {
          client,
          execution: custodyExecutionProfile(source.wallet.provider, "earn.deposit"),
          providerReference: strategy.provider_reference,
          depositMint: strategy.deposit_mints[0],
          requested: query.swapMints.split(","),
          deadline,
          allowedVersion: custodyProviderMaxTransactionVersion(source.wallet.provider),
        })
      : undefined;
  c.header("Cache-Control", "no-store");
  // Only a dashboard session that passed the project and wallet checks above
  // can see why this fund is blocked. API keys get the generic verdict.
  return success(c, {
    eligible: verdict.eligible,
    reason: verdict.reason,
    swapMints: routes?.swapMints,
    unverifiedSwapMints: routes?.unavailable,
    ...(!verdict.eligible && dashboard && { restriction: verdict.restriction }),
  });
}
