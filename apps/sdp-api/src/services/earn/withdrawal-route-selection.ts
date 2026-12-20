/**
 * SDP's one withdrawal routing rule (ADR 0013), isolated as a pure decision so
 * it can be formally verified with LemmaScript.
 *
 * `selectStrategyWithdrawal` (strategy-queued-operations.service.ts) projects a
 * `StrategyWithdrawalPlan` down to the facts this module reads, takes the
 * decision, and interprets it: it logs what the decision says was passed over,
 * maps outcomes to the API's 400/503 errors, and builds the option lists. All
 * routing choices themselves are made here, under proof.
 *
 * The rule, for every provider and every caller:
 *
 * 1. A route the caller names is prepared when it's open, and answered with its
 *    own reason when it isn't. SDP never swaps in another.
 * 2. Otherwise a recovery on record waits for the caller to choose: it pays
 *    nothing, so SDP never picks one.
 * 3. Otherwise SDP prepares the first open exit, instant before delayed (the
 *    plan's order). A closed exit is passed over and logged. An exit SDP
 *    couldn't read stops the rule with its 503, so an outage never moves anyone
 *    onto a slower route.
 *
 * Verified with `lsc check --backend=dafny
 * apps/sdp-api/src/services/earn/withdrawal-route-selection.ts` (LemmaScript,
 * Dafny backend). See `withdrawal-route-selection.md` beside this file for the
 * proven contract and how to re-run it.
 */

/** Where one planned exit stood when the rule ran. */
export type PlannedExitStatus = "open" | "closed" | "unreadable";

/**
 * One planned exit, projected to the facts the routing rule reads. Exits keep
 * the plan's order, which is SDP's preference order: instant before delayed.
 */
export interface PlannedExitFacts {
  /** The exit's route id, one of `EARN_WITHDRAWAL_ROUTES`' exit ids. */
  readonly routeId: string;
  readonly status: PlannedExitStatus;
  /** The provider's sentence when status is "closed"; null when it gave none. */
  readonly reason: string | null;
}

/** What a named route can be: the same purposes `EARN_WITHDRAWAL_ROUTES` declares. */
export type WithdrawalRoutePurpose = "exit" | "recovery";

/**
 * The route a caller named, already parsed against the route table by the
 * caller (an unparseable request is answered before the rule runs).
 */
export interface NamedRoute {
  readonly purpose: WithdrawalRoutePurpose;
  /** An exit's canonical route id; a recovery's full choice id. */
  readonly id: string;
}

/** One closed exit the rule passed over: what the caller logs for it. */
export interface PassedOverExit {
  /** Where the passed-over exit sits in the plan. */
  readonly exitIndex: number;
  readonly routeId: string;
  readonly reason: string | null;
}

/**
 * What the rule decided. `toLog` lists the closed exits SDP passed over before
 * deciding, in plan order; the caller logs each one, so a slower payout is
 * never silent. It is empty wherever the rule answers without a walk (a named
 * route, or a choice among recoveries).
 */
export type WithdrawalRouteDecision =
  | {
      /** Prepare the plan's exit at `exitIndex`; list `others` beside it. */
      readonly kind: "prepareExit";
      readonly exitIndex: number;
      /** Indices of the other open exits, in plan order. */
      readonly others: readonly number[];
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** Prepare the recovery on record at `recoveryIndex` (always caller-named). */
      readonly kind: "prepareRecovery";
      readonly recoveryIndex: number;
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** Offer every open exit and the recoveries on record for the caller to choose. */
      readonly kind: "choose";
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /**
       * Stop at the first unreadable exit with its 503, so an outage never
       * moves anyone onto a slower route.
       */
      readonly kind: "unreadable";
      readonly exitIndex: number;
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** Same stop, on the path that would offer recoveries: refuse, don't offer. */
      readonly kind: "unreadableChoose";
      readonly exitIndex: number;
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** Every exit is closed (or none is planned): answer the closed reasons. */
      readonly kind: "refuseAuto";
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** The named exit is closed: answer with that exit's own reason. */
      readonly kind: "refuseNamed";
      readonly exitIndex: number;
      readonly reason: string | null;
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** The named recovery is no longer on record. */
      readonly kind: "missingRecovery";
      readonly toLog: readonly PassedOverExit[];
    }
  | {
      /** The strategy doesn't offer the named exit at all. */
      readonly kind: "missingRoute";
      readonly toLog: readonly PassedOverExit[];
    };

/**
 * The indices of `exits`' open exits other than the one at `preparedIndex`,
 * in plan order. An exit is "other" when its route id differs from the
 * prepared exit's, mirroring the option list's self-exclusion by choice id.
 */
