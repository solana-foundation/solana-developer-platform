import {
  ACTION_ALIASES,
  ACTION_MODULE_NAMES,
  ACTION_MODULES,
  ACTION_VERBS,
  ACTIONS,
  type Action,
  type ActionModule,
  type ActionVerb,
  API_KEY_FORBIDDEN_ACTIONS,
  API_KEY_GRANTABLE_ACTIONS,
  actionModuleOf,
  actionOwnerOf,
  actionsInModule,
  actionVerbOf,
  apiKeyMayPerform,
  expandStoredGrants,
  grantsCoverAction,
  HIDDEN_ACTION_MODULES,
  isAction,
  isActionInReleaseChannel,
  isApiKeyGrantableAction,
  isHiddenAction,
  normalizeGrants,
  ORGANIZATION_ROLE_ACTIONS,
  organizationRoleMayPerform,
} from "@sdp/types/actions";
import type { SdpModule } from "@sdp/types/release-channels";
import type { OrganizationRole } from "@sdp/types/roles";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyParameters } from "@/test/helpers/property";

/**
 * Machine-checked verification of the authorization lattice in
 * `@sdp/types/actions`: the registry, the grant-coverage implication, the
 * API-key least-privilege gate, the organization-role lattice, and
 * stored-grant expansion. `docs/testing/actions-invariant.md` states the
 * invariant and exactly what is proven versus sampled.
 *
 * Every assertion is checked against a specification restated in this file,
 * independently of the functions under test: registry *data* (`ACTION_MODULES`,
 * `ACTION_ALIASES`) plus the rules documented on `actions.ts`, parsed with
 * `String.prototype.split` rather than the implementation's
 * `slice`/`indexOf`. The domains are finite and enumerated exhaustively;
 * `fast-check` adds a random sweep on top.
 */

// ---------------------------------------------------------------------------
// The specification, restated from the documented rules.
// ---------------------------------------------------------------------------

/** A registry action is exactly `<module>.<verb>`; neither half contains a dot. */
function specParts(action: Action): [module: string, verb: string] {
  const parts = action.split(".");
  const [module, verb] = parts;
  if (module === undefined || verb === undefined || parts.length !== 2) {
    throw new Error(`not a module.verb pair: ${action}`);
  }
  return [module, verb];
}

/** "…`manage` and `execute` each imply the module's `read`. Nothing implies across verbs or modules." */
function specGrantCovers(grant: Action, action: Action): boolean {
  if (grant === action) {
    return true;
  }
  const [grantModule, grantVerb] = specParts(grant);
  const [actionModule, actionVerb] = specParts(action);
  return (
    actionVerb === "read" &&
    grantModule === actionModule &&
    (grantVerb === "manage" || grantVerb === "execute")
  );
}

function specCovers(grants: readonly Action[], action: Action): boolean {
  return grants.some((grant) => specGrantCovers(grant, action));
}

/** The API-key prohibition restated: administration, feedback, and every `configure`. */
function specIsKeyForbidden(action: Action): boolean {
  const [module, verb] = specParts(action);
  return (
    module === "api_keys" ||
    module === "members" ||
    module === "feedback" ||
    action === "organizations.manage" ||
    action === "projects.manage" ||
    verb === "configure"
  );
}

/** The member's denial list restated (actions.ts, `isAdminOnlyAction`). */
const SPEC_MEMBER_DENIED: ReadonlySet<Action> = new Set([
  "api_keys.manage",
  "members.manage",
  "organizations.manage",
  "projects.manage",
  "issuance.enforce",
  "issuance.authority",
  "wallets.manage",
  "wallets.execute",
]);

function specIsAdminOnly(action: Action): boolean {
  const [, verb] = specParts(action);
  return SPEC_MEMBER_DENIED.has(action) || verb === "configure";
}

function specRoleMayPerform(role: OrganizationRole, action: Action): boolean {
  if (role === "admin") {
    return true;
  }
  if (role === "member") {
    return !specIsAdminOnly(action);
  }
  return specParts(action)[1] === "read";
}

