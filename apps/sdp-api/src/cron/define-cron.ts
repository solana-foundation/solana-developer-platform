import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { Env } from "@/types/env";

/**
 * What a Cron Definition does to money (HOO-1955).
 *
 * - `starts`: can sign or pay out something new. Admission is enforced where the money moves,
 *   not here: the custody signer and fee sponsor decide on the movement they are handed, and a
 *   start that signs nothing calls `assertMoneyStartAdmitted` (`lib/money-admission.ts`). The
 *   definitions test pins the list of `starts` crons, so a new one is reviewed for admission.
 * - `finishes`: completes movement already signed or funded, a Money Exit. Its `enabled` is
 *   always true: switching it off would strand money (ADR 0002).
 * - `observes`: reads, reconciles bookkeeping, or cleans up. Moves nothing.
 */
const CRON_MONEY_EFFECTS = ["starts", "finishes", "observes"] as const;

type CronMoneyEffect = (typeof CRON_MONEY_EFFECTS)[number];

/** Runtime ports injected into wake-only definitions by the cron runner. */
export interface CronRunContext {
  wakeOperations(environment: SdpEnvironment): void;
}

/**
 * One named piece of recurring background work, run by the Worker (ADR 0011).
 *
 * - `name` is the stable identity Loki and the sdp-infra alerts match on.
 * - `schedule` is a cron expression evaluated in UTC.
 * - `scope: "cluster"` registers the definition once per Environment, each registration inside
 *   its own cluster scope, so `run` selects only that Environment's rows and reads the chain
 *   through `createClusterRpc()` (ADR 0007). `scope: "global"` registers it once, outside any
 *   cluster scope.
 * - `enabled` is decided once, when the Worker registers the definition.
 * - `runOnStart` also runs one slot as soon as the Worker registers the definition.
 */
export type CronDefinition = {
  name: string;
  schedule: string;
  scope: "global" | "cluster";
  effect: CronMoneyEffect;
  enabled: (env: Env) => boolean;
  runOnStart?: boolean;
} & (
  | { wakeupOnly: true; run: (env: Env, context: CronRunContext) => Promise<void> }
  | { wakeupOnly?: false; run: (env: Env) => Promise<void> }
);

/**
 * Declare a Cron Definition. The runner registers it; the definition only says what it is.
 *
 * @param definition - The definition.
 * @returns The same definition.
 */
export function defineCron<const T extends CronDefinition>(definition: T): T {
  return definition;
}

/** `enabled` for a definition that runs in every deployment. */
export function alwaysEnabled(): boolean {
  return true;
}
