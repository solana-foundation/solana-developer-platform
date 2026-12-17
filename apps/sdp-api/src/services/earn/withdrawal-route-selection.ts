/**
 * The pure decision core of SDP's one withdrawal routing rule (ADR 0013), extracted from
 * `selectStrategyWithdrawal` so it can be formally verified.
 *
 * Everything the rule decides rests on two inputs: how planning read each exit (`open`,
 * `closed`, `unreadable`, best first), and whether a recovery waits for the caller. The rule,
 * for a withdrawal that named no route:
 *
 * 1. A recovery on record is never prepared. It pays nothing, so the caller chooses; every
 *    unreadable exit anywhere is a 503 rather than a dropped option.
 * 2. Otherwise SDP prepares the first open exit in plan order — instant before delayed, by the
 *    planner's table order — and every closed exit before it is passed over and logged.
 * 3. An exit SDP couldn't read stops the walk: it is never passed over for a slower route.
 * 4. Only when every exit is closed does the walk fall through to the reasons error.
 *
 * The decision names an exit by position; the caller resolves positions back to live routes,
 * reasons and causes. The verified contract is stated below; re-run it with
 * `lsc check --backend=dafny apps/sdp-api/src/services/earn/withdrawal-route-selection.ts`
 * (see `docs/verification/earn-withdrawal-route-selection.md`).
 */

/** How planning read one exit: open, closed with a reason, or unreadable. */
export type WithdrawalExitStatus = "open" | "closed" | "unreadable";

/** What SDP does with a withdrawal that named no route. */
export interface WithdrawalRouteDecision {
  /** `prepare` an exit, `offer` a choice, or stop for an unreadable or fully closed walk. */
  readonly action: "prepare" | "offer" | "unreadable" | "closed";
  /**
   * The position of the exit to prepare or rethrow for. Meaningful only for `prepare` and
   * `unreadable`; 0 otherwise.
   */
  readonly exitIndex: number;
  /**
   * How many leading exits the walk passed over because they were closed: the ones the caller
   * logs. 0 when the walk never scanned (an offer, or an unreadable exit while recoveries
   * wait), the stopping position otherwise.
   */
  readonly passedClosedCount: number;
}

/**
 * SDP's default withdrawal routing decision, for every provider and every caller that named no
 * route. Verified for every combination of exit statuses and recovery counts, not just the
 * tested ones: the contract below pins the first open exit, the never-passed unreadable exit,
 * the never-prepared recovery, and the closed exits that get logged.
 */
export function decideDefaultWithdrawalRoute(
  exitStatuses: readonly WithdrawalExitStatus[],
  recoveryCount: number
): WithdrawalRouteDecision {
  //@ verify
  //@ contract Applies ADR 0013's default routing rule to the planned exits: with recoveries waiting, offer the choice (any unreadable exit stops it); otherwise prepare the first open exit, passing over and logging closed ones, and stop at an unreadable exit; a fully closed walk answers with its reasons.
  //@ requires recoveryCount >= 0
  //@ ensures \result.action === "prepare" ==> recoveryCount === 0 && \result.exitIndex >= 0 && \result.exitIndex < exitStatuses.length && exitStatuses[\result.exitIndex] === "open" && \result.passedClosedCount === \result.exitIndex && forall(i: nat, i < \result.exitIndex ==> exitStatuses[i] === "closed")
  //@ ensures \result.action === "unreadable" && recoveryCount === 0 ==> \result.exitIndex >= 0 && \result.exitIndex < exitStatuses.length && exitStatuses[\result.exitIndex] === "unreadable" && \result.passedClosedCount === \result.exitIndex && forall(i: nat, i < \result.exitIndex ==> exitStatuses[i] === "closed")
  //@ ensures \result.action === "unreadable" && recoveryCount > 0 ==> \result.exitIndex >= 0 && \result.exitIndex < exitStatuses.length && exitStatuses[\result.exitIndex] === "unreadable" && \result.passedClosedCount === 0 && forall(i: nat, i < \result.exitIndex ==> exitStatuses[i] !== "unreadable")
  //@ ensures \result.action === "offer" ==> recoveryCount > 0 && \result.passedClosedCount === 0 && forall(i: nat, i < exitStatuses.length ==> exitStatuses[i] !== "unreadable")
  //@ ensures \result.action === "closed" ==> recoveryCount === 0 && \result.passedClosedCount === exitStatuses.length && forall(i: nat, i < exitStatuses.length ==> exitStatuses[i] === "closed")
  //@ ensures recoveryCount === 0 && exists(o: nat, o < exitStatuses.length && exitStatuses[o] === "open" && forall(i: nat, i < o ==> exitStatuses[i] === "closed")) ==> \result.action === "prepare"
  if (recoveryCount > 0) {
    // The caller chooses among every exit, so one SDP couldn't read is a 503, never dropped.
    let index = 0;
    while (index < exitStatuses.length) {
      //@ invariant 0 <= index && index <= exitStatuses.length
      //@ invariant forall(j: nat, j < index ==> exitStatuses[j] !== "unreadable")
      if (exitStatuses[index] === "unreadable")
        return { action: "unreadable", exitIndex: index, passedClosedCount: 0 };
      index = index + 1;
    }
    return { action: "offer", exitIndex: 0, passedClosedCount: 0 };
  }
  let walked = 0;
  while (walked < exitStatuses.length) {
    //@ invariant 0 <= walked && walked <= exitStatuses.length
    //@ invariant forall(j: nat, j < walked ==> exitStatuses[j] === "closed")
    if (exitStatuses[walked] === "open")
      return { action: "prepare", exitIndex: walked, passedClosedCount: walked };
    if (exitStatuses[walked] === "unreadable")
      return { action: "unreadable", exitIndex: walked, passedClosedCount: walked };
    walked = walked + 1;
  }
  return { action: "closed", exitIndex: 0, passedClosedCount: exitStatuses.length };
}