/**
 * Stored-grant expansion restated: a string grants itself if it is a current
 * action, its alias pieces if the alias table names it, and nothing otherwise
 * (fail closed). `ACTION_UNIVERSE` is rebuilt from `ACTIONS` rather than
 * `isAction`, and `ACTION_ALIASES` is data, not logic.
 */
const ACTION_UNIVERSE: ReadonlySet<string> = new Set(ACTIONS);

function specExpandStoredGrants(stored: readonly string[]): Action[] {
  const held = new Set<string>();
  for (const value of stored) {
    if (ACTION_UNIVERSE.has(value)) {
      held.add(value);
      continue;
    }
    const pieces = Object.hasOwn(ACTION_ALIASES, value) ? ACTION_ALIASES[value] : undefined;
    for (const piece of pieces ?? []) {
      held.add(piece);
    }
  }
  return ACTIONS.filter((action) => held.has(action));
}

// ---------------------------------------------------------------------------
// Complete finite domains.
// ---------------------------------------------------------------------------

/** Every subset of `items` of size up to `maxSize`, in combination order. */
function subsetsUpTo<T>(items: readonly T[], maxSize: number): T[][] {
  const out: T[][] = [[]];
  const current: T[] = [];
  const walk = (start: number, size: number): void => {
    if (size === maxSize) {
      return;
    }
    for (let index = start; index < items.length; index++) {
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      current.push(item);
      out.push([...current]);
      walk(index + 1, size + 1);
      current.pop();
    }
  };
  walk(0, 0);
  return out;
}

/** Every subset of `items`, mask-enumerated. Only for small `items`. */
function allSubsets<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let mask = 0; mask < 2 ** items.length; mask++) {
    const subset: T[] = [];
    for (let bit = 0; bit < items.length; bit++) {
      const item = items[bit];
      if (item !== undefined && (mask & (2 ** bit)) !== 0) {
        subset.push(item);
      }
    }
    out.push(subset);
  }
  return out;
}

/** Every subset of every single module's actions, complete. */
const MODULE_LOCAL_SUBSETS: readonly (readonly Action[])[] = ACTION_MODULE_NAMES.flatMap((module) =>
  allSubsets(actionsInModule(module))
);

/** Every subset of `ACTIONS` of size 0–3. */
const SMALL_SUBSETS: readonly (readonly Action[])[] = subsetsUpTo(ACTIONS, 3);

/** Every ordered pair of actions from different modules. */
const CROSS_MODULE_PAIRS: readonly (readonly Action[])[] = ACTIONS.flatMap((first) =>
  ACTIONS.filter((second) => actionModuleOf(first) !== actionModuleOf(second)).map((second) => [
    first,
    second,
  ])
);

/**
 * Representative grant lists for the API-key sweeps: the empty list, every
 * singleton, every module-local subset, every cross-module pair, and the full
 * lists. The implementation's verdict on a list reads only (i) membership of
 * the action and (ii) same-module grants — both domains are complete here —
 * so these lists cover everything a verdict can depend on.
 */
const REPRESENTATIVE_GRANT_LISTS: readonly (readonly Action[])[] = [
  [],
  ...ACTIONS.map((action) => [action]),
  ...MODULE_LOCAL_SUBSETS,
  ...CROSS_MODULE_PAIRS,
  [...ACTIONS],
  [...API_KEY_GRANTABLE_ACTIONS],
  [...API_KEY_FORBIDDEN_ACTIONS],
];

/**
 * Stored strings that must grant nothing, pinned: exact spellings the registry
 * must never admit (case, whitespace, separators, doubling), the
 * `Object.prototype` members the alias lookup must not reach, and old
 * vocabulary that must stay dead.
 */
const ADVERSARIAL_STORED_STRINGS: readonly string[] = [
  "",
  " ",
  "*",
  "**",
  "*.*",
  "*.read",
  "transfers.*",
  "transfers",
  "read",
  ".",
  "..",
  "transfers.",
  ".read",
  "transfers..read",
  "transfers.read.read",
  "TRANSFERS.read",
  "transfers.READ",
  "Transfers.Read",
  " transfers.read",
  "transfers.read ",
  "transfers.read\n",
  "transfers.read\t",
  "transfers.read ",
  "transfers. read",
  "transfers .read",
  "transfers:read",
  "transfers-read",
  "transfers_read",
  "transfers/read",
  "read.transfers",
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "toLocaleString",
  "isPrototypeOf",
  "propertyIsPrototypeOf",
  "__defineGetter__",
  '{"action":"transfers.read"}',
  "transfers.read,transfers.execute",
  "transfers.read transfers.execute",
  "payments:write",
  "transfers.everything",
];

