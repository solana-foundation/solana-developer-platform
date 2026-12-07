/**
 * SDP's one withdrawal routing rule (ADR 0013), isolated as a pure decision
 * core. `selectStrategyWithdrawal` in `strategy-queued-operations.service.ts`
 * turns these decisions into its selections, refusals and logs; nothing here
 * throws, logs, reads state or touches a provider, so the rule is verified
 * end to end with LemmaScript (`lsc check
 * apps/sdp-api/src/services/earn/withdrawal-routing.ts`, Dafny backend).
 *
 * The verified invariant, for every provider and every caller:
 *
 * 1. A route the caller names is honored exactly — prepared when it is open,
 *    refused with its own answer when it is not. Routing never switches to a
 *    different route on the caller's behalf.
 * 2. What SDP prepares on its own is never a recovery: recoveries pay nothing
 *    and wait for the caller to choose. Given a plan whose exit choices are
 *    not recoveries (the planner builds them with the literals `"direct"` and
 *    `"queued"` only), a prepared choice is never of recovery kind, and with
 *    recoveries on record the decision is always "choose" (or a 503-shaped
 *    unreadable outcome), never a preparation.
 * 3. On its own SDP prepares the FIRST open exit in the plan's order — the
 *    planner sorts exits best first, instant before delayed — and passes over
 *    closed exits, reporting each one it stepped over. An exit SDP could not
 *    read is never passed over: that decision stops with it, so an outage
 *    never silently moves anyone onto a slower route.
 *
 * The plan is seen through minimal views (`RoutableChoice`, `RoutablePlan`),
 * so verification carries no build payload. Two well-formedness requirements
 * (`selectWithdrawalRoute`) are maintained by the planner's construction, not
 * trusted to luck: exit choices are never of recovery kind and recovery
 * choices always are.
 */

/** What routing needs to know about one preparable choice. */
export interface RoutableChoice {
  /** The choice's option id: an exit's route id, or a recovery's `route:requestId`. */
  readonly id: string;
  /** Which builder prepares it. Exit choices are `"direct"` or `"queued"`. */
  readonly kind: "direct" | "queued" | "recovery";
}

/** What planning found for one exit, as routing sees it. */
export type RoutableExitOutcome =
  | { readonly status: "open"; readonly choice: RoutableChoice }
  | { readonly status: "closed"; readonly reason: string | null }
  | { readonly status: "unreadable" };

/** The open arm of `RoutableExitOutcome`. */
type OpenRoutableExitOutcome = Extract<RoutableExitOutcome, { status: "open" }>;

/** One exit the strategy offers, as routing sees it. */
export interface RoutableExit {
  readonly route: { readonly id: string };
  readonly outcome: RoutableExitOutcome;
}

/** The exits and recoveries one withdrawal could take, as routing sees it. */
export interface RoutablePlan {
  /** Exits the strategy's capabilities offer, best first. */
  readonly exits: readonly RoutableExit[];
  /** Recoveries on record. They pay nothing, so the caller always picks one. */
  readonly recoveries: readonly RoutableChoice[];
}

/** A closed exit SDP passed over, for the caller to log. */
export interface PassedClosedExit {
  readonly routeId: string;
  readonly reason: string | null;
}

/** A declared withdrawal route, as routing sees it. */
export interface NamedRouteView {
  readonly id: string;
  readonly label: string;
  readonly purpose: "exit" | "recovery";
}

/**
 * The route a caller named: its request id (a recovery's lookup key) and the
 * route the route table resolved it to, or null when it named no declared route.
 */
export interface NamedRoute {
  readonly requestId: string;
  readonly route: NamedRouteView | null;
}

/**
 * What routing decided. Refusals are data, not throws: the caller turns them
 * into its 400s and 503s and logs the exits it stepped over.
 */