function otherOpenExits(
  exits: readonly PlannedExitFacts[],
  preparedIndex: number
): readonly number[] {
  //@ verify
  //@ requires 0 <= preparedIndex && preparedIndex < exits.length
  //@ ensures forall(k: nat, k < \result.length ==> (0 <= \result[k] && \result[k] < exits.length && \result[k] !== preparedIndex && exits[\result[k]].status === "open" && exits[\result[k]].routeId !== exits[preparedIndex].routeId))
  //@ ensures forall(k: nat, k + 1 < \result.length ==> \result[k] < \result[k + 1])
  //@ ensures forall(j: nat, j < exits.length && j !== preparedIndex && exits[j].status === "open" && exits[j].routeId !== exits[preparedIndex].routeId ==> \result.includes(j))
  let result: number[] = [];
  let i = 0;
  while (i < exits.length) {
    //@ invariant 0 <= i && i <= exits.length
    //@ invariant forall(k: nat, k < result.length ==> (0 <= result[k] && result[k] < i && result[k] !== preparedIndex && exits[result[k]].status === "open" && exits[result[k]].routeId !== exits[preparedIndex].routeId))
    //@ invariant forall(k: nat, k + 1 < result.length ==> result[k] < result[k + 1])
    //@ invariant forall(j: nat, j < i && j !== preparedIndex && exits[j].status === "open" && exits[j].routeId !== exits[preparedIndex].routeId ==> result.includes(j))
    const eligible =
      i !== preparedIndex &&
      exits[i].status === "open" &&
      exits[i].routeId !== exits[preparedIndex].routeId;
    if (eligible) {
      const added = i;
      result = [...result, added];
      //@ assert result.length > 0 && result[result.length - 1] === added
      //@ assert result.includes(added)
    }
    i = i + 1;
  }
  return result;
}

/**
 * The closed exits before `index`, in plan order: exactly what the rule logs
 * when it stops at or after `index`.
 */
function closedIndexesBefore(
  exits: readonly PlannedExitFacts[],
  index: number
): readonly number[] {
  //@ verify
  //@ requires 0 <= index && index <= exits.length
  //@ ensures forall(k: nat, k < \result.length ==> (0 <= \result[k] && \result[k] < index && exits[\result[k]].status === "closed"))
  //@ ensures forall(k: nat, k + 1 < \result.length ==> \result[k] < \result[k + 1])
  //@ ensures forall(j: nat, j < index && exits[j].status === "closed" ==> \result.includes(j))
  let result: number[] = [];
  let i = 0;
  while (i < index) {
    //@ invariant 0 <= i && i <= index
    //@ invariant forall(k: nat, k < result.length ==> (0 <= result[k] && result[k] < i && exits[result[k]].status === "closed"))
    //@ invariant forall(k: nat, k + 1 < result.length ==> result[k] < result[k + 1])
    //@ invariant forall(j: nat, j < i && exits[j].status === "closed" ==> result.includes(j))
    if (exits[i].status === "closed") {
      const added = i;
      result = [...result, added];
      //@ assert result.length > 0 && result[result.length - 1] === added
      //@ assert result.includes(added)
    }
    i = i + 1;
  }
  return result;
}

/** The closed-exit records for `indexes`' positions, elementwise. */
function recordsAt(
  exits: readonly PlannedExitFacts[],
  indexes: readonly number[]
): readonly PassedOverExit[] {
  //@ verify
  //@ requires forall(k: nat, k < indexes.length ==> (0 <= indexes[k] && indexes[k] < exits.length))
  //@ ensures \result.length === indexes.length
  //@ ensures forall(k: nat, k < \result.length ==> (0 <= indexes[k] && indexes[k] < exits.length && \result[k].exitIndex === indexes[k] && \result[k].routeId === exits[indexes[k]].routeId && \result[k].reason === exits[indexes[k]].reason))
  let records: PassedOverExit[] = [];
  let i = 0;
  while (i < indexes.length) {
    //@ invariant 0 <= i && i <= indexes.length
    //@ invariant forall(k: nat, k < indexes.length ==> (0 <= indexes[k] && indexes[k] < exits.length))
    //@ invariant records.length === i
    //@ invariant forall(k: nat, k < records.length ==> (0 <= indexes[k] && indexes[k] < exits.length && records[k].exitIndex === indexes[k] && records[k].routeId === exits[indexes[k]].routeId && records[k].reason === exits[indexes[k]].reason))
    const at = indexes[i];
    const source = exits[at];
    const record: PassedOverExit = {
      exitIndex: at,
      routeId: source.routeId,
      reason: source.reason,
    };
    records = [...records, record];
    i = i + 1;
  }
  return records;
}

/**
 * The closed exits before `index`, in plan order: exactly what the rule logs
 * when it stops at or after `index`.
 */
