/**
 * The verified kernel of the action-grant decision: the string-level core of
 * {@link ./actions.ts} isolated as a pure module and formally verified with
 * LemmaScript (Dafny backend).
 *
 * ## The invariant
 *
 * An API key is authorized by `apiKeyMayPerform` (the one gate
 * `apps/sdp-api/src/lib/auth.ts` consults), and the platform's hard rule is
 * that a key can never act on key, member, organization, project or feedback
 * administration, or on any `configure`, no matter what its stored grant row
 * says. What is proven here, for **every** grant list and **every**
 * well-formed action string (not just the enumerated registry), is:
 *
 * 1. Parse faithfulness (`actionParseRoundTrips`): for a dotted string, the
 *    `module`/`verb` split round-trips, so every theorem below talks about
 *    the module and verb the string actually names.
 * 2. Coverage never crosses modules or rises above `read`
 *    (`coverageStaysInModule`): `grantsCoverAction(grants, action)` holds only
 *    when `action` is itself in `grants`, or some grant of action's own module
 *    with verb `manage`/`execute` covers action's `read`. A grant can never
 *    read across a module boundary and never escalates a verb upward.
 * 3. The guard is absolute (`apiKeyMayPerformNeverForbidden`): whenever
 *    `apiKeyMayPerform` authorizes an action, that action is not forbidden —
 *    even for a grant list naming forbidden actions (a tampered row).
 * 4. Grantability is closed under coverage (`grantableGrantsStayGrantable`):
 *    when every grant is grantable, coverage cannot promote any action into a
 *    forbidden one — no laundering through the same-module `read` implication.
 *
 * Theorems 2 and 4 carry the proof content; 3 is the composition the runtime
 * gate relies on, and 1 grounds the other three. See
 * `docs/verification/actions-grant-kernel.md` for the full statement, the
 * model boundary, and how to re-run the proof.
 *
 * ## Isolation contract
 *
 * Every function here is behavior-identical to its counterpart in
 * `actions.ts` (which delegates to these and re-types the results to the
 * `Action` registry types). The `indexOf(".") >= 0` preconditions are the
 * verification model's spelling of the `Action` typed domain: a registry
 * action is always `${module}.${verb}`, so it always contains a dot. The
 * bridge test in `apps/sdp-api/src/lib/actions-registry.test.ts` pins that
 * premise: every string in `ACTIONS` is dotted. The functions still run on
 * any input with the same JavaScript semantics as before; the preconditions
 * only bound what the *proof* claims.
 */

/**
 * The module half of `module.verb`: everything before the first dot.
 */
export function actionModuleOf(action: string): string {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  return action.slice(0, action.indexOf("."));
}

/**
 * The verb half of `module.verb`: everything after the first dot.
 */
export function actionVerbOf(action: string): string {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  return action.slice(action.indexOf(".") + 1);
}

/**
 * Actions an API key may never hold: key, member, organization, project and
 * feedback administration, and every provider or credential setup. The
 * implementation `actions.ts` delegates to.
 */
export function isApiKeyForbiddenAction(action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  const module = actionModuleOf(action);
  return (
    module === "api_keys" ||
    module === "members" ||
    module === "feedback" ||
    module === "organizations" ||
    module === "projects" ||
    actionVerbOf(action) === "configure"
  );
}

/** Every action an API key may hold. The implementation `actions.ts` delegates to. */
export function isApiKeyGrantableAction(action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  return !isApiKeyForbiddenAction(action);
}

/**
 * Whether a list of grants covers an action: the action itself, or, for a
 * `read`, the same module's `manage` or `execute`. The implementation
 * `actions.ts` delegates to.
 */
export function grantsCoverAction(grants: readonly string[], action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  //@ requires forall(g: string, g in grants ==> g.indexOf(".") >= 0)
  if (grants.includes(action)) {
    return true;
  }
  if (actionVerbOf(action) !== "read") {
    return false;
  }
  const module = actionModuleOf(action);
  return grants.some(
    (grant) =>
      actionModuleOf(grant) === module &&
      (actionVerbOf(grant) === "manage" || actionVerbOf(grant) === "execute")
  );
}

/**
 * Whether an API key holding these grants may perform the action. A forbidden
 * action is refused even when a stored row names it. The implementation
 * `actions.ts` delegates to.
 */
export function apiKeyMayPerform(grants: readonly string[], action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  //@ requires forall(g: string, g in grants ==> g.indexOf(".") >= 0)
  return isApiKeyGrantableAction(action) && grantsCoverAction(grants, action);
}

/**
 * Theorem 1 — parse faithfulness. For every dotted string, the
 * `module`/`verb` split round-trips: joining the two halves back with the
 * dot reproduces the string. Grounds theorems 2-4: their module and verb
 * comparisons are about the string's own dot, not an artifact of the split.
 */
export function actionParseRoundTrips(action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  //@ ensures \result === true
  return `${actionModuleOf(action)}.${actionVerbOf(action)}` === action;
}

/**
 * Theorem 2 — coverage never crosses modules nor rises above `read`. When
 * `grantsCoverAction` authorizes `action` for `grants`, either the action is
 * itself a held grant, or some grant of action's own module, with verb
 * `manage` or `execute`, covers action's `read`.
 */
export function coverageStaysInModule(grants: readonly string[], action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  //@ requires forall(g: string, g in grants ==> g.indexOf(".") >= 0)
  //@ ensures \result ==> (action in grants) || exists(g: string, g in grants && actionModuleOf(g) === actionModuleOf(action) && actionVerbOf(action) === "read" && (actionVerbOf(g) === "manage" || actionVerbOf(g) === "execute"))
  return grantsCoverAction(grants, action);
}

/**
 * Theorem 3 — the guard is absolute. Whenever `apiKeyMayPerform` authorizes
 * an action for any grant list, that action is not forbidden. A grant row
 * naming forbidden actions cannot authorize them.
 */
export function apiKeyMayPerformNeverForbidden(grants: readonly string[], action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  //@ requires forall(g: string, g in grants ==> g.indexOf(".") >= 0)
  //@ ensures \result ==> !isApiKeyForbiddenAction(action)
  return apiKeyMayPerform(grants, action);
}

/**
 * Theorem 4 — grantability is closed under coverage. When every grant in the
 * list is grantable, whatever `grantsCoverAction` authorizes is grantable
 * too: the same-module `read` implication cannot launder a forbidden action
 * out of a clean grant list.
 */
export function grantableGrantsStayGrantable(grants: readonly string[], action: string): boolean {
  //@ verify
  //@ requires action.indexOf(".") >= 0
  //@ requires forall(g: string, g in grants ==> (g.indexOf(".") >= 0 && !isApiKeyForbiddenAction(g)))
  //@ ensures \result ==> !isApiKeyForbiddenAction(action)
  return grantsCoverAction(grants, action);
}
