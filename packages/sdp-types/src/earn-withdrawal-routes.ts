import { z } from "zod";
import type { EarnVaultWithdrawalMechanism } from "./earn";

/** When a withdrawal route pays: in its own transaction, or later. */
export const EARN_WITHDRAWAL_SETTLEMENTS = ["instant", "delayed"] as const;
export type EarnWithdrawalSettlement = (typeof EARN_WITHDRAWAL_SETTLEMENTS)[number];

/**
 * Every way SDP takes money out of an Earn strategy, best first. This table is the one place a
 * withdrawal route is declared: the API plans and ranks routes from it, the withdraw request
 * accepts its exit ids, and the dashboard and docs name routes by its ids. A provider joins an
 * existing route by implementing that route's capability in `@sdp/earn`; only a new kind of
 * route adds a row here.
 *
 * - An **exit** pays the owner. `instant` pays in the withdrawal's own transaction. `delayed`
 *   files a request or order that the provider, its operator or a solver pays out later.
 * - A **recovery** gives back what an earlier delayed exit still holds (escrowed shares, a
 *   pending redemption). It pays nothing, so it is never offered beside an exit: only cancelling
 *   that withdrawal (`POST /v1/operations/{id}/cancel`) prepares one.
 *
 * SDP prepares the first exit a withdrawal can take, so instant comes before delayed. The
 * others stay listed in the operation's `terms.options` for a caller who wants one.
 */
export const EARN_WITHDRAWAL_ROUTES = [
  { id: "direct", purpose: "exit", settlement: "instant", label: "Instant withdrawal" },
  { id: "provider_order", purpose: "exit", settlement: "delayed", label: "Provider redemption" },
  {
    id: "operator_redemption",
    purpose: "exit",
    settlement: "delayed",
    label: "Redemption at par",
  },
  { id: "solver_queue", purpose: "exit", settlement: "delayed", label: "Queued withdrawal" },
  {
    id: "recover_expired_escrow",
    purpose: "recovery",
    takesBack: "solver_queue",
    returns: "shares",
    settlement: "instant",
    label: "Cancel withdrawal",
  },
  {
    id: "release_current_redemption",
    purpose: "recovery",
    takesBack: "operator_redemption",
    returns: "intermediate",
    settlement: "instant",
    label: "Cancel withdrawal",
  },
] as const satisfies readonly EarnWithdrawalRouteDefinition[];

interface EarnWithdrawalRouteBase {
  /** Stable id: an exit's option id, and the prefix of a recovery's option ids. */
  readonly id: string;
  /** When the route pays: in its own transaction, or later. */
  readonly settlement: EarnWithdrawalSettlement;
  /** The English name the API returns as an option's `label`. */
  readonly label: string;
}

/** Pays the owner. */
interface EarnWithdrawalExitDefinition extends EarnWithdrawalRouteBase {
  readonly purpose: "exit";
}

/** Gives back what an earlier exit still holds. */
interface EarnWithdrawalRecoveryDefinition extends EarnWithdrawalRouteBase {
  readonly purpose: "recovery";
  /** The delayed exit it takes back. */
  readonly takesBack: EarnVaultWithdrawalMechanism;
  /** What reaches the wallet: the strategy's shares, or the token the redemption was made in. */
  readonly returns: "shares" | "intermediate";
}

/** One row of `EARN_WITHDRAWAL_ROUTES`. */
export type EarnWithdrawalRouteDefinition =
  | EarnWithdrawalExitDefinition
  | EarnWithdrawalRecoveryDefinition;

export type EarnWithdrawalRoute = (typeof EARN_WITHDRAWAL_ROUTES)[number];
export type EarnWithdrawalRouteId = EarnWithdrawalRoute["id"];
export type EarnWithdrawalExitRouteId = Extract<EarnWithdrawalRoute, { purpose: "exit" }>["id"];

/** Each route by its id: the same rows as `EARN_WITHDRAWAL_ROUTES`. */
export const EARN_WITHDRAWAL_ROUTE_BY_ID = Object.fromEntries(
  EARN_WITHDRAWAL_ROUTES.map((route) => [route.id, route])
  // SAFETY: built from every row of the table, keyed by its own id.
) as { readonly [Route in EarnWithdrawalRoute as Route["id"]]: Route };

