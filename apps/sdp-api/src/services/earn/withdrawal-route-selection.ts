/**
 * The default withdrawal-route decision, isolated from
 * `strategy-queued-operations.service.ts` so it can be formally verified.
 *
 * `planStrategyWithdrawal` ranks a plan's exits best-first (`EARN_WITHDRAWAL_ROUTES`
 * order, so instant before delayed), and `selectStrategyWithdrawal` applies SDP's
 * one routing rule (ADR 0013) to the plan:
 *
 * 1. A recovery on record waits for the caller: it pays nothing, so SDP never
 *    picks one — it offers the choice instead (503 first, when an exit's state
 *    couldn't be read).
 * 2. Otherwise SDP prepares the first open exit in plan order, passing over
 *    closed ones (each logged, so a slower payout is never silent).
 * 3. An exit SDP couldn't read stops the scan with a 503 — an outage never moves
 *    anyone onto a slower route.
 * 4. A 400 ("no supported withdrawal route") is answered only once every exit is
 *    closed.
 *
 * This module holds that decision's pure core, over the only inputs the rule
 * reads: each exit's status, and whether a recovery waits. The `//@ `
 * specifications are machine-checked by LemmaScript (Dafny backend); the proof
 * artifacts sit beside this file (`withdrawal-route-selection.dfy` — source of
 * truth — and `withdrawal-route-selection.dfy.gen`, its generated merge base).
 * Re-run the proof with:
 *
 *     PATH=/home/cutbow/toolchain/dafny:$PATH lsc check --backend=dafny \
 *       apps/sdp-api/src/services/earn/withdrawal-route-selection.ts
 *
 * The verified contract, in `//@ ensures` below: a `prepare` names an in-range
 * open exit with no earlier open exit (every earlier exit closed, and the closed
 * ones exactly what `closedExitIndexes` lists, so the caller sees every route the
 * decision passed and only those); an `unreadable` names an in-range unreadable
 * exit, with everything before it closed unless a recovery redirected the scan;
 * `choose` (a recovery waits) names no exit, lists no logs, and is reached only
 * after every exit was checked readable; `no_route` means every exit is closed;
 * and no outcome prepares — or scans past — anything else. What the verified
 * decision does *not* cover is the wrapper's mapping of it onto throws, 503s and
 * log events; that mapping is pinned by `strategy-queued-operations.service.test.ts`.
 *
 * See `docs/architecture/verified-withdrawal-route-selection.md` for the
 * invariant written out and what is proven versus tested.
 */

/** How planning found one exit: open to prepare, closed by the provider, or unreadable. */
export type WithdrawalExitStatus = "open" | "closed" | "unreadable";

/** What the routing decision reads: each exit's status, best first, and whether a recovery waits. */
export interface WithdrawalPlanSummary {
  /** One per planned exit, in the plan's best-first order. */
  readonly exitStatuses: readonly WithdrawalExitStatus[];
  /** A recovery on record. It pays nothing, so the caller always picks one. */
  readonly hasRecovery: boolean;
}

/** The default (no route named) routing decision over a plan's exit statuses. */
export type DefaultWithdrawalRouteDecision =
  | {
      /** Prepare `exitIndex`'s open exit. */
      readonly kind: "prepare";
      readonly exitIndex: number;
      /** The closed exits passed over, in plan order, for the caller's log. */
      readonly closedExitIndexes: readonly number[];
    }
  | {
      /** Offer the recoveries beside the open exits; prepare nothing. */
      readonly kind: "choose";
      readonly closedExitIndexes: readonly number[];
    }
  | {
      /** Stop at `exitIndex`'s unreadable exit rather than pass it over. */
      readonly kind: "unreadable";
      readonly exitIndex: number;
      /** The closed exits already passed over, in plan order, for the caller's log. */
      readonly closedExitIndexes: readonly number[];
    }
  | {
      /** Every exit is closed; nothing to prepare and no recovery waits. */
      readonly kind: "no_route";
      readonly closedExitIndexes: readonly number[];
    };

/**
 * The default routing rule (ADR 0013) over a plan's exit statuses. The service
 * maps the result onto its selection, its 503s and its logs; the rule itself —
 * never a recovery, first open exit, unreadable stops, all-closed before a 400 —
 * is the verified contract below.
 */
