/**
 * SDP's one withdrawal routing rule (ADR 0013), isolated as a pure decision.
 *
 * `selectStrategyWithdrawal` (in `strategy-queued-operations.service.ts`) applies the rule and
 * performs its effects — logging the exits it passes over and raising the API errors. The
 * `decide…` functions here are total and pure, which is what makes the rule formally
 * verifiable: they are annotated with LemmaScript contracts and proven with
 * `lsc check --backend=dafny withdrawal-route-selection.ts`. The proven rule:
 *
 * - A recovery is prepared only when the caller named one, by its exact id. SDP never picks a
 *   recovery by itself, because a recovery pays nothing.
 * - An unnamed withdrawal prepares the first open exit in the plan's order — instant before
 *   delayed, given the plan's construction contract below — and no open exit is ever passed
 *   over for a slower one.
 * - An exit SDP couldn't read stops the scan with a provider failure, so an outage never moves
 *   anyone onto a slower route.
 * - A route the caller named is prepared when it is open, refused with its own reason when it
 *   is closed, and never silently swapped for another route.
 *
 * The `requires` clauses state the plan's construction facts, which `planStrategyWithdrawal`
 * establishes for every plan it returns (pinned by its tests): exits appear best first with at
 * most one exit per route id, each open exit's choice carries its route's id and a non-recovery
 * kind, and every recovery choice carries the recovery kind.
 *
 * The one trusted, unverified lookup is `resolveNamedRoute`, an `//@ extern` axiom over
 * `earnWithdrawalRouteOf`'s route-table search (unit-tested in the shared route-table tests);
 * everything around it is proven.
 */
import type {
  EarnVaultQueuedWithdrawalRequestLookup,
  EarnVaultTransactionPlan,
} from "@sdp/earn/types";
import type { EarnWithdrawalRoute } from "@sdp/types/earn-withdrawal-routes";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import type { OperationOption } from "@sdp/types/operations";
import type { EarnProviderId } from "@sdp/types/provider-access";
import type { EarnVaultWithdrawalRequestRow } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import type { StrategyWithdrawalRecoveryDeferredError } from "./strategy-withdrawal-recovery.service";
import type { AsyncWithdrawalTermsInput } from "./vault-queued-withdraw.service";

//@ declare-type EarnWithdrawalRoute { id: string, purpose: string, settlement: string, label: string }
//@ declare-type PreparedStrategyWithdrawalChoice { id: string, kind: string }
//@ declare-type StrategyWithdrawalPlan { exits: PlannedWithdrawalExit[], recoveries: PreparedStrategyWithdrawalChoice[] }
//@ declare-type WithdrawalRouteRequest { id: string, mechanism?: string }

/** One withdrawal route SDP can prepare, with everything its build needs. */
export interface PreparedStrategyWithdrawalChoice {
  id: string;
  /** Which builder prepares it: the vault's own exit, a provider request, or a recovery. */
  kind: "direct" | "queued" | "recovery";
  option: OperationOption;
  terms?: AsyncWithdrawalTermsInput;
  recovery?: EarnVaultWithdrawalRequestRow;
  /** Reuse only the live proof from this call's choice planning. Never store it. */
  recoveryProof?: EarnVaultQueuedWithdrawalRequestLookup;
  /** The owner authorizes the current request at execution, including replacements. */
  currentRedemptionRelease?: {
    request: EarnVaultWithdrawalRequestRow;
    plan: EarnVaultTransactionPlan;
  };
}

/**
 * What planning found for one exit. `closed` means the provider or the vault said no to this
 * request (its sentence, when it gave one). `unreadable` means SDP couldn't tell, so that exit
 * can't be passed over for a slower one.
 */
export type PlannedWithdrawalExitOutcome =
  | { readonly status: "open"; readonly choice: PreparedStrategyWithdrawalChoice }
  | { readonly status: "closed"; readonly reason: string | null }
  | { readonly status: "unreadable"; readonly cause: unknown };

/** One exit the strategy offers for this withdrawal, and what planning found. */
export interface PlannedWithdrawalExit {
  readonly route: EarnWithdrawalRoute; //@ type EarnWithdrawalRoute
  readonly outcome: PlannedWithdrawalExitOutcome;
}

