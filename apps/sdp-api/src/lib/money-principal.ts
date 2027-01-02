import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { currentDatabaseIdentity } from "@/db/identity";
import type { PaymentTransferRow } from "@/db/repositories/payments.repository";
import { AppError } from "@/lib/errors";

/**
 * Who a request or job moves money for (HOO-2099). The signing waists read it
 * when asked to sign a start, from the one admission read they already make,
 * and refuse a principal that is no longer live, does not hold the movement's
 * action, or may not sign with that custody wallet.
 *
 * Handlers never pass a principal, so none can name a more privileged one.
 * Only the entry points that authenticated it establish the ambient identity:
 * the API-key and Clerk auth middleware, the recurring-payment and
 * direct-subscription jobs (as the mandate each collects), and `/pay` (as the
 * payment request its link names).
 * `pnpm check:value-movement` pins {@link runAsMoneyPrincipal} to those files.
 * The pending-proposal worker alone may restore a durable transfer's recorded
 * identity through {@link runAsRecordedMoneyPrincipal}, then read its authority
 * live.
 *
 * - `api_key`: live when active, unexpired and within any rotation deadline;
 *   holds its grants; signs with its wallet scope.
 * - `member`: live while the organization membership is active; starts money
 *   only while still a member of the project; holds its organization role's
 *   actions; signs with every wallet in the project.
 * - `mandate`: a recurring payment (APE-343), admitted by its own row (status,
 *   source wallet), never by whoever created or activated it.
 * - `subscription_mandate`: a direct subscription (PRO-2493), admitted the same
 *   way by its own row and its plan's (status, collector wallet).
 * - `payment_request`: a `/pay` link, admitted by its own open request.
 */
const moneyPrincipalIdSchema = z
  .string()
  .refine((id) => id.trim().length > 0, "A money principal needs an id");

/**
 * The same identity in ambient context and persisted movement rows. Stored
 * identity never includes grants, roles or wallet access; admission reads those
 * live. Parsing preserves the id exactly rather than changing who it names.
 */
export const moneyPrincipalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("api_key"), apiKeyId: moneyPrincipalIdSchema }),
  z.strictObject({ kind: z.literal("member"), userId: moneyPrincipalIdSchema }),
  z.strictObject({ kind: z.literal("mandate"), recurringPaymentId: moneyPrincipalIdSchema }),
  z.strictObject({
    kind: z.literal("subscription_mandate"),
    subscriptionId: moneyPrincipalIdSchema,
  }),
  z.strictObject({ kind: z.literal("payment_request"), paymentRequestId: moneyPrincipalIdSchema }),
]);

export type MoneyPrincipal = Readonly<z.infer<typeof moneyPrincipalSchema>>;

export type MoneyPrincipalKind = MoneyPrincipal["kind"];

const principalStorage = new AsyncLocalStorage<MoneyPrincipal>();

function principalId(principal: MoneyPrincipal): string {
  switch (principal.kind) {
    case "api_key":
      return principal.apiKeyId;
    case "member":
      return principal.userId;
    case "mandate":
      return principal.recurringPaymentId;
    case "subscription_mandate":
      return principal.subscriptionId;
    case "payment_request":
      return principal.paymentRequestId;
    default: {
      const exhaustive: never = principal;
      throw new Error(`Unknown money principal: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** `kind:id`, for refusal events and sponsorship attribution. */
export function describeMoneyPrincipal(principal: MoneyPrincipal): string {
  return `${principal.kind}:${principalId(principal)}`;
}

function samePrincipal(a: MoneyPrincipal, b: MoneyPrincipal): boolean {
  return a.kind === b.kind && principalId(a) === principalId(b);
}

/**
 * Run `fn` as `principal`. Re-entering with the same principal is a no-op; a
 * different one throws, so nothing nested under an authenticated request can
 * swap who it signs for.
 *
 * SECURITY: callable only from the authenticating entry points (see the module
 * comment); adding a caller is a security-reviewed change.
 */
export function runAsMoneyPrincipal<T>(principal: MoneyPrincipal, fn: () => T): T {
  const id = principalId(principal).trim();
  if (!id) {
    throw new AppError("INTERNAL_ERROR", "A money principal needs an id");
  }
  const current = principalStorage.getStore();
  if (current) {
    if (!samePrincipal(current, principal)) {
      throw new AppError("INTERNAL_ERROR", "A money principal is already set for this work");
    }
    return fn();
  }
  return principalStorage.run(Object.freeze({ ...principal }), fn);
}

/**
 * Restore the identity on a durable transfer for trusted pending-proposal recovery.
 * The worker reads grants, membership and wallet scope live after entering; none
 * of that authority is restored from the row. Missing or malformed identity fails
 * closed. Recovery cannot run underneath an authenticated request principal.
 *
 * SECURITY: only the pending-proposal worker may call this entry point, pinned by
 * `check:value-movement`. It also requires that worker's system database identity.
 *
 * @param row - The durable transfer whose original authority is being rechecked.
 * @param fn - Recovery work that re-admits the identity against live authority.
 * @returns The recovery callback's result.
 */
export function runAsRecordedMoneyPrincipal<T>(row: PaymentTransferRow, fn: () => T): T {
  const identity = currentDatabaseIdentity();
  if (identity?.kind !== "system" || identity.component !== "cron:reconcile-custody-proposals") {
    throw new AppError("INTERNAL_ERROR", "Recorded money principals require the recovery worker");
  }
  if (currentMoneyPrincipal() !== null) {
    throw new AppError("INTERNAL_ERROR", "A money principal is already set for this work");
  }
  const principal = moneyPrincipalSchema.safeParse(row.initiated_by_principal);
  if (!principal.success) {
    throw new AppError("INTERNAL_ERROR", "Transfer has no valid recorded money principal");
  }
  return runAsMoneyPrincipal(principal.data, fn);
}

/** The principal the current request or job moves money for, or null outside one. */
export function currentMoneyPrincipal(): MoneyPrincipal | null {
  return principalStorage.getStore() ?? null;
}

/**
 * Who to record as having started a mandate (activated or resumed a recurring
 * payment), from the ambient principal: an API key or a member. Null for the
 * job (a mandate recovering its own operation) and outside any principal, so
 * the stored activator is kept.
 */
export function currentMandateActivator():
  | { apiKeyId: string; userId: null }
  | { apiKeyId: null; userId: string }
  | null {
  const principal = currentMoneyPrincipal();
  switch (principal?.kind) {
    case "api_key":
      return { apiKeyId: principal.apiKeyId, userId: null };
    case "member":
      return { apiKeyId: null, userId: principal.userId };
    default:
      return null;
  }
}
