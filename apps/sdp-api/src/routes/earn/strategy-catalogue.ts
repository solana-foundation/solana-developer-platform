import { isClusterFundableInEnvironment } from "@sdp/earn/support";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnStrategy } from "@sdp/types/earn";
import {
  EARN_SHELF_PROVIDERS,
  earnShelfEntries,
  hasEarnDepositTvl,
  isOnEarnShelf,
} from "@sdp/types/earn-shelf";
import {
  earnDepositSlippagePolicy,
  earnStrategyParticipation,
  earnWithdrawSlippageFloor,
} from "@sdp/types/provider-access";
import type { EarnStrategyRow, ListEarnStrategiesInput } from "@/db/repositories/earn.repository";
import { isEarnHastraDexExitConfigured, isEarnVaultSponsorshipEnabled } from "@/lib/feature-flags";
import { type AppContext, getEarnRepository } from "@/routes/earn/context";
import type { Env } from "@/types/env";
import { pageWindow } from "./handlers/shared";

/**
 * Whether a stored strategy is on the Earn shelf (`@sdp/types/earn-shelf`),
 * with enough reported USD TVL on mainnet. Discovery and new deposits use
 * the same policy; a mainnet preview does not inherit the devnet exemption.
 * Listing a row through `includeCatalogueOnly` never makes it depositable.
 */
export function isStrategyRowOnShelf(
  row: Pick<EarnStrategyRow, "host_cluster" | "provider" | "provider_reference" | "risk_metadata">
): boolean {
  return (
    isOnEarnShelf({
      hostCluster: row.host_cluster,
      provider: row.provider,
      providerReference: row.provider_reference,
    }) && hasEarnDepositTvl({ hostCluster: row.host_cluster, riskMetadata: row.risk_metadata })
  );
}

/**
 * Takes the caller's environment because `fundable` is derived per request, not
 * stored: the catalogue is platform-global and the same row answers differently
 * to a sandbox and a production caller. A mainnet-only provider's row is listed
 * in both and fundable in one — see `hostCluster` in @sdp/types.
 *
 * `feeSponsored` is derived the same way, from the deployment's sponsorship
 * gate: the flag plus the cluster allowlist `resolveVaultSponsorship` reads at
 * execution, answered for the row's own cluster. A row that is not fundable is
 * never sponsored (there is no movement to sponsor), so the two agree.
 *
 * `depositSlippage` is derived per request too: every production deposit
 * carries a share floor, so the field answers for the caller's environment and
 * the row's own cluster exactly as the deposit routes gate
 * (`earnDepositSlippagePolicy`). A row that reads null never meets a build that
 * demands `minSharesOut` — including a devnet Kamino row, whose program cannot
 * enforce one, and an asynchronous next-NAV provider whose on-chain leg
 * deliberately cannot.
 */
export function mapToEarnStrategy(
  row: EarnStrategyRow,
  environment: SdpEnvironment,
  env: Pick<
    Env,
    "EARN_HASTRA_DEX_EXIT_ENABLED" | "EARN_VAULT_FEE_SPONSORSHIP_ENABLED" | "JUPITER_SWAP_API_KEY"
  >
): EarnStrategy {
  const depositSlippage = earnDepositSlippagePolicy(row.provider, environment, row.host_cluster);
  const withdrawalSlippage =
    row.provider === "hastra" && !isEarnHastraDexExitConfigured(env)
      ? null
      : earnWithdrawSlippageFloor(row.provider);
  const fundable = isClusterFundableInEnvironment(row.host_cluster, environment);
  return {
    ...earnStrategyParticipation(row.provider),
    id: row.id,
    provider: row.provider,
    providerReference: row.provider_reference,
    name: row.name,
    sourceKind: row.source_kind,
    underlyingSource: row.underlying_source ?? undefined,
    depositMints: row.deposit_mints,
    shareMint: row.share_mint ?? undefined,
    apyType: row.apy_type,
    currentApy: row.current_apy ?? undefined,
    liquidityTerm: row.liquidity_term,
    redemptionDelayDays: row.redemption_delay_days ?? undefined,
    riskMetadata: row.risk_metadata,
    status: row.status,
    depositSlippage: depositSlippage
      ? { quoteRequired: true, defaultToleranceBps: depositSlippage.defaultToleranceBps }
      : null,
    withdrawalSlippage: withdrawalSlippage
      ? { quoteRequired: true, defaultToleranceBps: withdrawalSlippage.defaultToleranceBps }
      : null,
    hostCluster: row.host_cluster,
    fundable,
    feeSponsored: fundable && isEarnVaultSponsorshipEnabled(env, row.host_cluster),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Lists the cluster's shelf; only discovery's explicit opt-in adds catalogue-only rows. */
export async function readEarnStrategyPage(
  c: AppContext,
  query: {
    page: number;
    pageSize: number;
    cluster?: ListEarnStrategiesInput["hostCluster"];
  } & Pick<
    ListEarnStrategiesInput,
    | "id"
    | "provider"
    | "depositMint"
    | "minApy"
    | "maxApy"
    | "sourceKind"
    | "apyType"
    | "liquidityTerm"
  >,
  options: { includeCatalogueOnly?: boolean } = {}
) {
  const repo = getEarnRepository(c);
  const { environment, cluster: projectCluster } = currentClusterScope();
  // The project's own cluster, unless a dashboard session names one: the
  // Strategies tab's mainnet preview from a sandbox project. API keys cannot
  // (`earnDashboardDiscoveryQuerySchema`). Naming a cluster changes what is
  // listed, never what can take a deposit: a foreign-cluster row arrives
  // `fundable: false`, and every provider mutation checks the same predicate.
  const cluster = query.cluster ?? projectCluster;
  const { rows, total } = await repo.listStrategies({
    environment,
    hostCluster: cluster,
    sourceKind: query.sourceKind,
    apyType: query.apyType,
    liquidityTerm: query.liquidityTerm,
    id: query.id,
    provider: query.provider,
    depositMint: query.depositMint,
    minApy: query.minApy,
    maxApy: query.maxApy,
    // The shelf's exact pairs for this cluster, or, on the catalogue-only
    // opt-in, every indexed row of a shelf provider. Deposit admission checks
    // the shelf again (`isStrategyRowOnShelf`), so the opt-in never widens it.
    ...(options.includeCatalogueOnly
      ? { providers: EARN_SHELF_PROVIDERS }
      : { shelfEntries: earnShelfEntries(cluster) }),
    ...pageWindow(query),
  });
  return { rows, total, environment };
}
