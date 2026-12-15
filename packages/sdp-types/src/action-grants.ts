/**
 * The verified grant-ledger kernel behind `./actions`.
 *
 * Every action is modeled as a plain `string` of the shape `${module}.${verb}`,
 * and the registry, alias table and forbidden-module list are passed in as
 * data — so the proofs below hold for any instantiation, including the real
 * ones in `actions.ts` (`ACTIONS`, `ACTION_ALIASES`,
 * `API_KEY_FORBIDDEN_MODULES`).
 *
 * Verified with LemmaScript (`lsc check --backend=dafny`, see
 * `action-grants.dfy` for the proofs and
 * `docs/verified/action-grants.md` for what is proven):
 *
 * - `parseJoinRoundTrip` — every `module.verb` with a dotless module parses
 *   back to its module and verb, and rejoins to the original string.
 * - `expandGrantsCore` — expansion is fail closed: every result element is a
 *   registry action that a stored string named outright or reached through an
 *   alias piece, and the result has no duplicates.
 * - `normalizeGrantsCore` — the result's element set is exactly
 *   `grants ∩ actions` (coverage and set-exactness), with no duplicates.
 * - `apiKeyMayPerformCore` — a forbidden action is never authorized, whatever
 *   the stored column contains.
 *
 * The functions keep the runtime behavior of the code they replaced
 * (`actions.ts` before the kernel was extracted); `actions.ts` delegates to
 * them and owns the registry.
 */

/** One action module's slice of the registry: its verbs, in dashboard order. */
export interface ActionRegistryEntry {
  readonly module: string;
  readonly verbs: readonly string[];
}

/** The registry as data, so the ledger proofs hold for any instantiation. */
export type ActionRegistry = readonly ActionRegistryEntry[];

/** One alias entry: a retired grant name and every action it became. */
export interface ActionAliasEntry {
  readonly name: string;
  readonly pieces: readonly string[];
}

/** Joins a module and verb into the action's stored form. */
export function joinAction(module: string, verb: string): string {
  //@ verify
  return `${module}.${verb}`;
}

/** The module half of an action's `module.verb` form. */
export function parseActionModule(action: string): string {
  //@ verify
  const dot = action.indexOf(".");
  // `slice(0, -1)` drops the last character; the explicit bound keeps that
  // exact runtime behavior while giving the verifier a well-formed range.
  const end = dot === -1 ? Math.max(action.length - 1, 0) : dot;
  return action.slice(0, end);
}

/** The verb half of an action's `module.verb` form. */
export function parseActionVerb(action: string): string {
  //@ verify
  return action.slice(action.indexOf(".") + 1);
}

/**
 * Parsing round-trips for every registry action: the module names no dot, so
 * the first dot separates, and module.verb reconstructs the action exactly.
 */
export function parseJoinRoundTrip(module: string, verb: string): boolean {
  //@ verify
  //@ requires forall(i: nat, i < module.length ==> module[i] !== ".")
  //@ requires module.length > 0
  //@ requires verb.length > 0
  //@ ensures \result
  const action = joinAction(module, verb);
  return (
    parseActionModule(action) === module &&
    parseActionVerb(action) === verb &&
    joinAction(parseActionModule(action), parseActionVerb(action)) === action
  );
}

/**
 * Whether an action is one an API key may never hold: its module is
 * administration, or its verb is provider or credential setup.
 */
export function isForbiddenAction(action: string, forbiddenModules: readonly string[]): boolean {
  //@ verify
  //@ ensures \result == (forbiddenModules.includes(parseActionModule(action)) || parseActionVerb(action) === "configure")
  return (
    forbiddenModules.includes(parseActionModule(action)) || parseActionVerb(action) === "configure"
  );
}

/**
 * Whether a list of grants covers an action: the action itself, or, for a
 * `read`, the same module's `manage` or `execute`.
 */
export function grantsCoverCore(grants: readonly string[], action: string): boolean {
  //@ verify
  //@ ensures \result ==> grants.includes(action) || (parseActionVerb(action) === "read" && exists(g: nat, g < grants.length && parseActionModule(grants[g]) === parseActionModule(action) && (parseActionVerb(grants[g]) === "manage" || parseActionVerb(grants[g]) === "execute")))
  if (grants.includes(action)) {
    return true;
  }
  if (parseActionVerb(action) !== "read") {
    return false;
  }
  const module = parseActionModule(action);
  return grants.some(
    (grant) =>
      parseActionModule(grant) === module &&
      (parseActionVerb(grant) === "manage" || parseActionVerb(grant) === "execute")
  );
}

