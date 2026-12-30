# Verified invariant: the action-grant API-key guard

What is formally verified, with [LemmaScript](https://github.com/midspiral/LemmaScript)
(Dafny backend), the toolchain for TypeScript in this repo: **no grant list —
however tampered — can authorize an API key for a forbidden action, and no
grant can cover an action outside its own module or above `read`.**

## The invariant and where it lives

Every API-key request is authorized by `apiKeyMayPerform`
(`packages/sdp-types/src/actions.ts`), the one gate
`apps/sdp-api/src/lib/auth.ts` consults. The platform's hard rule (repo
`AGENTS.md`, "Every route declares one action") is that a key can never hold
key, member, organization, project or feedback administration, or any
`configure` — `isApiKeyForbiddenAction` refuses them even when a stored grant
row names one.

The string-level decision core is isolated in
`packages/sdp-types/src/actions-kernel.ts` (a behavior-preserving extraction:
`actions.ts` delegates to it and re-types the results to the `Action` registry
names). Four theorems are proven there over **all** dotted grant lists and
**all** dotted action strings — an unbounded input space, not the enumerated
registry:

1. `actionParseRoundTrips` — the `module.verb` split round-trips for any
   dotted string, so the module/verb comparisons in the other theorems are
   about the string's own dot.
2. `coverageStaysInModule` — `grantsCoverAction(grants, action)` holds only
   when `action` is itself in `grants`, or some grant of action's own module
   with verb `manage`/`execute` covers action's `read`. Grants never read
   across modules and never escalate a verb upward.
3. `apiKeyMayPerformNeverForbidden` — whenever the guard authorizes an
   action, that action is not forbidden. Holds even for grant lists naming
   forbidden actions (the tampered-row threat).
4. `grantableGrantsStayGrantable` — when every grant is grantable, coverage
   cannot promote any action into a forbidden one: the same-module `read`
   implication cannot launder access.

Theorems 2 and 4 carry the proof content; 3 is the composition the runtime
gate relies on and 1 grounds the other three.

## Model boundary (what the proof assumes)

- The `requires` clauses bound the model to **dotted strings** (`action` and
  every `g` in `grants` contain a `.`) — the verification model's spelling of
  the `Action` typed domain, which the registry constructs as
  `` `${module}.${verb}` ``. The bridge test in
  `apps/sdp-api/src/lib/actions-registry.test.ts` ("verified kernel bridge")
  pins that premise over `ACTIONS`, and exercises the theorem functions on
  registry data. Strings without a dot are outside the model; the runtime
  functions still run on them with unchanged JavaScript semantics.
- Nothing else is assumed: no `//@ assume`, no axioms beyond the toolchain's
  string-search preambles.

## What was proven vs. what was tested

- **Proven (Dafny, all inputs in the model):** theorems 1-4 above, and the
  five decision functions' contracts. Re-run with:

  ```sh
  # Dafny >= 4 on PATH (https://github.com/dafny-lang/dafny), lemmascript installed globally
  lsc check --backend=dafny packages/sdp-types/src/actions-kernel.ts
  # or, for every verified file in the repo:
  lsc check --backend=dafny   # batches over LemmaScript-files.txt
  ```

  The proof artifacts are `actions-kernel.dfy` (proof file — source of truth
  for the proof) and `actions-kernel.dfy.gen` (generated merge base); the
  diff between them is additions-only, enforced by `lsc check`. After editing
  the TypeScript, run `lsc regen --backend=dafny
  packages/sdp-types/src/actions-kernel.ts` — never delete the `.dfy` file,
  that drops the proof work.

- **Tested, not proven (the finite registry):** the partition of `ACTIONS`
  into `API_KEY_FORBIDDEN_ACTIONS` / `API_KEY_GRANTABLE_ACTIONS`, the published
  action list, alias behavior, and the organization-role filters —
  `apps/sdp-api/src/lib/actions-registry.test.ts` enumerates them exactly;
  the registry is finite and fully covered there, so a proof would add
  nothing.

## Scope

`apps/sdp-web`'s key authoring imports the same `@sdp/types/actions` surface,
so both the dashboard and the API sit on the verified kernel. The extraction
is the only production change; every other consumer is untouched.