function passedOverBefore(
  exits: readonly PlannedExitFacts[],
  index: number
): readonly PassedOverExit[] {
  //@ verify
  //@ requires 0 <= index && index <= exits.length
  //@ ensures forall(k: nat, k < \result.length ==> (0 <= \result[k].exitIndex && \result[k].exitIndex < index && exits[\result[k].exitIndex].status === "closed" && \result[k].routeId === exits[\result[k].exitIndex].routeId && \result[k].reason === exits[\result[k].exitIndex].reason))
  //@ ensures forall(k: nat, k + 1 < \result.length ==> \result[k].exitIndex < \result[k + 1].exitIndex)
  //@ ensures forall(j: nat, j < index && exits[j].status === "closed" ==> exists(k: nat, k < \result.length && \result[k].exitIndex === j))
  const indexes = closedIndexesBefore(exits, index);
  const records = recordsAt(exits, indexes);
  //@ assert forall(j: nat, j < index && exits[j].status === "closed" ==> exists(k: nat, k < indexes.length && indexes[k] === j))
  return records;
}

/**
 * The routing rule itself. Takes the plan's projected facts and, when the
 * caller named a route, what they named; returns the decision to interpret.
 * Never throws; never inspects anything but the facts it's given.
 */
export function decideWithdrawalRoute(
  exits: readonly PlannedExitFacts[],
  recoveryIds: readonly string[],
  named: NamedRoute | null
): WithdrawalRouteDecision {
  //@ verify
  // AUTO MODE (no named route): a prepared exit is open and every exit before it
  // is closed — SDP prepares the FIRST open exit, and never steps over an
  // unreadable one onto a slower route. A caller who names a route may name a
  // slower one on purpose, so the first-open rule is theirs to override.
  //@ ensures named === null && \result.kind === "prepareExit" ==> (0 <= \result.exitIndex && \result.exitIndex < exits.length && exits[\result.exitIndex].status === "open" && forall(j: nat, j < \result.exitIndex ==> exits[j].status === "closed"))
  // An unreadable stop sits at a genuinely unreadable exit, with no earlier
  // unreadable exit silently skipped.
  //@ ensures \result.kind === "unreadable" ==> (0 <= \result.exitIndex && \result.exitIndex < exits.length && exits[\result.exitIndex].status === "unreadable" && forall(j: nat, j < \result.exitIndex ==> exits[j].status !== "unreadable"))
  // The headline, in auto mode: a prepared exit never sits behind an unreadable one.
  //@ ensures named === null && \result.kind === "prepareExit" ==> forall(i: nat, i < exits.length && exits[i].status === "unreadable" ==> \result.exitIndex < i)
  // Without a named route the rule never picks a recovery (one pays nothing) and
  // never answers with a named-route-only outcome.
  //@ ensures named === null ==> (\result.kind !== "prepareRecovery" && \result.kind !== "refuseNamed" && \result.kind !== "missingRoute" && \result.kind !== "missingRecovery")
  // A named exit is honored exactly: the prepared exit is the one named.
  //@ ensures named !== null && named.purpose === "exit" && \result.kind === "prepareExit" ==> (0 <= \result.exitIndex && \result.exitIndex < exits.length && exits[\result.exitIndex].routeId === named.id)
  // A named recovery is honored exactly, by its full choice id.
  //@ ensures named !== null && named.purpose === "recovery" && \result.kind === "prepareRecovery" ==> (0 <= \result.recoveryIndex && \result.recoveryIndex < recoveryIds.length && recoveryIds[\result.recoveryIndex] === named.id)
  // Choosing among recoveries only happens without a named route, only when a
  // recovery waits, and only when no exit is unreadable.
  //@ ensures \result.kind === "choose" ==> (named === null && recoveryIds.length > 0 && forall(i: nat, i < exits.length ==> exits[i].status !== "unreadable"))
  // An automatic refusal happens only when every exit is closed (or none is planned).
  //@ ensures \result.kind === "refuseAuto" ==> (named === null && forall(i: nat, i < exits.length ==> exits[i].status === "closed"))
  // A closed named exit is answered with its own reason.
  //@ ensures \result.kind === "refuseNamed" ==> (named !== null && named.purpose === "exit" && 0 <= \result.exitIndex && \result.exitIndex < exits.length && exits[\result.exitIndex].status === "closed" && \result.reason === exits[\result.exitIndex].reason)
  // The alternatives are exactly the other open exits, in plan order.
  //@ ensures \result.kind === "prepareExit" ==> ((0 <= \result.exitIndex && \result.exitIndex < exits.length) && (forall(k: nat, k < \result.others.length ==> (0 <= \result.others[k] && \result.others[k] < exits.length && \result.others[k] !== \result.exitIndex && exits[\result.others[k]].status === "open" && exits[\result.others[k]].routeId !== exits[\result.exitIndex].routeId)) && forall(k: nat, k + 1 < \result.others.length ==> \result.others[k] < \result.others[k + 1]) && forall(j: nat, j < exits.length && j !== \result.exitIndex && exits[j].status === "open" && exits[j].routeId !== exits[\result.exitIndex].routeId ==> exists(k: nat, k < \result.others.length && \result.others[k] === j))))
  // The log lists exactly the closed exits before the decision point, in plan
  // order — and only the automatic walk ever logs: a named route, a choice
  // among recoveries, and their refusals pass nothing over silently.
  //@ ensures named !== null ==> \result.toLog.length === 0
  //@ ensures (\result.kind === "choose" || \result.kind === "unreadableChoose") ==> \result.toLog.length === 0
  //@ ensures named === null && (\result.kind === "prepareExit" || \result.kind === "unreadable") ==> (forall(k: nat, k < \result.toLog.length ==> (0 <= \result.toLog[k].exitIndex && \result.toLog[k].exitIndex < \result.exitIndex && exits[\result.toLog[k].exitIndex].status === "closed" && \result.toLog[k].routeId === exits[\result.toLog[k].exitIndex].routeId && \result.toLog[k].reason === exits[\result.toLog[k].exitIndex].reason)) && forall(k: nat, k + 1 < \result.toLog.length ==> \result.toLog[k].exitIndex < \result.toLog[k + 1].exitIndex) && forall(j: nat, j < \result.exitIndex && exits[j].status === "closed" ==> exists(k: nat, k < \result.toLog.length && \result.toLog[k].exitIndex === j)))
  //@ ensures \result.kind === "refuseAuto" ==> (forall(k: nat, k < \result.toLog.length ==> (0 <= \result.toLog[k].exitIndex && \result.toLog[k].exitIndex < exits.length && exits[\result.toLog[k].exitIndex].status === "closed" && \result.toLog[k].routeId === exits[\result.toLog[k].exitIndex].routeId && \result.toLog[k].reason === exits[\result.toLog[k].exitIndex].reason)) && forall(k: nat, k + 1 < \result.toLog.length ==> \result.toLog[k].exitIndex < \result.toLog[k + 1].exitIndex) && forall(j: nat, j < exits.length && exits[j].status === "closed" ==> exists(k: nat, k < \result.toLog.length && \result.toLog[k].exitIndex === j)))
  {
    if (named !== null) {
      if (named.purpose === "recovery") {
        let r = 0;
        while (r < recoveryIds.length && recoveryIds[r] !== named.id) {
          //@ invariant 0 <= r && r <= recoveryIds.length
          //@ invariant forall(h: nat, h < r ==> recoveryIds[h] !== named.id)
          r = r + 1;
        }
        if (r === recoveryIds.length) return { kind: "missingRecovery", toLog: [] };
        return { kind: "prepareRecovery", recoveryIndex: r, toLog: [] };
      }
      let e = 0;
      while (e < exits.length && exits[e].routeId !== named.id) {
        //@ invariant 0 <= e && e <= exits.length
        //@ invariant forall(h: nat, h < e ==> exits[h].routeId !== named.id)
        e = e + 1;
      }
      if (e === exits.length) return { kind: "missingRoute", toLog: [] };
      const namedOutcome = exits[e];
      if (namedOutcome.status === "open") {
        const others = otherOpenExits(exits, e);
        return { kind: "prepareExit", exitIndex: e, others, toLog: [] };
      }
      if (namedOutcome.status === "closed")
        return { kind: "refuseNamed", exitIndex: e, reason: namedOutcome.reason, toLog: [] };
      return { kind: "unreadableChoose", exitIndex: e, toLog: [] };
    }
    if (recoveryIds.length > 0) {
      // Recoveries wait for the caller: offer them, but only when SDP could read
      // every exit — an outage is a 503, never a menu of slower payouts.
      let c = 0;
      while (c < exits.length) {
        //@ invariant 0 <= c && c <= exits.length
        //@ invariant forall(h: nat, h < c ==> exits[h].status !== "unreadable")
        if (exits[c].status === "unreadable")
          return { kind: "unreadableChoose", exitIndex: c, toLog: [] };
        c = c + 1;
      }
      return { kind: "choose", toLog: [] };
    }
    let a = 0;
    while (a < exits.length) {
      //@ invariant 0 <= a && a <= exits.length
      //@ invariant forall(h: nat, h < a ==> exits[h].status === "closed")
      const next = exits[a];
      if (next.status === "open") {
        const others = otherOpenExits(exits, a);
        const toLog = passedOverBefore(exits, a);
        return { kind: "prepareExit", exitIndex: a, others, toLog };
      }
      if (next.status === "unreadable") {
        const toLog = passedOverBefore(exits, a);
        return { kind: "unreadable", exitIndex: a, toLog };
      }
      a = a + 1;
    }
    const toLog = passedOverBefore(exits, exits.length);
    return { kind: "refuseAuto", toLog };
  }
}