/** Every route one withdrawal could take, read and quoted once. */
export interface StrategyWithdrawalPlan {
  readonly provider: EarnProviderId;
  /** Exits the strategy's capabilities offer, best first. */
  readonly exits: readonly PlannedWithdrawalExit[];
  /** Recoveries on record. They pay nothing, so the caller always picks one. */
  readonly recoveries: readonly PreparedStrategyWithdrawalChoice[];
  /** A recorded recovery SDP couldn't confirm in this call; retryable. */
  readonly deferred: StrategyWithdrawalRecoveryDeferredError | null;
}

/** A route a caller names: an option from reviewed terms, or a request's exit route id. */
export type WithdrawalRouteRequest = Pick<OperationOption, "id" | "mechanism">;

/** A closed exit SDP passed over, as the routing rule logs it. */
export interface ClosedWithdrawalExitLog {
  route: string;
  reason: string | null;
}

/**
 * What the routing rule decides. The caller's effects hang off this: `prepare` and `choose`
 * become the withdrawal's selection, `refuse` becomes its 400 (after a recorded deferred
 * failure), and `provider-failure` rethrows the unreadable exit's cause as the sanitized 503.
 */
export type WithdrawalRouteDecision =
  | {
      readonly action: "prepare";
      readonly choice: PreparedStrategyWithdrawalChoice;
      /** The other open exits, in plan order, listed beside the prepared option. */
      readonly others: readonly PreparedStrategyWithdrawalChoice[];
      /** The closed exits passed over before this decision, in scan order. */
      readonly closedLog: readonly ClosedWithdrawalExitLog[];
    }
  | {
      readonly action: "choose";
      /** The open exits best first, then the recoveries on record. */
      readonly choices: readonly PreparedStrategyWithdrawalChoice[];
      readonly closedLog: readonly ClosedWithdrawalExitLog[];
    }
  | {
      readonly action: "refuse";
      readonly message: string;
      readonly closedLog: readonly ClosedWithdrawalExitLog[];
    }
  | {
      readonly action: "provider-failure";
      readonly cause: unknown;
      readonly closedLog: readonly ClosedWithdrawalExitLog[];
    };

const NO_OPEN_ROUTE = "No supported withdrawal route is currently available";

/** How `resolveNamedRoute` reports the route a named request resolves to. */
export type NamedRouteResolution =
  | { readonly shape: "none" }
  | { readonly shape: "exit"; readonly routeId: string; readonly label: string }
  | { readonly shape: "recovery" };

/**
 * The route a named request resolves to, from SDP's withdrawal route table.
 *
 * `//@ extern`: the table search is outside the verified model, so the rule is proven
 * parametric over one deterministic resolution — the same axiom shape LemmaScript uses for
 * cross-file calls. Its real body is that table lookup, projected; it is pinned by the
 * shared route-table tests.
 */
//@ extern
export function resolveNamedRoute(wanted: WithdrawalRouteRequest): NamedRouteResolution {
  const route = earnWithdrawalRouteOf(wanted);
  if (route === null) return { shape: "none" };
  if (route.purpose === "recovery") return { shape: "recovery" };
  return { shape: "exit", routeId: route.id, label: route.label };
}

/** The planned exits that are open right now, best first, as their choices. */
function openChoices(plan: StrategyWithdrawalPlan): PreparedStrategyWithdrawalChoice[] {
  //@ verify
  //@ ensures forall(c: PreparedStrategyWithdrawalChoice, c in \result ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice.id === c.id))
  let choices: PreparedStrategyWithdrawalChoice[] = [];
  for (const exit of plan.exits) {
    //@ invariant forall(c: PreparedStrategyWithdrawalChoice, c in choices ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice.id === c.id))
    if (exit.outcome.status === "open") {
      choices = [...choices, exit.outcome.choice];
    }
  }
  return choices;
}

/** The choice every prepare decision carries beside the prepared one: the other open exits. */
function othersBeside(
  plan: StrategyWithdrawalPlan,
  choice: PreparedStrategyWithdrawalChoice
): PreparedStrategyWithdrawalChoice[] {
  //@ verify
  //@ ensures forall(c: PreparedStrategyWithdrawalChoice, c in \result ==> c.id !== choice.id && exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice.id === c.id))
  let others: PreparedStrategyWithdrawalChoice[] = [];
  for (const exit of plan.exits) {
    //@ invariant forall(c: PreparedStrategyWithdrawalChoice, c in others ==> c.id !== choice.id && exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && plan.exits[i].outcome.choice.id === c.id))
    if (exit.outcome.status === "open" && exit.outcome.choice.id !== choice.id) {
      others = [...others, exit.outcome.choice];
    }
  }
  return others;
}

