# Formally verified: the conservative exit quote

The Kamino exit quote's conservatism bound in `src/quotes.ts` is machine-checked
with [LemmaScript](https://github.com/midspiral/LemmaScript) (Dafny backend).
This file names the invariant, what was proven, and how to re-run the proof.

## The invariant

`conservativeExitNetBaseUnits` prices every K-Vault exit preview: `assetsOut` on
a withdraw quote is this number formatted at the token's decimals, and any floor
a caller derives from the quote inherits its value. The invariant — the reason
the function is named "conservative" — is:

> For any exit-plan observation whose aggregate net (`netBaseUnits`) and
> per-instruction flat penalty (`flatPenaltyBaseUnits`) are non-negative, the
> quote `r` satisfies `0 <= r <= netBaseUnits`. The quote never overstates what
> the exit pays out (so a floor derived from it is never higher than what
> lands), and it never goes negative (it floors at zero).

The per-instruction penalty bound the subtraction encodes — at most
`(N - 1) x (flat + 1)` base units for `N` withdraw instructions, where the `+1`
covers the per-instruction rounding of the bps share — comes from the program's
`ShareExitLiquidityPlan` semantics (see "Known gaps" in `CLAUDE.md`); the proof
below establishes that the arithmetic realizes the bound, not the bound itself.

A supporting contract is verified with it: `exitInstructionCount` is at least 1
for every leg list, so the subtraction is of a non-negative amount.

## What is proven, and what is only tested

**Proven** (Dafny 4.7 / Z3, `0 errors`, over all inputs satisfying the
preconditions — not sample-checked):

- `exitInstructionCount(legs) >= 1` for every `legs`.
- `0 <= conservativeExitNetBaseUnits(observation)` and
  `conservativeExitNetBaseUnits(observation) <= observation.netBaseUnits`,
  given `observation.netBaseUnits >= 0` and
  `observation.flatPenaltyBaseUnits >= 0`.

The preconditions are exactly the runtime domain the only production caller
enforces: `sdk.ts` builds both fields through `lamportsToBaseUnits`, which
refuses a negative or non-finite value (`requireNonNegativeFiniteDecimal`
throws `VAULT_UNREADABLE`). They exclude no reachable input.

The proof model is Dafny's unbounded `int`, which matches TypeScript `bigint`
exactly — no floating-point caveat applies to these functions.

**Tested, not proven:** the vitest cases in `src/quotes.test.ts` remain
example-based; they pin specific fixtures (single-instruction exactness, a
3-leg split, the zero floor). They are the behavioral regression net for the
Ts↔Dafny correspondence; they do not bound arbitrary inputs. The theorem does.

**Trusted, not proven:** the penalty-bound derivation itself (that the
program's per-instruction charge exceeds the aggregate charge by at most
`(N - 1) x (flat + 1)`) is a fact about klend-sdk and the Kamino program,
taken from the `ShareExitLiquidityPlan` documentation — the proof assumes it
as the shape of the formula, and the existing fork tests exercise it.

## How to re-run

Prerequisites: Node >= 18, [Dafny](https://github.com/dafny-lang/dafny) >= 4.x
on PATH, and the toolchain (`npm install -g lemmascript` — 0.6.18 at the time
of writing). Then, from the repository root:

```sh
lsc check --backend=dafny packages/sdp-kamino/src/quotes.ts
```

or `lsc check` with no arguments — `LemmaScript-files.txt` at the repo root
lists the verified sources. The command regenerates `quotes.dfy.gen`, checks
that the diff to `quotes.dfy` is additions-only (the proof additions live only
in `quotes.dfy`; generated files are never hand-edited), and runs
`dafny verify`.

To edit the TypeScript: make the change, then `lsc regen --backend=dafny
packages/sdp-kamino/src/quotes.ts` — never delete `quotes.dfy` (that drops the
proof) and never edit `quotes.dfy.gen`. Proof additions may not use `assume`,
`{:axiom}` or similar trusted short-circuits; `lsc check` rejects them.
