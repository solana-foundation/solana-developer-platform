# Verified canonical JSON (Idempotency-Key request identity)

The Idempotency-Key middleware classifies a keyed request by its fingerprint:
a SHA-256 over `canonicalJson` of the request's parts (ADR 0009,
`docs/decisions/0009-idempotency-keys.md`). That makes the canonicalizer the
integrity core of replay classification, and this page records the invariant
about it that is formally verified, what exactly the prover checked, and what
it deliberately does not claim.

## The invariant

`canonicalJson` (`packages/sdp-types/src/idempotency.ts`) serializes a JSON
value with object keys sorted by UTF-16 code unit and array order kept, so
equal values always produce equal text whatever the runtime's locale. The
verified statement is that **the canonical text is a function of the request's
structure alone, never of how an object's keys happened to be ordered**:

1. **Faithful** — `canonicalFaithful`: two values that are equal as structures
   (`jsonEquals`, which compares objects position-wise over sorted entries,
   hence ignores key insertion order) always spell the same canonical text. A
   replayed body that only reorders keys fingerprints as the same request, so
   the middleware answers it from the key's stored response — it is never
   misclassified as `IDEMPOTENCY_KEY_REUSED`, and the handler never runs a
   second time.
2. **Order-insensitive canonical form** — `entriesTextOrderInsensitive`: any
   two sorted, unique-key orderings of the same entries (permutations of one
   another) spell the same object text, so an object's canonical form is well
   defined by its key set and values. This is what licenses `Object.keys(v)
   .sort()` as *the* canonical order.

## How it is verified

The algorithm is mirrored in a verification model,
`packages/sdp-types/src/canonical-json.model.ts`, annotated with LemmaScript
contracts (`//@ verify`, `//@ requires`, `//@ ensures`) and checked with Dafny:

```sh
lsc check --backend=dafny
```

(with no file argument this batches over `LemmaScript-files.txt` at the repo
root — the same list CI verifies). Current status: **37 verified, 0 errors**.
The two theorems above are discharged by proof, including helper lemmas that
establish sorted-unique-key order is a total order on the entries (antisymmetry,
transitivity) and that a permutation of a sorted unique-key list is the list
itself (multiset equality, cancelled pointwise because Z3 has no automatic
multiset cancellation).

`canonicalObjectText` (`packages/sdp-types/src/idempotency.ts`) is the object
branch of `canonicalJson` extracted as a function; the model's `entriesText`
mirrors it, and `apps/sdp-api/src/lib/canonical-json-model.test.ts` runs the
runtime canonicalizer and the model on a shared corpus, so the mirror cannot
drift silently.

## Proven vs. trusted

Machine-checked by Dafny:

- The two theorems above, over the model's representation of JSON (objects as
  sorted unique-key entry lists, leaves as pre-quoted text, arrays in order).
- Termination of every recursive model function, and the model's size bounds.

Trusted, and pinned by the parity test rather than proof:

- **The boundary that feeds the model.** The model assumes its entries arrive
  sorted with unique keys (`Object.keys(v).sort()` — keys of a JavaScript
  object are unique) and that keys and leaves are spelled by `JSON.stringify`.
  `jsonQuote` is declared `//@ extern`: the prover sees it as a deterministic
  function (equal keys always spell the same member text), which is all the
  invariant needs.
- **The parity of runtime and model** — that the runtime `canonicalJson` runs
  the same algorithm `jsonText` verifies. The corpus test covers leaves of
  every type, numeric spellings, unicode and escaped keys, nested arrays and
  objects, key-reordered duplicates of every value, and a payment-shaped
  request body, but it is a test, not a proof.
- **Injectivity (no collisions) is not claimed.** The theorems go from
  structural equality to equal text; the converse — distinct structures always
  spell distinct text — would need a verified parser over the canonical text
  and is out of scope. ADR 0009's replay classification only needs the
  faithful direction: same body (however reordered), same fingerprint, same
  answer.

## Changing the canonicalizer

If `canonicalJson` changes, update the model in the same PR and re-run
`lsc regen` (after TypeScript edits) then `lsc check --backend=dafny`; keep the
`.dfy` vs `.dfy.gen` diff additions-only, and extend the parity test's corpus to
cover the new shape.
