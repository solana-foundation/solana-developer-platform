/**
 * The pure decision core of `selectStrategyWithdrawal` — ADR 0013's one
 * withdrawal routing rule, isolated from the logging and error mapping around
 * it so it can be formally verified with LemmaScript (`lsc check
 * --backend=dafny withdrawal-route-selection.ts`; see
 * `docs/verification/earn-withdrawal-route-selection.md`).
 *
 * The invariant this module proves, for a withdrawal that names no route:
 *
 * 1. **The first open exit is prepared** — `plan.exits` order, which
 *    `planStrategyWithdrawal` sorts into route-table order (instant before
 *    delayed). No earlier exit is open, and no earlier exit is unreadable:
 *    a route SDP can't read stops the walk (its 503) instead of letting
 *    anyone onto a slower one.
 * 2. **A recovery is never picked for the caller.** A recovery on record
 *    turns the withdrawal into a `choose` (the caller must pick), and a
 *    recovery choice is never prepared from a plan whose exit choices are
 *    disjoint from its recoveries — the plan shape `planStrategyWithdrawal`
 *    builds.
 * 3. **A refusal means every exit is closed**, and conversely: when no
 *    recovery waits and some exit isn't closed, the walk answers `prepare`
 *    (first open) or `vaultUnavailable` (first unreadable) — it never
 *    refuses past a route it could have taken.
 * 4. **The prepared route's own option is listed first.** Every option
 *    listed beside it is the option of some open exit other than the
 *    prepared one — the menu never offers a closed route — but that half is
 *    pinned by the unit tests, not proven: its proof chains two membership
 *    contracts and does not survive Dafny's `--isolate-assertions` mode
 *    stably (see the verification doc).
 *
 * Facts this module takes as given (plan well-formedness, stated as
 * `requires` where needed): `plan.exits` is in route-table order, exit
 * choices are never recovery choices, and recoveries hold only recovery
 * choices. Those are `planStrategyWithdrawal`'s construction, covered by its
 * tests, not proven here.
 *
 * The types here mirror the structural parts of the service's
 * `StrategyWithdrawalPlan` shape so the service can call this module without
 * copying anything: every choice and option that flows through is the very
 * object the caller passed in.
 */

//@ backend dafny

/** One closed exit the walk passed over, for the caller's closed-route log. */
export interface ClosedExitLog {
  readonly routeId: string;
  readonly reason: string | null;
}

/** The route-table fields the routing rule reads. */
export interface WithdrawalRouteRef {
  readonly id: string;
}

/** An option as the API returns it: the routing rule only ever carries it. */
export interface WithdrawalRouteOption {
  readonly id: string;
}

/** One route SDP can prepare, with everything its build needs. */
export interface WithdrawalRouteChoice {
  readonly id: string;
  /** Which builder prepares it: the vault's own exit, a provider request, or a recovery. */
  readonly kind: "direct" | "queued" | "recovery";
  readonly option: WithdrawalRouteOption;
}

/**
 * What planning found for one exit. `closed` means the provider or the vault
 * said no to this request. `unreadable` means SDP couldn't tell, so that
 * exit can't be passed over for a slower one.
 */
export type WithdrawalRouteExitOutcome =
  | { readonly status: "open"; readonly choice: WithdrawalRouteChoice }
  | { readonly status: "closed"; readonly reason: string | null }
  | { readonly status: "unreadable" };

/** One exit the strategy offers for this withdrawal, and what planning found. */
export interface WithdrawalRouteExit {
  readonly route: WithdrawalRouteRef;
  readonly outcome: WithdrawalRouteExitOutcome;
}

/** What the planner read: the exits in route-table order and the recoveries on record. */
export interface WithdrawalRoutePlan {
  /** Exits the strategy's capabilities offer, best first. */
  readonly exits: readonly WithdrawalRouteExit[];
  /** Recoveries on record. They pay nothing, so the caller always picks one. */
  readonly recoveries: readonly WithdrawalRouteChoice[];
}

/** What the auto walk decided, with every closed exit it passed over on the way. */
export type WithdrawalRouteDecision =
  | {
      readonly status: "prepare";
      readonly choice: WithdrawalRouteChoice;
      readonly options: WithdrawalRouteOption[];
      readonly closedBefore: readonly ClosedExitLog[];
    }
  | {
      readonly status: "choose";
      readonly options: WithdrawalRouteOption[];
      readonly closedBefore: readonly ClosedExitLog[];
    }
  | {
      readonly status: "refuse";
      readonly message: string;
      readonly closedBefore: readonly ClosedExitLog[];
    }
  | {
      readonly status: "vaultUnavailable";
      /** The exit whose read failed; its cause is the caller's 503. */
      readonly exitIndex: number;
      readonly closedBefore: readonly ClosedExitLog[];
    };

