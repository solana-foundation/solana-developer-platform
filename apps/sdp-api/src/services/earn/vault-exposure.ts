import { currentClusterScope } from "@sdp/rpc/scope";
import {
  addDecimalAmounts,
  compareDecimalAmounts,
  isDecimalString,
  scaleDecimalAmountByBps,
} from "@sdp/solana/amount";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { isEarnTvlFloorExempt } from "@sdp/types/earn-shelf";
import type { EarnProviderId } from "@sdp/types/provider-access";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  type DatabaseClient as AppDb,
  asTransactionalClient,
  type DatabaseExecutor,
  getDb,
} from "@/db/client";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { serviceUnavailable, vaultExposureCapExceeded } from "@/lib/errors";
import { isEarnVolumeCapsEnforced } from "@/lib/feature-flags";
import {
  describeError,
  EARN_VOLUME_CAP_EVALUATED_EVENT,
  logEvent,
} from "@/runtime/money-path-events";
import {
  DEFAULT_VAULT_EXPOSURE_CAP,
  VAULT_EXPOSURE_CAPS,
  type VaultExposureCap,
} from "@/services/earn/vault-exposure-caps";
import type { Env } from "@/types/env";
import { areEarnFiguresFresh } from "./strategy-figure-freshness";

/**
 * ADR 0004, layer 1: SDP-wide exposure per vault, checked at deposit admission.
 *
 * Limits concentration in one vault when enforcement is enabled (EARN-015).
 * The caps and their units live in `vault-exposure-caps.ts`.
 *
 * The cap is decided TWICE per ledgered deposit, on purpose:
 *
 * 1. **Admission** (`assertVaultExposureWithinCap`), after sizing any funding
 *    swap and before building the vault instructions. Reads the ledger.
 * 2. **Ledger write** (`ledgerVaultExposureGate`), under the per-vault
 *    lock before recording a movement or reserving provider execution.
 *    Two deposits can see the same capacity at step 1. This check serializes
 *    their writes so the second sees the first deposit.
 *
 * Both halves emit the same event with a `stage`, so shadow data can tell an
 * early refusal from a race caught at the write.
 *
 * Posture, in the ADR's words:
 * - **Deposits only.** Nothing here is ever consulted on a withdrawal (ADR
 *   0002: exits never trap funds). Only enforcement blocks excess deposits.
 * - **Shadow first.** `EARN_VOLUME_CAPS_ENFORCED` off (the default) evaluates
 *   and emits `sdp_api_earn_volume_cap_evaluated` with `would_block`, and
 *   refuses nothing.
 * - **Fail closed on the inputs, in every mode.** An exposure read that
 *   throws refuses the deposit with a 503, shadow mode included. Same posture
 *   as a database outage today.
 * - **Figures stay internal.** The aggregate spans all tenants' deposits, read
 *   under the system identity. So the 409's `details` carry only
 *   `vaultAddress` and its message is a fixed sentence:
 *   `exposure`, `projected` and `limit` go to the evaluated event and nowhere
 *   else (SOLA9-9). A response that named them handed one tenant SDP's total
 *   position in the vault.
 */

/** Which step evaluated: the admission gate before the build, or the ledger write under its lock. */
export type VaultExposureStage = "admission" | "ledger_write";

export interface VaultExposureKey {
  environment: SdpEnvironment;
  provider: string;
  vaultAddress: string;
}

export interface VaultExposureEvaluation {
  /** True when admitting `amount` would push net deposits past the cap. */
  wouldBlock: boolean;
  /** Which bound decided the verdict, for the internal event. */
  reason: string;
  /** The binding ceiling in deposit-token units; null when the vault is uncapped. */
  limit: string | null;
  /** Net deposits across organizations before this deposit, in deposit-token units. */
  exposure: string;
  /** `exposure + amount`, the figure compared against `limit`. */
  projected: string;
}

/**
 * The cap for one vault: the explicit entry when there is one (including an
 * explicit `null`, which means uncapped), else the platform default. Absence
 * is NOT uncapped; that asymmetry is the whole reason `null` exists.
 */
export function resolveVaultExposureCap(
  cluster: SolanaCluster,
  provider: string,
  vaultAddress: string
): VaultExposureCap | null {
  const byProvider = VAULT_EXPOSURE_CAPS[cluster];
  if (byProvider === undefined || !Object.hasOwn(byProvider, provider)) {
    return DEFAULT_VAULT_EXPOSURE_CAP;
  }
  // SAFETY: `Object.hasOwn` just proved `provider` is a key of this cluster's caps.
  const byVault = byProvider[provider as EarnProviderId];
  if (byVault === undefined || !Object.hasOwn(byVault, vaultAddress)) {
    return DEFAULT_VAULT_EXPOSURE_CAP;
  }
  return byVault[vaultAddress] ?? null;
}