/** Per-action near misses: case, padding, and each verb the module does not declare. */
function nearMissActions(): string[] {
  const out: string[] = [];
  for (const action of ACTIONS) {
    const [module, verb] = specParts(action);
    out.push(
      action.toUpperCase(),
      `${module.toUpperCase()}.${verb}`,
      `${module}.${verb.toUpperCase()}`,
      ` ${action}`,
      `${action} `,
      `${action}.`,
      `.${action}`,
      `${action}.read`
    );
    const declared: readonly ActionVerb[] = ACTION_MODULES[module as ActionModule].verbs;
    for (const otherVerb of ACTION_VERBS) {
      if (!declared.includes(otherVerb)) {
        out.push(`${module}.${otherVerb}`);
      }
    }
  }
  return [...new Set(out)];
}

/** The full must-grant-nothing alphabet: pinned adversarial strings plus near misses. */
const MUST_GRANT_NOTHING: readonly string[] = [
  ...new Set([...ADVERSARIAL_STORED_STRINGS, ...nearMissActions()]),
];

/** Index orders that spell every permutation of `length` elements, for length ≤ 5. */
function permutationOrders(length: number): number[][] {
  if (length > 5) {
    return [Array.from({ length }, (_, index) => index)];
  }
  const out: number[][] = [];
  const current: number[] = [];
  const taken = new Set<number>();
  const walk = (): void => {
    if (current.length === length) {
      out.push([...current]);
      return;
    }
    for (let index = 0; index < length; index++) {
      if (taken.has(index)) {
        continue;
      }
      taken.add(index);
      current.push(index);
      walk();
      current.pop();
      taken.delete(index);
    }
  };
  walk();
  return out;
}