/**
 * The routing rule for a withdrawal that names a route (the request's `route`, a refresh's
 * `optionId`, or the route a refresh keeps): the named route is prepared when it is open, and
 * answered with its own reason when it isn't. A named recovery is prepared only by its exact
 * id from the recoveries on record.
 */
export function decideNamedWithdrawalRoute(
  plan: StrategyWithdrawalPlan,
  wanted: WithdrawalRouteRequest
): WithdrawalRouteDecision {
  //@ verify
  //@ requires forall(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" ==> plan.exits[i].outcome.choice.id === plan.exits[i].route.id)
  //@ requires forall(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" ==> plan.exits[i].outcome.choice.kind !== "recovery")
  //@ requires forall(i: nat, forall(k: nat, i < k && k < plan.exits.length ==> plan.exits[i].route.id !== plan.exits[k].route.id))
  //@ requires forall(r: nat, r < plan.recoveries.length ==> plan.recoveries[r].kind === "recovery")
  //@ ensures resolveNamedRoute(wanted).shape === "none" ==> \result.action === "refuse"
  //@ ensures resolveNamedRoute(wanted).shape === "recovery" && \result.action === "prepare" ==> \result.choice.kind === "recovery" && \result.choice.id === wanted.id
  //@ ensures resolveNamedRoute(wanted).shape === "recovery" ==> \result.action !== "provider-failure"
  //@ ensures resolveNamedRoute(wanted).shape === "exit" && \result.action === "prepare" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].route.id === resolveNamedRoute(wanted).routeId && plan.exits[i].outcome.status === "open" && \result.choice.id === plan.exits[i].outcome.choice.id)
  //@ ensures resolveNamedRoute(wanted).shape === "exit" && (exists(i: nat, i < plan.exits.length && plan.exits[i].route.id === resolveNamedRoute(wanted).routeId && plan.exits[i].outcome.status === "open")) ==> \result.action === "prepare"
  //@ ensures resolveNamedRoute(wanted).shape === "exit" && \result.action === "refuse" ==> forall(i: nat, i < plan.exits.length && plan.exits[i].route.id === resolveNamedRoute(wanted).routeId ==> plan.exits[i].outcome.status !== "open")
  //@ ensures resolveNamedRoute(wanted).shape === "exit" && \result.action === "provider-failure" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].route.id === resolveNamedRoute(wanted).routeId && plan.exits[i].outcome.status === "unreadable")
  //@ ensures \result.action === "prepare" && \result.choice.kind === "recovery" ==> resolveNamedRoute(wanted).shape === "recovery" && \result.choice.id === wanted.id
  const resolution = resolveNamedRoute(wanted);
  if (resolution.shape === "recovery") {
    const recovery = plan.recoveries.find((choice) => choice.id === wanted.id);
    if (recovery === undefined) {
      return {
        action: "refuse",
        message: "That recovery is no longer available for this position",
        closedLog: [],
      };
    }
    return { action: "prepare", choice: recovery, others: [], closedLog: [] };
  }
  if (resolution.shape === "exit") {
    const exit = plan.exits.find((planned) => planned.route.id === resolution.routeId);
    if (exit === undefined) {
      return {
        action: "refuse",
        message: `This strategy has no ${resolution.label.toLowerCase()} route`,
        closedLog: [],
      };
    }
    // An if-chain, not a switch: the `never` default guard for a status this union forbids
    // lives in `selectStrategyWithdrawal`, because a skipped switch default lowers to a
    // redundant Dafny match arm that fails verification on warnings.
    if (exit.outcome.status === "open") {
      return {
        action: "prepare",
        choice: exit.outcome.choice,
        others: othersBeside(plan, exit.outcome.choice),
        closedLog: [],
      };
    }
    if (exit.outcome.status === "unreadable") {
      return { action: "provider-failure", cause: exit.outcome.cause, closedLog: [] };
    }
    return {
      action: "refuse",
      message: exit.outcome.reason ?? `${resolution.label} isn't available right now`,
      closedLog: [],
    };
  }
  return {
    action: "refuse",
    message: "Choose one of the reviewed withdrawal options",
    closedLog: [],
  };
}

