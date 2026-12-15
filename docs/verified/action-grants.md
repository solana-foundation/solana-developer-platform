# Verified grant-ledger kernel (`action-grants`)

The API-key grant ledger — how a stored grant column becomes the actions a key
may perform — is formally verified with
[LemmaScript](https://www.npmjs.com/package/lemmascript) (Dafny backend). The
kernel lives in `packages/sdp-types/src/action-grants.ts`; `actions.ts`
delegates to it and owns the registry.

## The invariant

Every API route declares one action (`module.verb`), and an API key is
authorized by an explicit grant list read from a stored column. That column is
attacker-adjacent data: it is read back verbatim from Postgres and was writable
by whatever a key holder could do when the row was written. The invariant the
proofs establish:

1. **Fail-closed expansion.** `expandStoredGrants` returns only actions in the
   registry (`ACTIONS`), and only ones a stored string named outright or
   reached through an `ACTION_ALIASES` entry whose retired name the column
   also contained. An unknown stored string grants nothing.
2. **No duplicates.** Both `expandStoredGrants` and `normalizeGrants` return
   pairwise-distinct actions, so a stored repeated grant cannot widen or
   double-count anything.
3. **Storage normalization is set-exact.** `normalizeGrants` returns a list
   whose element set is exactly `grants ∩ ACTIONS` — coverage is neither lost
   nor invented by a write-back.
4. **Forbidden actions are unreachable.** For every action, `apiKeyMayPerform`
   returns true only for actions outside `API_KEY_FORBIDDEN_MODULES` (key,
   member, organization and project administration; dashboard feedback) and
   outside the `configure` verb — whatever the stored column contains.
5. **Parsing round-trips.** Every `module.verb` with a dotless module parses
   back into the module and verb that joined it (`joinAction`,
   `parseActionModule`, `parseActionVerb`).

`lsc check` reports the verified obligations for `action-grants.ts`; the
Dafny source with the proofs is `packages/sdp-types/src/action-grants.dfy`
(generated merge base: `action-grants.dfy.gen`).

## What is proven vs. tested

- Proven (Dafny, all inputs satisfying the preconditions — e.g. the registry
  is pairwise-distinct, which a test pins): the five points above, stated as
  the `//@ ensures` contracts in `action-grants.ts`.
- Tested, not proven: registry-order of the results (`expandStoredGrants` and
  `normalizeGrants` follow `ACTIONS` order at runtime; an ordering
  postcondition resisted verification and was left out rather than weakened),
  and the equivalence of the real registry/alias tables with the data the
  proofs quantify over. The registry tests in
  `apps/sdp-api/src/lib/actions-registry.test.ts` pin both.

## Re-running the proofs

Requirements: the `lsc` CLI (`pnpm add -g lemmascript`) and Dafny 4.11 on
`PATH` (the repo's proofs were run with Dafny 4.11.0).

```sh
PATH="/path/to/dafny/bin:$PATH" lsc check --backend=dafny \
  packages/sdp-types/src/action-grants.ts
```

`lsc check` regenerates `action-grants.dfy.gen` from the TypeScript, merges
the hand-written proofs in `action-grants.dfy`, and verifies. After editing
the TypeScript, run `lsc regen packages/sdp-types/src/action-grants.ts` and
re-add the proofs; the diff between `.dfy.gen` and `.dfy` must stay
additions-only, and `.dfy` must never be deleted (that drops the proof work).
Never paper over a failed obligation with `//@ assume`; unsupported
constructs are wrapped with `//@ extern` / `//@ havoc` instead.

`packages/sdp-types/lemmascript.json` selects `"dafny-library": "local"` —
collection methods emit the generated local `SeqFilter` model (transparent,
with membership ensures) instead of Dafny's opaque standard-library one.