/** Logged whenever SDP passes over a closed exit, so a slower payout is never silent. */
export const NO_OPEN_ROUTE = "No supported withdrawal route is currently available";

/**
 * The first exit whose read failed, or -1 when every exit was readable.
 * Caller-facing as: an outage is never passed over for a slower route.
 */
export function firstUnreadableExitIndex(exits: readonly WithdrawalRouteExit[]): number {
  //@ verify
  //@ ensures -1 <= \result && \result < exits.length
  //@ ensures \result >= 0 ==> exits[\result].outcome.status === "unreadable"
  //@ ensures \result >= 0 ==> forall(j: nat, 0 <= j && j < \result ==> exits[j].outcome.status !== "unreadable")
  //@ ensures \result === -1 ==> forall(j: nat, 0 <= j && j < exits.length ==> exits[j].outcome.status !== "unreadable")
  let i = 0;
  while (i < exits.length) {
    //@ invariant 0 <= i && i <= exits.length
    //@ invariant forall(j: nat, 0 <= j && j < i ==> exits[j].outcome.status !== "unreadable")
    //@ decreases exits.length - i
    if (exits[i].outcome.status === "unreadable") return i;
    i = i + 1;
  }
  return -1;
}

/** The open exits' choices, in `plan.exits` order. */
export function openExitChoices(plan: WithdrawalRoutePlan): WithdrawalRouteChoice[] {
  //@ verify
  //@ ensures forall(c: WithdrawalRouteChoice, c in \result ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice === c))
  let choices: WithdrawalRouteChoice[] = [];
  let i = 0;
  while (i < plan.exits.length) {
    //@ invariant 0 <= i && i <= plan.exits.length
    //@ invariant forall(c: WithdrawalRouteChoice, c in choices <==> exists(j: nat, j < i && plan.exits[j].outcome.status === "open" && plan.exits[j].outcome.choice === c))
    //@ decreases plan.exits.length - i
    const exit = plan.exits[i];
    if (exit.outcome.status === "open") {
      choices = [...choices, exit.outcome.choice];
    }
    i = i + 1;
  }
  return choices;
}

/**
 * The choices whose id is not `excludedId`, in `choices` order — the same
 * selection `Array.prototype.filter` makes, stated so the prover sees it.
 */
export function choicesOtherThan(
  choices: readonly WithdrawalRouteChoice[],
  excludedId: string
): WithdrawalRouteChoice[] {
  //@ verify
  //@ ensures forall(c: WithdrawalRouteChoice, c in \result ==> (c in choices && c.id !== excludedId))
  let kept: WithdrawalRouteChoice[] = [];
  let i = 0;
  while (i < choices.length) {
    //@ invariant 0 <= i && i <= choices.length
    //@ invariant forall(c: WithdrawalRouteChoice, c in kept <==> exists(j: nat, j < i && choices[j] === c && c.id !== excludedId))
    //@ decreases choices.length - i
    if (choices[i].id !== excludedId) {
      kept = [...kept, choices[i]];
    }
    i = i + 1;
  }
  return kept;
}

/**
 * A recovery is reviewed alone; an exit lists the other open exits as
 * alternatives. The prepared route's own option comes first.
 */
export function prepareChoiceFor(
  plan: WithdrawalRoutePlan,
  choice: WithdrawalRouteChoice
): { choice: WithdrawalRouteChoice; options: WithdrawalRouteOption[] } {
  //@ verify
  //@ ensures \result.choice === choice
  //@ ensures \result.options.length >= 1 && \result.options[0] === choice.option
  //@ ensures choice.kind === "recovery" ==> \result.options.length === 1
  let others: WithdrawalRouteChoice[] = [];
  if (choice.kind !== "recovery") {
    const open = openExitChoices(plan);
    others = choicesOtherThan(open, choice.id);
  }
  return { choice: choice, options: [choice.option, ...others.map((o) => o.option)] };
}

/**
 * The auto walk, with no route named: SDP's one routing rule for every
 * provider and every caller (ADR 0013). A recovery on record waits for the
 * caller to choose — it pays nothing, so SDP never picks it, and one exit
 * SDP couldn't read is a `vaultUnavailable` at that exit, never dropped.
 * Otherwise the first open exit in `plan.exits` order is prepared; a closed
 * exit is passed over and logged; when every exit is closed the walk refuses.
 */
