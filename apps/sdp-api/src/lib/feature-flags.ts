import { KORA_ENV_KEYS } from "@sdp/fee-payment";
import type { FeePaymentEnv } from "@sdp/fee-payment/port";
import { CUSTODY_MODES, type CustodyMode, type CustodyProvider } from "@sdp/types/custody";
import type { MovementOf } from "@sdp/types/movements";
import type { EarnProviderId, RampProviderId } from "@sdp/types/provider-access";
import {
  isCustodyProviderInReleaseChannel,
  isModuleInReleaseChannel,
  isRampProviderInReleaseChannel,
  resolveSdpReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpModule,
  type SdpRampProviderMaturity,
} from "@sdp/types/release-channels";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { Env } from "@/types/env";

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * Whether the deployment's release channel (`SDP_RELEASE_CHANNEL`, see `@sdp/types` release channels)
 * includes `module`. Where a module also has a flag below, the release channel only caps:
 * the flag still has to be on, and it can never bring back a module the release channel
 * leaves out.
 */
export function isModuleAvailable(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  module: SdpModule,
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  return isModuleInReleaseChannel(
    resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL),
    module,
    rampProviderMaturity
  );
}

/**
 * Whether the deployment's release channel offers custody `provider` in `mode`.
 * The one predicate every custody gate calls; the stage maps are the
 * `@sdp/types/release-channels` constants, so tests override them by mocking
 * that module.
 *
 * @param env - Process environment naming the release channel.
 * @param provider - The custody provider.
 * @param mode - The custody mode the provider is used in.
 * @returns True when the (provider, mode) pair is in the release channel.
 */
export function isCustodyProviderAvailable(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  provider: CustodyProvider,
  mode: CustodyMode
): boolean {
  return isCustodyProviderInReleaseChannel(
    resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL),
    provider,
    mode
  );
}

/**
 * Whether the deployment's release channel offers custody `provider` in at least one
 * custody mode, which is when its public API document names the provider.
 *
 * @param env - Process environment naming the release channel.
 * @param provider - The custody provider.
 * @returns True when some (provider, mode) pair is in the release channel.
 */
export function isCustodyProviderOffered(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  provider: CustodyProvider
): boolean {
  return CUSTODY_MODES.some((mode) => isCustodyProviderAvailable(env, provider, mode));
}

/** Whether the deployment's release channel includes ramp `provider` (see `SDP_RAMP_PROVIDER_MATURITY`). */
export function isRampProviderAvailable(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  provider: RampProviderId,
  rampProviderMaturity: SdpRampProviderMaturity
): boolean {
  return isRampProviderInReleaseChannel(
    resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL),
    provider,
    rampProviderMaturity
  );
}

/**
 * Boot check: every deployment names a known release channel, so a forgotten variable
 * or a typo fails at startup instead of shipping every module. It does not read
 * `ENVIRONMENT`, so a job with a missing or wrong `ENVIRONMENT` is checked too.
 */
export function assertSdpReleaseChannelConfigured(env: Pick<Env, "SDP_RELEASE_CHANNEL">): void {
  resolveSdpReleaseChannel(env.SDP_RELEASE_CHANNEL);
}

export function isEarnEnabled(env: Pick<Env, "SDP_RELEASE_CHANNEL">): boolean {
  return isModuleAvailable(env, "earn", SDP_RAMP_PROVIDER_MATURITY);
}

/** Whether the deployment's release channel offers direct subscriptions (PRO-2493). */
export function isSubscriptionsEnabled(env: Pick<Env, "SDP_RELEASE_CHANNEL">): boolean {
  return isModuleAvailable(env, "subscriptions", SDP_RAMP_PROVIDER_MATURITY);
}

/**
 * Whether the rollout switch for Hastra's optional PRIME -> wYLDS -> Jupiter
 * -> USDC exit is on. Off by default, so par redemption is Hastra's only route.
 * When on, this instant exit becomes the route SDP prepares first (ADR 0013)
 * and operator-settled par redemption stays independent, one `route` away.
 */
export function isEarnHastraDexExitEnabled(
  env: Pick<Env, "EARN_HASTRA_DEX_EXIT_ENABLED">
): boolean {
  return isTruthyFlag(env.EARN_HASTRA_DEX_EXIT_ENABLED);
}

/**
 * Whether this deployment can actually offer the optional Hastra DEX rail.
 * The rollout switch is the product decision; the Jupiter key is the runtime
 * prerequisite. Keeping both here prevents withdrawal-options and strategy
 * metadata from advertising a route whose builder cannot authenticate.
 */
export function isEarnHastraDexExitConfigured(
  env: Pick<Env, "EARN_HASTRA_DEX_EXIT_ENABLED" | "JUPITER_SWAP_API_KEY">
): boolean {
  return (
    isEarnHastraDexExitEnabled(env) &&
    typeof env.JUPITER_SWAP_API_KEY === "string" &&
    env.JUPITER_SWAP_API_KEY.trim().length > 0
  );
}

/**
 * Whether this deployment prepares withdrawals paid out in another stablecoin. Off by default.
 * A payout swap settles correctly only on revisions that add its input back (0318), and
 * production moves API traffic before the workers, so this stays off until every API and
 * worker revision that can settle a withdrawal is one that knows payout swaps. The Jupiter
 * key is the runtime prerequisite, as for the Hastra exit.
 */
