import { z } from "zod";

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
 *   pending redemption). It pays nothing, so SDP never prepares one unless the caller picks it.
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
    settlement: "instant",
    label: "Recover expired escrowed shares",
  },
  {
    id: "release_current_redemption",
    purpose: "recovery",
    settlement: "instant",
    label: "Release current pending redemption",
  },
] as const satisfies readonly EarnWithdrawalRouteDefinition[];

/** One row of `EARN_WITHDRAWAL_ROUTES`. */
export interface EarnWithdrawalRouteDefinition {
  /** Stable id: an exit's option id, and the prefix of a recovery's option ids. */
  readonly id: string;
  /** Whether the route pays the owner (`exit`) or gives back held assets (`recovery`). */
  readonly purpose: "exit" | "recovery";
  /** When the route pays: in its own transaction, or later. */
  readonly settlement: EarnWithdrawalSettlement;
  /** The English name the API returns as an option's `label`. */
  readonly label: string;
}

export type EarnWithdrawalRoute = (typeof EARN_WITHDRAWAL_ROUTES)[number];
export type EarnWithdrawalRouteId = EarnWithdrawalRoute["id"];
export type EarnWithdrawalExitRouteId = Extract<EarnWithdrawalRoute, { purpose: "exit" }>["id"];

/**
 * Compile-time pin for ADR 0013's table order: the instant exit leads, every other exit is
 * delayed, and recoveries follow every exit. The planner ranks by this table and
 * `selectStrategyWithdrawal` prepares the first open exit, so a reordering that would change
 * SDP's default route fails this type check instead. Adding a route updates the pin on
 * purpose; see `docs/verification/earn-withdrawal-route-selection.md`.
 */
type RouteTableOrderPin = typeof EARN_WITHDRAWAL_ROUTES extends readonly [
  { readonly id: "direct"; readonly purpose: "exit"; readonly settlement: "instant" },
  { readonly id: "provider_order"; readonly purpose: "exit"; readonly settlement: "delayed" },
  { readonly id: "operator_redemption"; readonly purpose: "exit"; readonly settlement: "delayed" },
  { readonly id: "solver_queue"; readonly purpose: "exit"; readonly settlement: "delayed" },
  {
    readonly id: "recover_expired_escrow";
    readonly purpose: "recovery";
    readonly settlement: "instant";
  },
  {
    readonly id: "release_current_redemption";
    readonly purpose: "recovery";
    readonly settlement: "instant";
  },
]
  ? true
  : never;

/** True while `EARN_WITHDRAWAL_ROUTES` keeps ADR 0013's best-first order; see above. */
export const EARN_WITHDRAWAL_ROUTE_ORDER_PINNED: RouteTableOrderPin = true;

/** Each route by its id: the same rows as `EARN_WITHDRAWAL_ROUTES`. */
export const EARN_WITHDRAWAL_ROUTE_BY_ID = Object.fromEntries(
  EARN_WITHDRAWAL_ROUTES.map((route) => [route.id, route])
  // SAFETY: built from every row of the table, keyed by its own id.
) as { readonly [Route in EarnWithdrawalRoute as Route["id"]]: Route };

type EarnWithdrawalExitRoute = Extract<EarnWithdrawalRoute, { purpose: "exit" }>;

/**
 * The exits a caller can ask for by name on `POST /v1/earn/withdraw`, in SDP's order. A
 * recovery is never requested up front: SDP offers it with the position's live obligation.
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
