# Verified invariant: the API-key authorization lattice

What is verified, how, and how to re-run it. The verification lives in
`apps/sdp-api/src/lib/actions-registry.property.test.ts`.

## The invariant

Every API route declares exactly one action, and authorization for API keys is
decided entirely by `apiKeyMayPerform` / `grantsCoverAction` /
`expandStoredGrants` in [`packages/sdp-types/src/actions.ts`](../../packages/sdp-types/src/actions.ts)
— the module whose header reads "There is no wildcard and no stored role". The
invariant, stated as a theorem over those functions:

> **Fail-closed least privilege.** For every stored grant list `G` and every
> action `a`: `apiKeyMayPerform(G, a)` holds **iff** (i) `a` is key-grantable
> and (ii) `G` names `a`, or `a` is some module's `read` and `G` names that
> same module's `manage` or `execute` — and never otherwise. In particular:
>
> 1. no forbidden action (`api_keys.*`, `members.*`, `feedback.*`,
>    `organizations.manage`, `projects.manage`, and every `*.configure`) is
>    performable by an API key under **any** grant list, even a list that
>    names the action verbatim;
> 2. no grant implies anything across modules or into a non-`read` verb;
> 3. expanding a stored list never widens it: a string that is not a current
>    action (or an alias) grants nothing, whatever its spelling — including
>    `Object.prototype` members, case variants, whitespace, and wrong-verb
>    near misses — and the expansion is idempotent, deduplicating, and
>    insensitive to order;
> 4. the organization roles respect the same shape: `admin ⊇ member ⊇ viewer`,
>    a `viewer` holds exactly the `read` actions, and `member` holds exactly
>    `ACTIONS` minus the documented admin-only set.

A violation of any clause is a privilege-escalation bug on a payments platform
(clause 1 is how a leaked key would get key-, member-, or project-administration
or provider-credential power), so it matters independently of every route's own
wiring.

## What was (and was not) already covered

The example suite `apps/sdp-api/src/lib/actions-registry.test.ts` pinned the
published-action list, the exact forbidden set, ~8 implication pairs, and
single-grant fail-closed checks. It did not state the lattice as a property:
the full grant/action matrix, complete subset domains, monotonicity,
order-insensitivity, and the near-miss alphabet were unverified. This suite is
the first machine-checked statement of them.

## Method, and precisely what is proven

`kani` does not apply (no Rust). The module is pure — its only imports are
`import type` — and its domains are finite, so the strongest practical method
is **machine-checked case analysis: exhaustive enumeration over the complete
finite domains**, plus a `fast-check` random sweep on top. The suite checks
every assertion against a specification restated _in the test file_, built
from the registry data (`ACTION_MODULES`, `ACTION_ALIASES`) and the documented
rules, parsed with `String.prototype.split` — not from the functions under
test.

**Proven** (complete enumeration, machine-checked, over the registry as of
this writing — 51 actions in 21 modules):

- Registry integrity, for every action and module: `ACTIONS` lists each
  declared `module.verb` exactly once in registry order; the parse-back
  functions (`actionModuleOf`, `actionVerbOf`, `actionOwnerOf`) agree with the
  registry; `isAction` admits every action and refuses every string in a
  pinned must-grant-nothing alphabet — 44 impostors (case, whitespace,
  separators, doubling, `Object.prototype` members, old vocabulary) plus 483
  unique per-action near misses (case, padding, wrong verbs), deduplicated to
  ~520 strings; `isActionInReleaseChannel` follows the owner for three stub
  channel predicates.
- The coverage lattice:
  - for **all 2,601** `(grant, action)` pairs, `grantsCoverAction([g], a)`
    equals the documented implication;
  - for **all 156 module-local subsets** (every subset of every module's
    actions — the complete relevant domain, see the locality note below), all
    2,452 cross-module ordered pairs, and **all 22,152 subsets of `ACTIONS` of
    size ≤ 3**, `grantsCoverAction` equals the specification;
  - monotonicity over all subsets of size ≤ 2 plus every extra grant.