export type WithdrawalRouteDecision =
  | {
      readonly outcome: "prepare";
      /** The choice to prepare, from this plan's exits or recoveries. */
      readonly choice: RoutableChoice;
      /** Every other open exit's choice, in the plan's order. */
      readonly alternatives: readonly RoutableChoice[];
      /** Closed exits SDP passed over to reach this, in the plan's order. */
      readonly passedClosed: readonly PassedClosedExit[];
    }
  | {
      readonly outcome: "choose";
      /** Every open exit's choice, then the recoveries on record. */
      readonly choices: readonly RoutableChoice[];
    }
  | {
      readonly outcome: "unreadable";
      /** The first exit in the plan's order whose outcome is unreadable. */
      readonly exitIndex: number;
      readonly passedClosed: readonly PassedClosedExit[];
    }
  | {
      readonly outcome: "all-closed";
      readonly passedClosed: readonly PassedClosedExit[];
    }
  | { readonly outcome: "unknown-route" }
  | { readonly outcome: "recovery-gone" }
  | {
      readonly outcome: "no-such-exit";
      /** The named route's label, for the "strategy has no such route" answer. */
      readonly label: string;
    }
  | {
      readonly outcome: "exit-closed";
      /** The named route's label, for the "isn't available right now" answer. */
      readonly label: string;
      readonly reason: string | null;
    }
  | { readonly outcome: "named-unreadable"; readonly exitIndex: number };

/** The plan's open exit choices, in the plan's order. */
function openChoices(plan: RoutablePlan): RoutableChoice[] {
  //@ verify
  //@ pure
  //@ ensures forall(a: nat, a < \result.length ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice === \result[a]))
  return plan.exits
    .filter(
      (planned): planned is RoutableExit & { outcome: OpenRoutableExitOutcome } =>
        planned.outcome.status === "open"
    )
    .map((planned) => planned.outcome.choice);
}

/**
 * SDP's one withdrawal routing rule. See the module header for the invariant;
 * the plan's order is the planner's `instant before delayed` sort.
 */