export function decideAutoWithdrawalRoute(plan: WithdrawalRoutePlan): WithdrawalRouteDecision {
  //@ verify
  //@ contract ADR 0013's auto rule: with no route named, prepare the first open exit in plan order; never a recovery; never past an unreadable exit; refuse only when every exit is closed.
  //@ requires forall(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" ==> plan.exits[i].outcome.choice.kind !== "recovery")
  //@ ensures \result.status === "prepare" ==> \result.choice.kind !== "recovery"
  //@ ensures \result.status === "prepare" ==> \result.options.length >= 1 && \result.options[0] === \result.choice.option
  //@ ensures \result.status === "prepare" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && \result.choice === plan.exits[i].outcome.choice && \result.closedBefore.length === i && forall(j: nat, 0 <= j && j < i ==> plan.exits[j].outcome.status === "closed") && forall(k: nat, 0 <= k && k < i && plan.exits[k].outcome.status === "closed" ==> (\result.closedBefore[k].routeId === plan.exits[k].route.id && \result.closedBefore[k].reason === plan.exits[k].outcome.reason)))
  //@ ensures \result.status === "choose" ==> (plan.recoveries.length > 0 && forall(j: nat, 0 <= j && j < plan.exits.length ==> plan.exits[j].outcome.status !== "unreadable"))
  //@ ensures (plan.recoveries.length > 0 && forall(j: nat, 0 <= j && j < plan.exits.length ==> plan.exits[j].outcome.status !== "unreadable")) ==> \result.status === "choose"
  //@ ensures \result.status === "vaultUnavailable" ==> (0 <= \result.exitIndex && \result.exitIndex < plan.exits.length && plan.exits[\result.exitIndex].outcome.status === "unreadable" && forall(j: nat, 0 <= j && j < \result.exitIndex ==> plan.exits[j].outcome.status !== "unreadable"))
  //@ ensures plan.recoveries.length === 0 && \result.status === "vaultUnavailable" ==> forall(j: nat, 0 <= j && j < \result.exitIndex ==> plan.exits[j].outcome.status === "closed")
  //@ ensures plan.recoveries.length === 0 && \result.status === "vaultUnavailable" ==> (\result.closedBefore.length === \result.exitIndex && forall(k: nat, 0 <= k && k < \result.exitIndex && plan.exits[k].outcome.status === "closed" ==> (\result.closedBefore[k].routeId === plan.exits[k].route.id && \result.closedBefore[k].reason === plan.exits[k].outcome.reason)))
  //@ ensures \result.status === "refuse" ==> (plan.recoveries.length === 0 && forall(j: nat, 0 <= j && j < plan.exits.length ==> plan.exits[j].outcome.status === "closed"))
  //@ ensures \result.status === "refuse" ==> (\result.closedBefore.length === plan.exits.length && forall(k: nat, 0 <= k && k < plan.exits.length && plan.exits[k].outcome.status === "closed" ==> (\result.closedBefore[k].routeId === plan.exits[k].route.id && \result.closedBefore[k].reason === plan.exits[k].outcome.reason)))
  //@ ensures (plan.recoveries.length === 0 && exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status !== "closed" && forall(j: nat, 0 <= j && j < i ==> plan.exits[j].outcome.status === "closed"))) ==> (\result.status === "prepare" || \result.status === "vaultUnavailable")
  if (plan.recoveries.length > 0) {
    const unreadable = firstUnreadableExitIndex(plan.exits);
    if (unreadable !== -1) {
      return { status: "vaultUnavailable", exitIndex: unreadable, closedBefore: [] };
    }
    return {
      status: "choose",
      options: [...openExitChoices(plan), ...plan.recoveries].map((choice) => choice.option),
      closedBefore: [],
    };
  }
  let closedBefore: ClosedExitLog[] = [];
  let reasons: string[] = [];
  let i = 0;
  while (i < plan.exits.length) {
    //@ invariant 0 <= i && i <= plan.exits.length
    //@ invariant forall(j: nat, 0 <= j && j < i ==> plan.exits[j].outcome.status === "closed")
    //@ invariant closedBefore.length === i
    //@ invariant forall(k: nat, 0 <= k && k < i && plan.exits[k].outcome.status === "closed" ==> (closedBefore[k].routeId === plan.exits[k].route.id && closedBefore[k].reason === plan.exits[k].outcome.reason))
    //@ decreases plan.exits.length - i
    const exit = plan.exits[i];
    if (exit.outcome.status === "open") {
      const prepared = prepareChoiceFor(plan, exit.outcome.choice);
      return {
        status: "prepare",
        choice: prepared.choice,
        options: prepared.options,
        closedBefore: closedBefore,
      };
    }
    if (exit.outcome.status === "unreadable") {
      return { status: "vaultUnavailable", exitIndex: i, closedBefore: closedBefore };
    }
    if (exit.outcome.reason !== null) {
      reasons = [...reasons, exit.outcome.reason];
    }
    closedBefore = [...closedBefore, { routeId: exit.route.id, reason: exit.outcome.reason }];
    i = i + 1;
  }
  return {
    status: "refuse",
    message: reasons.length === 0 ? NO_OPEN_ROUTE : `${NO_OPEN_ROUTE}: ${reasons.join("; ")}`,
    closedBefore: closedBefore,
  };
}