/**
 * The routing rule for a withdrawal that names no route.
 *
 * A recovery on record waits for the caller to choose (`select_option`): it pays nothing, so
 * SDP never picks one — the decision is `choose`, listing the open exits and the recoveries.
 * Otherwise SDP scans the exits best first: the first open exit is prepared, a closed exit is
 * passed over (and logged by the caller), and an exit SDP couldn't read stops the scan with a
 * provider failure, so an outage never moves anyone onto a slower route.
 */
export function decideUnnamedWithdrawalRoute(
  plan: StrategyWithdrawalPlan
): WithdrawalRouteDecision {
  //@ verify
  //@ requires forall(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" ==> plan.exits[i].outcome.choice.id === plan.exits[i].route.id)
  //@ requires forall(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" ==> plan.exits[i].outcome.choice.kind !== "recovery")
  //@ requires forall(i: nat, forall(k: nat, i < k && k < plan.exits.length ==> plan.exits[i].route.id !== plan.exits[k].route.id))
  //@ requires forall(i: nat, forall(k: nat, i < k && k < plan.exits.length && plan.exits[k].route.settlement === "instant" ==> plan.exits[i].route.settlement === "instant"))
  //@ requires forall(i: nat, forall(k: nat, i < k && k < plan.exits.length && plan.exits[i].route.settlement === "instant" ==> plan.exits[k].route.settlement !== "instant"))
  //@ requires forall(r: nat, r < plan.recoveries.length ==> plan.recoveries[r].kind === "recovery")
  //@ ensures \result.action === "prepare" ==> \result.choice.kind !== "recovery"
  //@ ensures \result.action === "prepare" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "open" && \result.choice.id === plan.exits[i].outcome.choice.id && forall(j: nat, j < i ==> plan.exits[j].outcome.status === "closed"))
  //@ ensures \result.action === "prepare" ==> forall(k: nat, k < plan.exits.length && plan.exits[k].outcome.status === "open" && plan.exits[k].route.settlement === "instant" ==> \result.choice.id === plan.exits[k].outcome.choice.id)
  //@ ensures \result.action === "provider-failure" ==> exists(i: nat, i < plan.exits.length && plan.exits[i].outcome.status === "unreadable" && \result.cause === plan.exits[i].outcome.cause && forall(j: nat, j < i ==> plan.exits[j].outcome.status !== "unreadable"))
  //@ ensures plan.recoveries.length > 0 ==> \result.action !== "prepare"
  //@ ensures plan.recoveries.length > 0 && \result.action === "choose" ==> forall(i: nat, i < plan.exits.length ==> plan.exits[i].outcome.status !== "unreadable")
  //@ ensures plan.recoveries.length === 0 && (forall(i: nat, i < plan.exits.length ==> plan.exits[i].outcome.status === "closed")) ==> \result.action === "refuse"
  if (plan.recoveries.length > 0) {
    // The caller chooses among every exit, so one SDP couldn't read is a 503, never dropped.
    for (const exit of plan.exits) {
      //@ invariant forall(j: nat, j < _exit_idx ==> plan.exits[j].outcome.status !== "unreadable")
      if (exit.outcome.status === "unreadable") {
        return { action: "provider-failure", cause: exit.outcome.cause, closedLog: [] };
      }
    }
    return {
      action: "choose",
      choices: [...openChoices(plan), ...plan.recoveries],
      closedLog: [],
    };
  }
  let closedLog: ClosedWithdrawalExitLog[] = [];
  let reasons: string[] = [];
  for (const exit of plan.exits) {
    //@ invariant forall(j: nat, j < _exit_idx2 ==> plan.exits[j].outcome.status === "closed")
    if (exit.outcome.status === "open") {
      return {
        action: "prepare",
        choice: exit.outcome.choice,
        others: othersBeside(plan, exit.outcome.choice),
        closedLog,
      };
    }
    if (exit.outcome.status === "unreadable") {
      return { action: "provider-failure", cause: exit.outcome.cause, closedLog };
    }
    closedLog = [...closedLog, { route: exit.route.id, reason: exit.outcome.reason }];
    if (exit.outcome.reason !== null) {
      reasons = [...reasons, exit.outcome.reason];
    }
  }
  return {
    action: "refuse",
    message: reasons.length === 0 ? NO_OPEN_ROUTE : `${NO_OPEN_ROUTE}: ${reasons.join("; ")}`,
    closedLog,
  };
}