/**
 * Whether an API key holding these grants may perform the action. A forbidden
 * action is refused even when a stored row names it.
 */
export function apiKeyMayPerformCore(
  grants: readonly string[],
  action: string,
  forbiddenModules: readonly string[]
): boolean {
  //@ verify
  //@ ensures \result ==> !isForbiddenAction(action, forbiddenModules)
  return isForbiddenAction(action, forbiddenModules) === false && grantsCoverCore(grants, action);
}

/**
 * Whether a stored value names `a` outright or is a retired name whose alias
 * pieces include it — the only ways expansion can arrive at an action.
 */
export function namedOrAliased(
  aliases: readonly ActionAliasEntry[],
  stored: readonly string[],
  a: string
): boolean {
  //@ verify
  //@ ensures \result == (stored.includes(a) || exists(p: nat, p < aliases.length && stored.includes(aliases[p].name) && aliases[p].pieces.includes(a)))
  return (
    stored.includes(a) ||
    aliases.some((entry) => stored.includes(entry.name) && entry.pieces.includes(a))
  );
}

/**
 * The grants a key holds, from its stored column: registry actions named
 * outright or via alias pieces, unknown strings dropped (they grant nothing:
 * fail closed), deduped.
 *
 * The result follows the registry order of `actions` at runtime, and the tests
 * cover that ordering; it is not part of the verified contract.
 */
export function expandGrantsCore(
  actions: readonly string[],
  aliases: readonly ActionAliasEntry[],
  stored: readonly string[]
): string[] {
  //@ verify
  //@ requires forall(i: nat, forall(j: nat, i < j && j < actions.length ==> actions[i] !== actions[j]))
  //@ ensures forall(a: string, \result.includes(a) ==> actions.includes(a))
  //@ ensures forall(a: string, \result.includes(a) ==> namedOrAliased(aliases, stored, a))
  //@ ensures forall(i: nat, forall(j: nat, i < j && j < \result.length ==> \result[i] !== \result[j]))
  const held = new Set<string>();
  for (let i = 0; i < stored.length; i++) {
    //@ invariant 0 <= i && i <= stored.length
    //@ invariant forall(a: string, held.has(a) ==> namedOrAliased(aliases, stored.slice(0, i), a))
    const value = stored[i];
    if (actions.includes(value)) {
      held.add(value);
      continue;
    }
    for (let p = 0; p < aliases.length; p++) {
      //@ invariant 0 <= p && p <= aliases.length
      //@ invariant forall(a: string, held.has(a) ==> (namedOrAliased(aliases, stored.slice(0, i + 1), a) || (p < aliases.length && aliases[p].name === value && aliases[p].pieces.includes(a))))
      if (aliases[p].name === value) {
        const pieces = aliases[p].pieces;
        for (let q = 0; q < pieces.length; q++) {
          //@ invariant 0 <= q && q <= pieces.length
          //@ invariant forall(a: string, held.has(a) ==> (namedOrAliased(aliases, stored.slice(0, i + 1), a) || (aliases[p].name === value && aliases[p].pieces.includes(a))))
          held.add(pieces[q]);
        }
      }
    }
  }
  return actions.filter((action) => held.has(action));
}

/**
 * Stable storage form of a grant list: unique, and covering exactly the
 * registry actions the input grants name.
 *
 * The result follows the registry order of `actions` at runtime, and the tests
 * cover that ordering; it is not part of the verified contract.
 */
export function normalizeGrantsCore(
  actions: readonly string[],
  grants: readonly string[]
): string[] {
  //@ verify
  //@ requires forall(i: nat, forall(j: nat, i < j && j < actions.length ==> actions[i] !== actions[j]))
  //@ ensures forall(a: string, \result.includes(a) == (grants.includes(a) && actions.includes(a)))
  //@ ensures forall(i: nat, forall(j: nat, i < j && j < \result.length ==> \result[i] !== \result[j]))
  const held = new Set<string>();
  for (let i = 0; i < grants.length; i++) {
    //@ invariant 0 <= i && i <= grants.length
    //@ invariant forall(a: string, held.has(a) == grants.slice(0, i).includes(a))
    held.add(grants[i]);
  }
  return actions.filter((action) => held.has(action));
}