export function selectWithdrawalRoute(
  plan: RoutablePlan,
  named: NamedRoute | undefined
): WithdrawalRouteDecision {
  //@ verify
  //@ type index nat
  //@ requires forall(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" ==> plan.exits[i].outcome.choice.kind !== "recovery")
  //@ requires forall(j: nat, j < plan.recoveries.length ==> plan.recoveries[j].kind === "recovery")
  //
  // 1. A named route is honored exactly, never silently switched.
  //@ ensures named === undefined || named.route === null || \result.outcome === "unknown-route" || \result.outcome === "prepare" || \result.outcome === "no-such-exit" || \result.outcome === "exit-closed" || \result.outcome === "named-unreadable" || \result.outcome === "recovery-gone"
  //@ ensures named !== undefined && named.route === null ==> \result.outcome === "unknown-route"
  //@ ensures named !== undefined && named.route !== null && named.route.purpose === "recovery" ==> (\result.outcome === "prepare" && exists(j: nat, j < plan.recoveries.length && plan.recoveries[j] === \result.choice && plan.recoveries[j].id === named.requestId)) || \result.outcome === "recovery-gone"
  //@ ensures named !== undefined && named.route !== null && named.route.purpose === "exit" && \result.outcome === "prepare" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].route.id === named.route.id && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice === \result.choice)
  //@ ensures named !== undefined && named.route !== null && named.route.purpose === "exit" && \result.outcome === "no-such-exit" ==> \result.label === named.route.label && forall(i: nat, i < plan.exits.length ==> plan.exits[i].route.id !== named.route.id)
  //@ ensures named !== undefined && named.route !== null && named.route.purpose === "exit" && \result.outcome === "exit-closed" ==> \result.label === named.route.label && (\result.reason === null || exists(i: nat, i < plan.exits.length && plan.exits[i].route.id === named.route.id && plan.exits[i].outcome.status === "closed" && plan.exits[i].outcome.reason === \result.reason))
  //@ ensures named !== undefined && named.route !== null && named.route.purpose === "exit" && \result.outcome === "named-unreadable" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].route.id === named.route.id && plan.exits[i].outcome.status === "unreadable" && \result.exitIndex === i)
  //
  // 2. SDP never prepares a recovery on its own.
  //@ ensures \result.outcome === "prepare" && \result.choice.kind === "recovery" ==> named !== undefined && named.route !== null && named.route.purpose === "recovery"
  //@ ensures named === undefined && plan.recoveries.length > 0 ==> \result.outcome === "choose" || \result.outcome === "unreadable"
  //
  // 3. On its own, SDP prepares the first open exit, never passing an unreadable one.
  //@ ensures named === undefined && plan.recoveries.length === 0 && \result.outcome === "prepare" ==> exists(k: nat, k < plan.exits.length && plan.exits[k].outcome.status === "open" && plan.exits[k].outcome.choice === \result.choice && forall(j: nat, j < k ==> plan.exits[j].outcome.status === "closed"))
  //@ ensures named === undefined && plan.recoveries.length === 0 && \result.outcome === "unreadable" ==> exists(k: nat, k < plan.exits.length && plan.exits[k].outcome.status === "unreadable" && \result.exitIndex === k && forall(j: nat, j < k ==> plan.exits[j].outcome.status === "closed"))
  //@ ensures named === undefined && plan.recoveries.length === 0 && \result.outcome === "all-closed" ==> forall(i: nat, i < plan.exits.length ==> plan.exits[i].outcome.status === "closed")
  //
  // The caller's choice lists every open exit, then the recoveries on record.
  //@ ensures named === undefined && plan.recoveries.length > 0 && \result.outcome === "choose" ==> \result.choices === openChoices(plan) + plan.recoveries
  if (named !== undefined) {
    if (named.route === null) return { outcome: "unknown-route" };
    if (named.route.purpose === "recovery") {
      const recovery = plan.recoveries.find((choice) => choice.id === named.requestId);
      if (recovery === undefined) return { outcome: "recovery-gone" };
      return { outcome: "prepare", choice: recovery, alternatives: [], passedClosed: [] };
    }
    const route = named.route;
    const exit = plan.exits.find((planned) => planned.route.id === route.id);
    if (exit === undefined) return { outcome: "no-such-exit", label: route.label };
    const outcome: RoutableExitOutcome = exit.outcome;
    switch (outcome.status) {
      case "open":
        return {
          outcome: "prepare",
          choice: outcome.choice,
          alternatives: openChoices(plan).filter((other) => other.id !== outcome.choice.id),
          passedClosed: [],
        };
      case "closed":
        return { outcome: "exit-closed", label: named.route.label, reason: outcome.reason };
      case "unreadable":
        return { outcome: "named-unreadable", exitIndex: plan.exits.indexOf(exit) };
    }
  }
  if (plan.recoveries.length > 0) {
    // The caller chooses among every exit, so one SDP couldn't read is a 503, never dropped.
    for (let index = 0; index < plan.exits.length; index++) {
      const outcome: RoutableExitOutcome = plan.exits[index].outcome;
      if (outcome.status === "unreadable")
        return { outcome: "unreadable", exitIndex: index, passedClosed: [] };
    }
    return { outcome: "choose", choices: [...openChoices(plan), ...plan.recoveries] };
  }
  const passedClosed: PassedClosedExit[] = [];
  for (let index = 0; index < plan.exits.length; index++) {
    const planned = plan.exits[index];
    const outcome: RoutableExitOutcome = planned.outcome;
    switch (outcome.status) {
      case "open":
        return {
          outcome: "prepare",
          choice: outcome.choice,
          alternatives: openChoices(plan).filter((other) => other.id !== outcome.choice.id),
          passedClosed,
        };
      case "unreadable":
        return { outcome: "unreadable", exitIndex: index, passedClosed };
      case "closed":
        passedClosed.push({ routeId: planned.route.id, reason: outcome.reason });
        break;
    }
  }
  return { outcome: "all-closed", passedClosed };
}
