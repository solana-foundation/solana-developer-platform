# @sdp/redaction

The denylist and scrubbing utilities every observability and audit
serialization boundary in the platform consumes. See `src/policy.ts` for the
rule families (credentials protect us, PII rules protect counterparties) and
`NEVER_REDACTED_KEYS` for the keys a future rule must not start matching.

## Formal verification (LemmaScript)

`src/policy.ts` is formally verified with
[LemmaScript](https://github.com/lemmascript) against Dafny. The verified
invariant: **the denylist is spelling-invariant — classification is a
function of the canonical key alone.** Concretely, for all keys `a` and `b`
with `normalizeKey(a) == normalizeKey(b)`, every classifier agrees: `isCredentialKey`,
`isPiiKey`, `isSensitiveKey`, and `isFreeTextCredentialKey` return the same
answer for both. Four components compose into that guarantee, each proved as
a lemma in `src/policy.dfy`:

1. `normalizeKey`'s output is canonical: every character is an ASCII
   lowercase letter or digit (`NormalizeKeySpecCanonical`).
2. `normalizeKey` is idempotent: normalizing a normalized key is the identity
   (`CanonicalIsFixpoint`, `NormalizeKeyIdempotent`).
3. Each classifier is stable under normalization: it reads only
   `normalizeKey(key)` (`SpecStable`, `SpellingInvariance`).
4. Ground edge facts: no spelling of any `NEVER_REDACTED_KEYS` entry is ever
   classified sensitive, and every spelling of a credential key (for example
   `apiKey`, `x-api-key`) stays classified — decided by exhaustive per-entry
   ground lemmas, not sampling.

Dafny reports **359 verified, 0 errors** for the full proof file.

### What is proven vs. what is tested

The proof covers all inputs. `src/policy.test.ts` additionally keeps the
implementation honest against independent runtime models: the original regex
form of `normalizeKey` (exhaustive over small alphabets plus seeded random
strings, including non-ASCII), the original flat `PII_KEYS` list (exhaustive
over every alphanumeric key of length ≤ 4), and separator/case spellings of
every never-redacted and exact-match entry. The tests are the differential
net for future edits; the proof is the actual guarantee.

### Why the PII exact-match list is sharded

`PII_KEYS` was a single 79-entry set. The Dafny backend decides ground string
membership in a `set<string>` literal reliably only up to roughly 36 entries
(per-element disequality expansion), so a flat set makes the ground lemmas
time out. `PII_KEYS` is therefore split into three buckets of 25, 29, and 25
entries — `PII_KEYS_IDENTITY`, `PII_KEYS_POSTAL_AND_GOVERNMENT`,
`PII_KEYS_INSTRUMENTS_AND_CONTAINERS` — and `isPiiKey` checks the three in
order plus the shared suffix list. The behavior is identical: the test suite
checks the shard union against the original flat list, and the proof carries
the bucket split through `IsPiiKeySpec`.

### Editing this package

Keep `normalizeKey` and the classifiers inside the LemmaScript fragment (no
regex, no `Object` key enumeration); the loop-form scan with the
`//@ verify` / `//@ contract` / `//@ ensures` / `//@ invariant` annotations is
the verified shape. After any TS change:

```sh
# Toolchain: lsc and dafny both on PATH
export PATH="/path/to/node-toolchain/bin:/path/to/dafny:$PATH"

npx lsc regen packages/sdp-redaction/src/policy.ts   # regenerate policy.dfy.gen, merge proof additions
npx lsc check --backend=dafny --time-limit=300 \
  --extra-flags="--cores=1 --allow-warnings" \
  packages/sdp-redaction/src/policy.ts               # 359 verified, 0 errors expected
```

Rules the proof workflow enforces (see the LemmaScript docs):

- The `policy.dfy.gen` → `policy.dfy` diff must be additions-only; the
  hand-written proof additions in `policy.dfy` are the bridge lemmas and
  ground facts, and generated declarations are never edited in place.
- Never delete `policy.dfy`; never commit `policy.dfy.base` (a recovery
  anchor, gitignored here).
- `LemmaScript-files.txt` at the repo root lists this package's file so
  batch-mode `lsc check` picks it up.