- The API-key gate, over **all 2,663 representative grant lists** (empty, all
  51 singletons, all 156 module-local subsets, all 2,452 cross-module pairs,
  and the full lists): no forbidden action is ever performable (its 10 actions
  × 2,663 lists), and for grantable actions the forbidden gate is the _only_
  difference from coverage. The forbidden-action check is complete in the
  strict sense: the gate is `isApiKeyGrantableAction(action) && …`, which does
  not read `grants` at all for a forbidden action.
- The role lattice, for **all 3 × 51** role/action pairs: membership,
  `organizationRoleMayPerform`, the monotone chain, and the exact
  viewer/member sets against the documented rule.
- Stored-grant expansion: for every action and every string of the
  must-grant-nothing alphabet (complete singletons; all pairs of the full
  alphabet, ~10⁵; all triples of the 44-string pinned core): the expansion
  agrees with the specification, grants nothing extra, and is idempotent,
  deduplicating, and order-insensitive (every permutation) over all valid
  subsets of size ≤ 3 and all module-local subsets.

**Proven for every grant list, by a one-step reduction**: a coverage verdict
can only read (i) membership of the action and (ii) same-module grants — both
domains are exhaustively enumerated above — and both the implementation and
the specification are existentially shaped (a disjunction of per-grant
predicates), so any disagreement on a large list projects to a disagreement on
a sublist of size ≤ 1, which is exhaustively enumerated. The complete
module-local, cross-module-pair, and size-≤3 sweeps corroborate this
empirically. The residual assumption is the shape of 14 lines of code in
`grantsCoverAction`, read against the sweep.

**Merely tested** (valuable, not proofs): the `fast-check` sweeps over random
stored lists mixing valid actions with adversarial strings — the end-to-end
composition `stored list → expansion → authorization` against the
specification, and order/duplication invariance on random lists. They run at
fast-check's default count (raise locally with `FC_NUM_RUNS`, replay a failure
with `FC_SEED`/`FC_PATH`); they sample an infinite space and prove nothing on
their own.

**Out of scope, not verified here**: that every route actually declares its
action and authorizes through this module (that is
`apps/sdp-api/src/routes/route-actions.test.ts`'s job); database-level grant
storage; the alias table, which is empty today and exercised only through its
generic loop; and future actions — the suite re-derives the forbidden and
admin-only rules from the documented definitions, so a new module or verb that
breaks the pinned rules fails loudly instead of silently widening keys.

## Isolation

No refactor was needed: `packages/sdp-types/src/actions.ts` was already a
standalone pure module (type-only imports, no I/O), verified from
`apps/sdp-api` where its example suite already lives. The verification commit
changes no runtime behavior.

## Re-running

```sh
pnpm install
/home/cutbow/ray-dev-agents/target/release/sdp-test-gate pnpm --filter @sdp/api \
  exec vitest run src/lib/actions-registry.property.test.ts --coverage.enabled=false
```

(The test gate is this host's development-agent convention for serializing
testcontainers; outside that host, the equivalent is
`pnpm --filter @sdp/api exec vitest run src/lib/actions-registry.property.test.ts`.)
The full check takes ~1s of test time. It is part of `@sdp/api`'s ordinary
vitest suite, so `pnpm test` runs it; CI runs it on every PR.

## Mutation evidence

The suite was validated against four hand-applied mutations of
`actions.ts` (each reverted; none is in the tree):

| Mutation                                                    | Caught by                                             |
| ----------------------------------------------------------- | ----------------------------------------------------- |
| drop `organizations.manage` from the API-key forbidden rule | 6 tests                                               |
| drop the same-module condition from the `read` implication  | 6 tests (incl. the dedicated cross-module-pair sweep) |
| bypass the forbidden gate in `apiKeyMayPerform`             | 3 tests                                               |
| fail-open expansion (case-insensitive grant matching)       | 3 tests                                               |