type EarnWithdrawalExitRoute = Extract<EarnWithdrawalRoute, { purpose: "exit" }>;
type EarnWithdrawalRecoveryRoute = Extract<EarnWithdrawalRoute, { purpose: "recovery" }>;

const EARN_WITHDRAWAL_RECOVERIES: readonly EarnWithdrawalRecoveryRoute[] =
  EARN_WITHDRAWAL_ROUTES.filter(
    (route): route is EarnWithdrawalRecoveryRoute => route.purpose === "recovery"
  );

/**
 * The exits a caller can ask for by name on `POST /v1/earn/withdraw`, in SDP's order. A
 * recovery is never one of them: cancelling the withdrawal it takes back prepares it.
 */
export const EARN_WITHDRAWAL_EXIT_ROUTE_IDS: readonly EarnWithdrawalExitRouteId[] =
  EARN_WITHDRAWAL_ROUTES.filter(
    (route): route is EarnWithdrawalExitRoute => route.purpose === "exit"
  ).map((route) => route.id);

/**
 * The route an operation option takes: its `mechanism`, else its id up to any `:` (a
 * recovery's id carries the request it recovers, `recover_expired_escrow:<requestId>`).
 */
export function earnWithdrawalRouteOf(option: {
  readonly id: string;
  readonly mechanism?: string;
}): EarnWithdrawalRoute | null {
  const id = option.mechanism ?? option.id.split(":", 1)[0];
  return EARN_WITHDRAWAL_ROUTES.find((route) => route.id === id) ?? null;
}

/**
 * What cancelling a withdrawal gives back. Reads the same from the exit being taken back and from
 * the recovery that takes it back; null for an exit nothing can take back.
 */
export function earnWithdrawalReturns(
  route: EarnWithdrawalRoute
): EarnWithdrawalRecoveryRoute["returns"] | null {
  if (route.purpose === "recovery") return route.returns;
  return (
    EARN_WITHDRAWAL_RECOVERIES.find(({ takesBack }) => takesBack === route.id)?.returns ?? null
  );
}

/** The option id of a queued withdrawal's cancellation, which names the request it takes back. */
export function escrowRecoveryOptionId(requestId: string): string {
  return `${EARN_WITHDRAWAL_ROUTE_BY_ID.recover_expired_escrow.id}:${requestId}`;
}

/** The request an option id names ({@link escrowRecoveryOptionId}), or null when it names none. */
export function requestIdOfOption(optionId: string): string | null {
  const separator = optionId.indexOf(":");
  return separator === -1 ? null : optionId.slice(separator + 1);
}

/** Where a route sits in SDP's order, so routes sort best first; an unknown id sorts last. */
export function earnWithdrawalRouteRank(id: string): number {
  const index = EARN_WITHDRAWAL_ROUTES.findIndex((route) => route.id === id);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
}

/** `details.reason` of the 400 a withdrawal answers when the route it tried can't pay now. */
export const EARN_WITHDRAWAL_ROUTE_UNAVAILABLE = "withdrawal_route_unavailable";

/**
 * That 400's `details`: the route that couldn't pay (a vault short of instant liquidity) and
 * the other exits open right now. The caller prepares again naming one of `routes` as `route`;
 * SDP never switches by itself. Other keys, such as the simulation's raw variant, may ride along.
 * Both name exits from the table, so a refusal naming one this build doesn't declare won't parse.
 */
export const earnWithdrawalRouteUnavailableSchema = z.object({
  reason: z.literal(EARN_WITHDRAWAL_ROUTE_UNAVAILABLE),
  route: z.enum(EARN_WITHDRAWAL_EXIT_ROUTE_IDS),
  routes: z.array(z.enum(EARN_WITHDRAWAL_EXIT_ROUTE_IDS)),
});

export type EarnWithdrawalRouteUnavailable = z.infer<typeof earnWithdrawalRouteUnavailableSchema>;