/**
 * The pure verdict. `tvl` is the catalogue's USD figure as a decimal string,
 * or null when the row carries none (devnet rows never do); without one the
 * absolute ceiling stands alone and the reason says so, because a cap that
 * silently became looser is the failure this exists to prevent.
 *
 * `tvlShareExempt` drops the share bound for providers exempt from the TVL floor
 * (`isEarnTvlFloorExempt`): their vaults launch small, so a share of a few
 * dollars would flag every deposit. The absolute ceiling still applies.
 *
 * `wouldBlock` is strict: a deposit landing EXACTLY on the ceiling is admitted.
 */
export function evaluateVaultExposure(input: {
  cap: VaultExposureCap | null;
  exposure: string;
  tvl: string | null;
  amount: string;
  tvlShareExempt?: boolean;
}): VaultExposureEvaluation {
  const projected = addDecimalAmounts(input.exposure, input.amount);
  if (input.cap === null) {
    return {
      wouldBlock: false,
      reason: "uncapped",
      limit: null,
      exposure: input.exposure,
      projected,
    };
  }

  let limit = input.cap.maxAbsolute;
  let reason = "absolute";
  if (input.tvlShareExempt === true) {
    reason = "absolute_tvl_exempt";
  } else if (input.tvl !== null && isDecimalString(input.tvl)) {
    const shareLimit = scaleDecimalAmountByBps(input.tvl, input.cap.maxShareOfTvlBps);
    if (compareDecimalAmounts(shareLimit, limit) < 0) {
      limit = shareLimit;
      reason = "share_of_tvl";
    }
  } else {
    reason = "absolute_tvl_unavailable";
  }

  return {
    wouldBlock: compareDecimalAmounts(projected, limit) > 0,
    reason,
    limit,
    exposure: input.exposure,
    projected,
  };
}

export type ExposureFigures = Pick<
  EarnStrategyRow,
  | "provider"
  | "host_cluster"
  | "environment"
  | "figures_status"
  | "metrics_observed_at"
  | "risk_metadata"
>;

/**
 * The catalogue's TVL for the share bound: `risk_metadata.tvlUsd` when it is a
 * finite non-negative JSON number (the same guard the ranked list applies),
 * else null. Rendered without exponent so it parses as a decimal string.
 */
export function strategyTvlForExposure(strategy: ExposureFigures): string | null {
  if (!areEarnFiguresFresh(strategy, Date.now())) return null;
  const raw = strategy.risk_metadata?.tvlUsd;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  // `String` renders an exponent above 1e21, which then fails the decimal
  // grammar and reads as "no figure" rather than a wrong one.
  const rendered = String(raw);
  return isDecimalString(rendered) ? rendered : null;
}

/**
 * SDP-wide exposure to one vault, in deposit-token units, read from the ledger
 * on every call.
 *
 * The database floors each position at zero. Log a negative result as
 * ledger drift and never let it increase the allowance beyond the cap.
 */
async function readVaultExposure(db: AppDb, key: VaultExposureKey): Promise<string> {
  const value = await createPostgresEarnMovementsRepository(db).sumVaultDepositExposure(key);
  if (isDecimalString(value)) return value;
  // A leading "-" fails the unsigned decimal grammar, which is the one way a
  // SUM over validated amount columns can come back non-decimal.
  logEvent("warn", {
    event: "sdp_api_earn_vault_exposure_negative",
    environment: key.environment,
    provider: key.provider,
    vault_address: key.vaultAddress,
    exposure: value,
  });
  return "0";
}

export interface VaultExposureVerdict {
  evaluation: VaultExposureEvaluation;
  /** Whether a `wouldBlock` verdict refuses (true) or only reports (false). */
  enforced: boolean;
  /** The vault the verdict is about, named on the refusal. */
  key: VaultExposureKey;
}

/**
 * Evaluate the cap for one deposit and ALWAYS emit the evaluated event; the
 * caller decides what to do with the verdict. Throws a 503 when the exposure
 * cannot be read, in every enforcement mode.
 */
export async function assessVaultExposure(input: {
  env: Pick<Env, "EARN_VOLUME_CAPS_ENFORCED">;
  strategy: ExposureFigures & { provider_reference: string };
  amount: string;
  stage: VaultExposureStage;
  readExposure: (key: VaultExposureKey) => Promise<string>;
}): Promise<VaultExposureVerdict> {
  const { strategy, amount, stage } = input;
  const { environment, cluster } = currentClusterScope();
  const enforced = isEarnVolumeCapsEnforced(input.env);
  const cap = resolveVaultExposureCap(cluster, strategy.provider, strategy.provider_reference);
  const tvl = strategyTvlForExposure(strategy);
  const key: VaultExposureKey = {
    environment,
    provider: strategy.provider,
    vaultAddress: strategy.provider_reference,
  };

  let exposure: string;
  try {
    exposure = await input.readExposure(key);
  } catch (error) {
    logEvent("error", {
      event: EARN_VOLUME_CAP_EVALUATED_EVENT,
      cap: "vault_exposure",
      stage,
      environment,
      provider: key.provider,
      vault_address: key.vaultAddress,
      tvl,
      amount,
      enforced,
      ...describeError(error),
      error_message: error instanceof Error ? error.message : String(error),
    });
    // Fail closed on deposits, never on exits (ADR 0004). A cap whose input
    // cannot be read is a cap that cannot be honoured, and admitting on a
    // guess is the one thing the shadow flag must not be able to do.
    throw serviceUnavailable("Vault exposure could not be verified; the deposit was not admitted.");
  }

  const evaluation = evaluateVaultExposure({
    cap,
    exposure,
    tvl,
    amount,
    tvlShareExempt: isEarnTvlFloorExempt(strategy.provider),
  });
  logEvent(evaluation.wouldBlock ? "warn" : "info", {
    event: EARN_VOLUME_CAP_EVALUATED_EVENT,
    cap: "vault_exposure",
    stage,
    environment,
    provider: key.provider,
    vault_address: key.vaultAddress,
    exposure: evaluation.exposure,
    tvl,
    amount,
    projected: evaluation.projected,
    limit: evaluation.limit,
    reason: evaluation.reason,
    would_block: evaluation.wouldBlock,
    enforced,
  });
  return { evaluation, enforced, key };
}