describe("action registry integrity — exhaustive over the registry", () => {
  it("lists every declared module.verb exactly once, in registry order", () => {
    const declared: string[] = ACTION_MODULE_NAMES.flatMap((module) =>
      actionsInModule(module).map((action) => action)
    );
    expect(ACTIONS).toEqual(declared);
    expect(new Set(ACTIONS).size).toBe(ACTIONS.length);
  });

  it("parses every action back to its registry module, verb and owner", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      const [module, verb] = specParts(action);
      if (actionModuleOf(action) !== module) violations.push(`module: ${action}`);
      if (actionVerbOf(action) !== verb) violations.push(`verb: ${action}`);
      if (!ACTION_MODULE_NAMES.includes(module as ActionModule)) {
        violations.push(`unknown module: ${action}`);
      }
      if (!ACTION_VERBS.includes(verb as ActionVerb)) {
        violations.push(`unknown verb: ${action}`);
      }
      const declared: readonly ActionVerb[] = ACTION_MODULES[module as ActionModule].verbs;
      if (!declared.includes(verb as ActionVerb)) {
        violations.push(`verb not declared by module: ${action}`);
      }
      if (actionOwnerOf(action) !== ACTION_MODULES[module as ActionModule].owner) {
        violations.push(`owner: ${action}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("returns exactly each module's declared verbs, in order, from actionsInModule", () => {
    const violations: string[] = [];
    for (const module of ACTION_MODULE_NAMES) {
      const expected = ACTION_MODULES[module].verbs.map((verb) => `${module}.${verb}` as Action);
      if (JSON.stringify(actionsInModule(module)) !== JSON.stringify(expected)) {
        violations.push(module);
      }
    }
    expect(violations).toEqual([]);
  });

  it("admits every registry action and refuses every near miss, exactly", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (!isAction(action)) violations.push(`refused a registry action: ${action}`);
    }
    for (const impostor of MUST_GRANT_NOTHING) {
      if (isAction(impostor)) violations.push(`admitted a near miss: ${JSON.stringify(impostor)}`);
    }
    expect(violations).toEqual([]);
  });

  it("runs an action in its owner's channel: core always, a module only when its module is in", () => {
    const violations: string[] = [];
    const stubs: readonly ((module: SdpModule) => boolean)[] = [
      () => false,
      () => true,
      (module) => module === "payments",
    ];
    for (const action of ACTIONS) {
      const owner = ACTION_MODULES[specParts(action)[0] as ActionModule].owner;
      for (const stub of stubs) {
        const expected = owner === "core" ? true : stub(owner);
        if (isActionInReleaseChannel(action, stub) !== expected) {
          violations.push(`${action} with ${expected ? "in" : "out"}-of-channel owner`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("coverage lattice — exhaustive over the complete finite domains", () => {
  it("covers nothing from an empty grant list", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (grantsCoverAction([], action)) violations.push(action);
      if (specCovers([], action) !== grantsCoverAction([], action)) {
        violations.push(`spec disagrees: ${action}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("is exactly the documented implication for every (grant, action) pair", () => {
    const violations: string[] = [];
    for (const grant of ACTIONS) {
      for (const action of ACTIONS) {
        if (grantsCoverAction([grant], action) !== specGrantCovers(grant, action)) {
          violations.push(`[${grant}] vs ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("is exactly the specification for every subset of every single module's actions", () => {
    // The complete relevant domain for any grant list: a verdict reads only
    // same-module grants, and each module's action set is complete here.
    const violations: string[] = [];
    for (const grants of MODULE_LOCAL_SUBSETS) {
      for (const action of ACTIONS) {
        if (grantsCoverAction(grants, action) !== specCovers(grants, action)) {
          violations.push(`[${grants.join(", ")}] vs ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("adds no coverage from any cross-module pair of grants", () => {
    const violations: string[] = [];
    for (const grants of CROSS_MODULE_PAIRS) {
      for (const action of ACTIONS) {
        if (grantsCoverAction(grants, action) !== specCovers(grants, action)) {
          violations.push(`[${grants.join(", ")}] vs ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("is exactly the specification for every subset of ACTIONS of size up to three", () => {
    const violations: string[] = [];
    for (const grants of SMALL_SUBSETS) {
      for (const action of ACTIONS) {
        if (grantsCoverAction(grants, action) !== specCovers(grants, action)) {
          violations.push(`[${grants.join(", ")}] vs ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("is monotone: adding a grant never revokes coverage", () => {
    const violations: string[] = [];
    for (const grants of subsetsUpTo(ACTIONS, 2)) {
      for (const extra of ACTIONS) {
        if (grants.some((grant) => grant === extra)) {
          continue;
        }
        const enlarged = [...grants, extra];
        for (const action of ACTIONS) {
          if (grantsCoverAction(grants, action) && !grantsCoverAction(enlarged, action)) {
            violations.push(`[${enlarged.join(", ")}] lost ${action}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("API keys — fail-closed least privilege, exhaustively", () => {
  it("partitions ACTIONS into grantable and forbidden exactly per the documented rule", () => {
    expect([...API_KEY_FORBIDDEN_ACTIONS].sort()).toEqual(
      ACTIONS.filter(specIsKeyForbidden).sort()
    );
    expect([...API_KEY_GRANTABLE_ACTIONS].sort()).toEqual(
      ACTIONS.filter((action) => !specIsKeyForbidden(action)).sort()
    );
    expect(new Set([...API_KEY_GRANTABLE_ACTIONS, ...API_KEY_FORBIDDEN_ACTIONS]).size).toBe(
      ACTIONS.length
    );
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (isApiKeyGrantableAction(action) !== !specIsKeyForbidden(action)) {
        violations.push(action);
      }
    }
    expect(violations).toEqual([]);
  });

  it("never lets a key perform a forbidden action, under any representative grant list", () => {
    const violations: string[] = [];
    for (const grants of REPRESENTATIVE_GRANT_LISTS) {
      for (const action of API_KEY_FORBIDDEN_ACTIONS) {
        if (apiKeyMayPerform(grants, action)) {
          violations.push(`[${grants.join(", ")}] performed ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("agrees with the specification for every representative grant list and action", () => {
    const violations: string[] = [];
    for (const grants of REPRESENTATIVE_GRANT_LISTS) {
      for (const action of ACTIONS) {
        const expected = specIsKeyForbidden(action) ? false : specCovers(grants, action);
        if (apiKeyMayPerform(grants, action) !== expected) {
          violations.push(`[${grants.join(", ")}] vs ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("lets a key holding every grantable action perform exactly the grantable set", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      const expected = !specIsKeyForbidden(action);
      if (apiKeyMayPerform([...API_KEY_GRANTABLE_ACTIONS], action) !== expected) {
        violations.push(action);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("organization roles — the documented lattice, exhaustively", () => {
  it("gives admin every action, member everything but administration, viewer exactly the reads", () => {
    expect([...ORGANIZATION_ROLE_ACTIONS.admin].sort()).toEqual([...ACTIONS].sort());
    expect([...ORGANIZATION_ROLE_ACTIONS.member].sort()).toEqual(
      ACTIONS.filter((action) => !specIsAdminOnly(action)).sort()
    );
    expect([...ORGANIZATION_ROLE_ACTIONS.viewer].sort()).toEqual(
      ACTIONS.filter((action) => specParts(action)[1] === "read").sort()
    );
  });

  it("is monotone: every viewer action is a member action, every member action an admin action", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (
        organizationRoleMayPerform("viewer", action) &&
        !organizationRoleMayPerform("member", action)
      ) {
        violations.push(`viewer but not member: ${action}`);
      }
      if (
        organizationRoleMayPerform("member", action) &&
        !organizationRoleMayPerform("admin", action)
      ) {
        violations.push(`member but not admin: ${action}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("agrees with the specification for every role and action", () => {
    const violations: string[] = [];
    for (const role of ["admin", "member", "viewer"] as const) {
      for (const action of ACTIONS) {
        if (organizationRoleMayPerform(role, action) !== specRoleMayPerform(role, action)) {
          violations.push(`${role} vs ${action}`);
        }
        if (
          organizationRoleMayPerform(role, action) !==
          ORGANIZATION_ROLE_ACTIONS[role].includes(action)
        ) {
          violations.push(`${role} membership vs ${action}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("never gives a viewer a verb other than read", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (organizationRoleMayPerform("viewer", action) && specParts(action)[1] !== "read") {
        violations.push(action);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("stored grants — fail-closed expansion", () => {
  it("grants exactly itself for every action, nothing for every must-grant-nothing string", () => {
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (JSON.stringify(expandStoredGrants([action])) !== JSON.stringify([action])) {
        violations.push(action);
      }
    }
    for (const impostor of MUST_GRANT_NOTHING) {
      if (expandStoredGrants([impostor]).length !== 0) {
        violations.push(JSON.stringify(impostor));
      }
    }
    expect(violations).toEqual([]);
  });

  it("grants nothing for any pair or triple drawn from the must-grant-nothing alphabet", () => {
    const violations: string[] = [];
    // A string's contribution to the expansion is independent of its company
    // (the held set is a union of per-string contributions), so any violation
    // has a size-one witness; pairs over the full alphabet and triples over
    // the pinned core corroborate that structure empirically.
    for (const subset of subsetsUpTo(MUST_GRANT_NOTHING, 2)) {
      if (subset.length === 0) {
        continue;
      }
      if (expandStoredGrants(subset).length !== 0) {
        violations.push(JSON.stringify(subset));
      }
    }
    for (const subset of subsetsUpTo(ADVERSARIAL_STORED_STRINGS, 3)) {
      if (subset.length <= 2) {
        continue;
      }
      if (expandStoredGrants(subset).length !== 0) {
        violations.push(JSON.stringify(subset));
      }
    }
    expect(violations).toEqual([]);
  });

  it("agrees with the specification on every valid subset up to size three and every module-local subset", () => {
    const violations: string[] = [];
    for (const grants of [...SMALL_SUBSETS, ...MODULE_LOCAL_SUBSETS]) {
      const actual = expandStoredGrants(grants);
      const expected = specExpandStoredGrants(grants);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        violations.push(grants.join(", "));
      }
    }
    expect(violations).toEqual([]);
  });

  it("is idempotent, deduplicating, and order-insensitive on every valid subset up to size three", () => {
    const violations: string[] = [];
    for (const grants of [...SMALL_SUBSETS, ...MODULE_LOCAL_SUBSETS]) {
      const expanded = expandStoredGrants(grants);
      if (JSON.stringify(expandStoredGrants(expanded)) !== JSON.stringify(expanded)) {
        violations.push(`not idempotent: ${grants.join(", ")}`);
      }
      if (JSON.stringify(normalizeGrants(grants)) !== JSON.stringify(expanded)) {
        violations.push(`normalizeGrants disagrees: ${grants.join(", ")}`);
      }
      if (JSON.stringify(expandStoredGrants([...grants, ...grants])) !== JSON.stringify(expanded)) {
        violations.push(`duplicates leaked: ${grants.join(", ")}`);
      }
      const indices = grants.map((grant) => ACTIONS.indexOf(grant));
      for (const order of permutationOrders(grants.length)) {
        const permuted: Action[] = [];
        for (const index of order) {
          const at = indices[index];
          const action = at === undefined ? undefined : ACTIONS[at];
          if (action !== undefined) {
            permuted.push(action);
          }
        }
        if (JSON.stringify(expandStoredGrants(permuted)) !== JSON.stringify(expanded)) {
          violations.push(`order sensitive: ${grants.join(", ")}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("aliases only retired names, each expanding to current actions and nothing more", () => {
    const violations: string[] = [];
    for (const [alias, pieces] of Object.entries(ACTION_ALIASES)) {
      if (isAction(alias)) violations.push(`alias is a current action: ${alias}`);
      if (JSON.stringify(expandStoredGrants([alias])) !== JSON.stringify(normalizeGrants(pieces))) {
        violations.push(`alias expansion: ${alias}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("hidden action modules — consistency, exhaustively", () => {
  it("marks exactly the hidden modules' actions hidden, and they are registry modules", () => {
    expect(HIDDEN_ACTION_MODULES.every((module) => ACTION_MODULE_NAMES.includes(module))).toBe(
      true
    );
    const hiddenModules: readonly ActionModule[] = HIDDEN_ACTION_MODULES;
    const violations: string[] = [];
    for (const action of ACTIONS) {
      if (isHiddenAction(action) !== hiddenModules.includes(actionModuleOf(action))) {
        violations.push(action);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("end to end: stored list, expansion, authorization (property)", () => {
  const ACTION_STRINGS: readonly string[] = ACTIONS;

  /** One stored string: a valid action or an adversarial impostor. */
  const storedValueArb: fc.Arbitrary<string> = fc.oneof(
    fc.constantFrom(...ACTION_STRINGS),
    fc.constantFrom(...ADVERSARIAL_STORED_STRINGS)
  );

  /** A stored grant list as a hostile client might store one: valid actions mixed with junk. */
  const storedListArb: fc.Arbitrary<string[]> = fc.array(storedValueArb, { maxLength: 24 });

  it("lets a key perform an action exactly through the documented lattice", () => {
    fc.assert(
      fc.property(storedListArb, (stored) => {
        const expanded = expandStoredGrants(stored);
        const violations: string[] = [];
        for (const action of ACTIONS) {
          const expected = specIsKeyForbidden(action) ? false : specCovers(expanded, action);
          if (apiKeyMayPerform(expanded, action) !== expected) {
            violations.push(JSON.stringify({ stored, expanded, action }));
          }
        }
        expect(violations).toEqual([]);
      }),
      propertyParameters()
    );
  });

  it("expands identically whatever the order or duplication of the stored list", () => {
    fc.assert(
      fc.property(
        fc
          .array(storedValueArb, { minLength: 1, maxLength: 48 })
          .chain((stored) =>
            fc.tuple(fc.constant(stored), fc.shuffledSubarray(stored, { minLength: stored.length }))
          ),
        ([stored, shuffled]) => {
          expect(expandStoredGrants(shuffled)).toEqual(expandStoredGrants(stored));
          expect(expandStoredGrants([...stored, ...stored])).toEqual(expandStoredGrants(stored));
          expect(expandStoredGrants(expandStoredGrants(stored))).toEqual(
            expandStoredGrants(stored)
          );
        }
      ),
      propertyParameters()
    );
  });
});