export function decideDefaultWithdrawalRoute(
  plan: WithdrawalPlanSummary
): DefaultWithdrawalRouteDecision {
  //@ verify
  //@ ensures plan.hasRecovery ==> (\result.kind === "choose" || \result.kind === "unreadable")
  //@ ensures !plan.hasRecovery ==> \result.kind !== "choose"
  //@ ensures \result.kind === "prepare" ==> 0 <= \result.exitIndex && \result.exitIndex < plan.exitStatuses.length && plan.exitStatuses[\result.exitIndex] === "open"
  //@ ensures \result.kind === "prepare" ==> forall(j: nat, j < \result.exitIndex ==> plan.exitStatuses[j] === "closed")
  //@ ensures \result.kind === "prepare" ==> forall(j: nat, j < \result.exitIndex && plan.exitStatuses[j] === "closed" ==> \result.closedExitIndexes.includes(j))
  //@ ensures \result.kind === "prepare" ==> forall(k: nat, k < \result.closedExitIndexes.length ==> \result.closedExitIndexes[k] < \result.exitIndex)
  //@ ensures \result.kind === "unreadable" ==> 0 <= \result.exitIndex && \result.exitIndex < plan.exitStatuses.length && plan.exitStatuses[\result.exitIndex] === "unreadable"
  //@ ensures \result.kind === "unreadable" && !plan.hasRecovery ==> forall(j: nat, j < \result.exitIndex ==> plan.exitStatuses[j] === "closed")
  //@ ensures \result.kind === "unreadable" && !plan.hasRecovery ==> forall(j: nat, j < \result.exitIndex && plan.exitStatuses[j] === "closed" ==> \result.closedExitIndexes.includes(j))
  //@ ensures \result.kind === "unreadable" && !plan.hasRecovery ==> forall(k: nat, k < \result.closedExitIndexes.length ==> \result.closedExitIndexes[k] < \result.exitIndex)
  //@ ensures \result.kind === "unreadable" && plan.hasRecovery ==> \result.closedExitIndexes.length === 0
  //@ ensures \result.kind === "unreadable" && plan.hasRecovery ==> forall(j: nat, j < \result.exitIndex ==> plan.exitStatuses[j] !== "unreadable")
  //@ ensures \result.kind === "choose" ==> \result.closedExitIndexes.length === 0
  //@ ensures \result.kind === "choose" ==> forall(j: nat, j < plan.exitStatuses.length ==> plan.exitStatuses[j] !== "unreadable")
  //@ ensures \result.kind === "no_route" ==> !plan.hasRecovery
  //@ ensures \result.kind === "no_route" ==> forall(j: nat, j < plan.exitStatuses.length ==> plan.exitStatuses[j] === "closed")
  //@ ensures \result.closedExitIndexes.length <= plan.exitStatuses.length
  //@ ensures forall(k: nat, k < \result.closedExitIndexes.length ==> (0 <= \result.closedExitIndexes[k] && \result.closedExitIndexes[k] < plan.exitStatuses.length && plan.exitStatuses[\result.closedExitIndexes[k]] === "closed"))
  //@ ensures forall(k: nat, k + 1 < \result.closedExitIndexes.length ==> \result.closedExitIndexes[k] < \result.closedExitIndexes[k + 1])
  if (plan.hasRecovery) {
    let i = 0;
    while (i < plan.exitStatuses.length) {
      //@ invariant 0 <= i && i <= plan.exitStatuses.length
      //@ invariant forall(j: nat, j < i ==> plan.exitStatuses[j] !== "unreadable")
      if (plan.exitStatuses[i] === "unreadable")
        return { kind: "unreadable", exitIndex: i, closedExitIndexes: [] };
      i = i + 1;
    }
    return { kind: "choose", closedExitIndexes: [] };
  }
  let closedExitIndexes: number[] = [];
  let i = 0;
  while (i < plan.exitStatuses.length) {
    //@ invariant 0 <= i && i <= plan.exitStatuses.length
    //@ invariant forall(j: nat, j < i ==> plan.exitStatuses[j] === "closed")
    //@ invariant forall(k: nat, k < closedExitIndexes.length ==> (0 <= closedExitIndexes[k] && closedExitIndexes[k] < i && plan.exitStatuses[closedExitIndexes[k]] === "closed"))
    //@ invariant closedExitIndexes.length <= i
    //@ invariant forall(k: nat, k + 1 < closedExitIndexes.length ==> closedExitIndexes[k] < closedExitIndexes[k + 1])
    //@ invariant forall(j: nat, j < i && plan.exitStatuses[j] === "closed" ==> closedExitIndexes.includes(j))
    const status = plan.exitStatuses[i];
    if (status === "open")
      return { kind: "prepare", exitIndex: i, closedExitIndexes: [...closedExitIndexes] };
    if (status === "unreadable")
      return { kind: "unreadable", exitIndex: i, closedExitIndexes: [...closedExitIndexes] };
    closedExitIndexes = [...closedExitIndexes, i];
    i = i + 1;
  }
  return { kind: "no_route", closedExitIndexes };
}