/**
 * The one refusal: a blocking verdict under enforcement is the typed 409;
 * anything else is admitted. Shared by the admission gate and the ledger gate
 * so the two halves cannot disagree on what a verdict means.
 */
function admitOrRefuse(verdict: VaultExposureVerdict): VaultExposureVerdict {
  if (verdict.evaluation.wouldBlock && verdict.enforced) {
    throw vaultExposureCapExceeded(verdict.key.vaultAddress);
  }
  return verdict;
}

/**
 * The admission step: read the ledger, evaluate, emit, and refuse with the
 * typed 409 when the verdict blocks AND caps are enforced. In shadow mode this
 * only ever emits. Never call it on a withdrawal.
 *
 * This is the EARLY half. It runs before the vault instruction build, so a
 * refused caller pays for no simulation or signing. It cannot see a deposit admitted a moment
 * earlier whose row has not landed. The ledger write repeats the decision
 * under a lock (`ledgerVaultExposureGate`).
 */
export async function assertVaultExposureWithinCap(
  env: Env,
  strategy: ExposureFigures & { provider_reference: string },
  amount: string
): Promise<VaultExposureVerdict> {
  const verdict = await assessVaultExposure({
    env,
    strategy,
    amount,
    stage: "admission",
    readExposure: (key) => readVaultExposure(getDb(env), key),
  });
  return admitOrRefuse(verdict);
}

/**
 * Check before recording a deposit for broadcast or reserving its amount
 * in `reserveAsyncEarnDeposit`. An observed transaction bypasses admission.
 * Recording a provider receipt replaces its reservation atomically.
 *
 * Order, and why each step is where it is:
 *
 * 1. The ledger has taken `pg_advisory_xact_lock` on the vault before calling
 *    (`lockVaultDepositWrites`, earn-movements.repository.ts) and re-checked
 *    replay under it. Every writer to this vault, in every process, queues
 *    there until the holder commits or rolls back.
 * 2. Re-read exposure on the SAME connection. READ COMMITTED gives this
 *    statement a fresh snapshot, so the previous holder's committed row is in
 *    the sum; a competing writer that has not yet committed is still queued at
 *    step 1 and will see ours. The aggregate is the SQL function, which widens
 *    its own read, so the tenant-stamped transaction needs no second pooled
 *    connection while it holds the lock (a pool-exhaustion hazard under a
 *    burst to one vault).
 * 3. Evaluate against the catalogue row's cap and TVL, resolved by the identity
 *    the ledger row carries (provider + address + environment). Delisting
 *    preserves the row. If the row or its TVL is missing, only the absolute
 *    ceiling applies, which can be looser than the share limit.
 * 4. Emit with `stage: "ledger_write"`, and refuse or admit by the same rule as
 *    admission. A refusal rolls back the write before SDP can broadcast or
 *    request provider execution.
 *
 * Both checks use the amount recorded in the ledger, in the deposit token.
 * For swap-funded deposits, that amount is the swap's guaranteed output.
 */
export function ledgerVaultExposureGate(
  env: Env,
  input: { provider: string; vaultAddress: string; amount: string }
): (transaction: DatabaseExecutor) => Promise<void> {
  return async (transaction) => {
    // The repositories on THIS connection, so the catalogue read and the
    // aggregate both run inside the locked transaction.
    const db = asTransactionalClient(transaction);
    const strategy = await createPostgresEarnRepository(db).getStrategyByReference({
      provider: input.provider,
      providerReference: input.vaultAddress,
      environment: currentClusterScope().environment,
    });
    const verdict = await assessVaultExposure({
      env,
      strategy: strategy ?? {
        provider: input.provider,
        provider_reference: input.vaultAddress,
        risk_metadata: {},
        host_cluster: currentClusterScope().cluster,
        environment: currentClusterScope().environment,
        metrics_observed_at: null,
        figures_status: "awaiting_metrics",
      },
      amount: input.amount,
      stage: "ledger_write",
      readExposure: (exposureKey) => readVaultExposure(db, exposureKey),
    });
    admitOrRefuse(verdict);
  };
}