export function isEarnPayoutSwapConfigured(
  env: Pick<Env, "EARN_PAYOUT_SWAP_ENABLED" | "JUPITER_SWAP_API_KEY">
): boolean {
  return (
    isTruthyFlag(env.EARN_PAYOUT_SWAP_ENABLED) &&
    typeof env.JUPITER_SWAP_API_KEY === "string" &&
    env.JUPITER_SWAP_API_KEY.trim().length > 0
  );
}

type EarnSwapSponsorshipFlag =
  | "EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED"
  | "EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED";

type EarnProviderSponsorshipFlag =
  | "EARN_JUPITER_LEND_SPONSORSHIP_ENABLED"
  | "EARN_HASTRA_SPONSORSHIP_ENABLED"
  | "EARN_PLUME_SPONSORSHIP_ENABLED"
  | "EARN_VEDA_SPONSORSHIP_ENABLED";

/** Deployment configuration used to select the fee payer for Earn. */
export type EarnVaultSponsorshipEnv = Pick<
  Env,
  "EARN_VAULT_FEE_SPONSORSHIP_ENABLED" | EarnProviderSponsorshipFlag | EarnSwapSponsorshipFlag
> &
  FeePaymentEnv;

/**
 * Mainnet rollout scope. Keep new paths off until Kora covers their full
 * program set and Security approves the payment policy (PRO-2664).
 */
const MAINNET_EARN_SPONSORSHIP: readonly {
  provider: EarnProviderId;
  movements: readonly MovementOf<"earn">[];
  requires?: EarnProviderSponsorshipFlag;
  swapRequires?: EarnSwapSponsorshipFlag;
}[] = [
  {
    provider: "kamino",
    movements: ["earn.deposit", "earn.withdraw"],
    swapRequires: "EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED",
  },
  {
    provider: "jupiter_lend",
    movements: ["earn.deposit", "earn.withdraw"],
    requires: "EARN_JUPITER_LEND_SPONSORSHIP_ENABLED",
    swapRequires: "EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED",
  },
  // No swap flag: a swap-funded deposit or a swap payout stays wallet-paid. Par requests
  // and Veda first deposits prefund owner rent, which needs Kora's system transfer
  // authority; the sponsor waist caps that transfer (`sponsor-lamport-transfers.ts`).
  {
    provider: "hastra",
    movements: ["earn.deposit", "earn.queued_withdraw_request", "earn.queued_withdraw_cancel"],
    requires: "EARN_HASTRA_SPONSORSHIP_ENABLED",
  },
  {
    provider: "plume",
    movements: ["earn.deposit", "earn.withdraw"],
    requires: "EARN_PLUME_SPONSORSHIP_ENABLED",
  },
  {
    provider: "veda",
    movements: [
      "earn.deposit",
      "earn.withdraw",
      "earn.queued_withdraw_request",
      "earn.queued_withdraw_cancel",
    ],
    requires: "EARN_VEDA_SPONSORSHIP_ENABLED",
  },
];

/**
 * Select sponsorship in the movement's cluster. A transaction with a swap leg
 * (a swap-funded deposit, or a withdrawal paid out in another stablecoin) has
 * its own eligibility because it includes an additional route.
 * The signing boundary applies project authorization and spend limits.
 */
export function isEarnVaultSponsorshipEnabled(
  env: EarnVaultSponsorshipEnv,
  scope: {
    cluster: SolanaCluster;
    provider: EarnProviderId | undefined;
    movement: MovementOf<"earn">;
    swapLeg?: boolean;
  }
): boolean {
  if (scope.provider === undefined) return false;
  if (!isTruthyFlag(env.EARN_VAULT_FEE_SPONSORSHIP_ENABLED)) return false;
  if (!env[KORA_ENV_KEYS[scope.cluster].serviceUrl]?.trim()) return false;
  // A swap leg funds a deposit or pays out a direct withdrawal; both use the provider's swap flag.
  if (scope.swapLeg && scope.movement !== "earn.deposit" && scope.movement !== "earn.withdraw")
    return false;
  if (scope.cluster === "devnet") return !scope.swapLeg;

  return MAINNET_EARN_SPONSORSHIP.some(
    ({ provider, movements, requires, swapRequires }) =>
      provider === scope.provider &&
      movements.includes(scope.movement) &&
      (!requires || isTruthyFlag(env[requires])) &&
      (!scope.swapLeg || (swapRequires !== undefined && isTruthyFlag(env[swapRequires])))
  );
}

/**
 * Whether the Earn volume caps (ADR 0004) REFUSE, or only observe.
 *
 * Off (the default) is SHADOW MODE: every cap still evaluates on every deposit
 * admission and emits `sdp_api_earn_volume_cap_evaluated` with `would_block`,
 * but nothing is refused and no preview reports a blocking issue. Defaults
 * are set from that shadow data, then this flips. Deliberately a plain
 * truthy flag with no cluster narrowing, unlike sponsorship: a cap is a
 * platform posture, not a per-cluster capability, and the caps themselves
 * are already keyed by cluster in `services/earn/vault-exposure-caps.ts`.
 *
 * Fail-closed reads of the cap INPUTS do not consult this: an exposure read
 * that throws refuses the deposit in shadow mode too (ADR 0004, "fail closed
 * on deposits, never on exits").
 */
export function isEarnVolumeCapsEnforced(env: Pick<Env, "EARN_VOLUME_CAPS_ENFORCED">): boolean {
  return isTruthyFlag(env.EARN_VOLUME_CAPS_ENFORCED);
}
