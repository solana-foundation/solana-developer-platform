# Kamino rate truncation, machine-checked

`apy-truncate.ts` holds Kamino's rate normalization: the plain-decimal grammar
check and the string-surgery truncation to six decimal places. It is verified
with [LemmaScript](https://github.com/midspiral/hono-lemmascript) (Dafny
backend): `apy-truncate.dfy` is the proof, `apy-truncate.dfy.gen` is generated
from this file — never edit either by hand.

## The invariant

**SDP never quotes a rate above the one the provider reported.**

- A positive rate is truncated toward zero: the discarded tail only lowers it.
- A NEGATIVE rate is floored AWAY from zero when its discarded tail is
  non-zero: a vault genuinely losing value is never displayed as flat, and the
  loss shown is at least the reported loss (`-0.0000000001` → `-0.000001`).
- A negative rate whose tail is all zeros is exact and left alone.
- Anything unparseable yields `undefined` ("no rate yet"), never a
  fabricated `0`.

## What is proven

`dafny` discharges, for every possible input (not just tested ones):

1. **Completeness** — a plain decimal rate always yields a rate.
2. **Grammar** — every returned rate is itself a plain decimal.
3. **No overquote** — the returned value is ≤ the reported value, for both
   signs (the directional invariant above).
4. **Negative shape** — a negative input never renders as positive-looking
   text; only the collapsed `"0"` escapes the sign.

The proof models the grammar `-?\d+(\.\d+)?` and exact decimal values as
ghost functions over digit runs; the arithmetic ("one last place beats any
discarded tail") lives in string-free lemmas so the solver cannot diverge.

## The one trusted step

The JS regex itself is outside the verified fragment. One axiom states that
the regex and the ghost grammar agree on trimmed strings
(`plainRateBridge`, emitted via `//@ extern`, with its biconditional added as
an `ensures` in the `.dfy`). Everything else is a definition or a discharged
lemma — there is no `assume` anywhere.

That axiom is stated for TRIMMED strings only, because of the JS quirk that
`$` also matches before a trailing `\n`: an untrimmed string could pass the
regex while not being a plain decimal. The code under verification trims
first, so the axiom applies exactly where it is consumed.

## Re-running

From the repository root:

```sh
lsc check --backend=dafny packages/sdp-earn/src/providers/kamino/apy-truncate.ts
```

The file is listed in `LemmaScript-files.txt`, so repo-level verification and
CI cover it. Changing `apy-truncate.ts` requires `lsc regen` and re-proof;
the `.dfy`/`.dfy.gen` diff must stay additions-only.

Numeric behavior is additionally pinned by the examples in
`./client.test.ts` (which imports `truncateKaminoApy` directly from this
module), but the tests only sample
the input space; the proof covers all of it.
