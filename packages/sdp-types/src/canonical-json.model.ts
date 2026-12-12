/**
 * The verification model of `canonicalJson` (`idempotency.ts`), extracted so
 * the Idempotency-Key request-identity invariant can be formally verified
 * (LemmaScript, `lsc check --backend=dafny`).
 *
 * The middleware classifies a keyed request by its fingerprint: SHA-256 over
 * `canonicalJson` of the request's parts. That makes the canonicalizer the
 * integrity core of replay classification. The invariant verified here — the
 * one the middleware's contract (ADR 0009) rests on — is that the canonical
 * text is a function of the request's structure alone, never of how an object's
 * keys happened to be ordered:
 *
 * 1. **Faithful** (`canonicalFaithful`): two model values that are equal as
 *    structures (`jsonEquals`, which compares objects position-wise over
 *    sorted entries, hence ignores key insertion order) always spell the same
 *    canonical text. A body that only reorders keys fingerprints as the same
 *    request, so its replay is answered from the key's stored response — it is
 *    never misclassified as `IDEMPOTENCY_KEY_REUSED`, and the handler never
 *    runs again.
 * 2. **Order-insensitive canonical form** (`entriesTextOrderInsensitive`):
 *    any two sorted, unique-key orderings of the same entries — a permutation
 *    of one another — spell the same text, so the canonical form of an object
 *    is well defined by its key set and values.
 *
 * What is proven vs. trusted is stated in `docs/testing/verified-canonical-json.md`.
 * In short: the structural claim above is machine-checked by Dafny; the
 * boundary that feeds the model (keys sorted by `Object.keys(v).sort()`, keys
 * and leaves spelled by `JSON.stringify`) is trusted, and the parity test
 * (`canonical-json-model.test.ts` in sdp-api) pins this model to the runtime
 * `canonicalJson` on a corpus so the mirror cannot drift silently.
 */

/** An object member in the model: the raw key, as `Object.keys` yields it. */
export interface JsonEntry {
  key: string;
  value: JsonModel;
}

/** A JSON leaf in the model: its exact `JSON.stringify` text. */
export interface JsonLeaf {
  kind: "leaf";
  text: string;
}

/** A JSON array in the model, element order kept. */
export interface JsonArrayModel {
  kind: "array";
  items: JsonModel[];
}

/** A JSON object in the model: members as entries, sorted by key, keys unique. */
export interface JsonObjectModel {
  kind: "object";
  entries: JsonEntry[];
}

/** A JSON value as the model carries it: `CanonicalJsonValue` with objects as entry lists. */
export type JsonModel = JsonLeaf | JsonArrayModel | JsonObjectModel;

/**
 * Spells a key the way `JSON.stringify` does. Out of the verification model
 * (the escaper is V8's): the prover sees a deterministic axiom, which is all
 * the invariant needs — equal keys always spell the same member text.
 */
//@ extern
export function jsonQuote(key: string): string {
  return JSON.stringify(key);
}

/** The model size of a value: at least 1, and more than any of its children. */
export function modelSize(value: JsonModel): number {
  //@ verify
  //@ ensures \result >= 1
  if (value.kind === "leaf") return 1;
  if (value.kind === "array") return 2 + sizesTotal(value.items);
  return 2 + entrySizesTotal(value.entries);
}

/** The sum of the model sizes of an array's items. */
export function sizesTotal(items: JsonModel[]): number {
  //@ verify
  //@ ensures \result >= 0
  if (items.length === 0) return 0;
  return modelSize(items[0]) + sizesTotal(items.slice(1));
}

/** The sum of the model sizes of an object's member values. */
export function entrySizesTotal(entries: JsonEntry[]): number {
  //@ verify
  //@ ensures \result >= 0
  if (entries.length === 0) return 0;
  return modelSize(entries[0].value) + entrySizesTotal(entries.slice(1));
}

/** Whether an object's entries are sorted by key with no key repeated. */
export function isSortedUnique(entries: JsonEntry[]): boolean {
  //@ verify
  //@ decreases entries.length
  if (entries.length <= 1) return true;
  return entries[0].key < entries[1].key && isSortedUnique(entries.slice(1));
}

/** The canonical text of an object's members' join, without the braces. */
export function entriesJoin(entries: JsonEntry[]): string {
  //@ verify
  //@ decreases 1 + entrySizesTotal(entries)
  if (entries.length === 0) return "";
  const head = jsonQuote(entries[0].key) + ":" + jsonText(entries[0].value);
  if (entries.length === 1) return head;
  return head + "," + entriesJoin(entries.slice(1));
}

/**
 * The canonical text of a JSON object, from entries already sorted by UTF-16
 * code unit with unique keys — what `Object.keys(value).sort()` yields at the
 * runtime boundary. The mirror of the object branch of `canonicalJson`.
 */
export function entriesText(entries: JsonEntry[]): string {
  //@ verify
  return "{" + entriesJoin(entries) + "}";
}

/** The canonical texts of an array's items, joined with commas. */
export function itemsJoin(items: JsonModel[]): string {
  //@ verify
  //@ decreases 1 + sizesTotal(items)
  if (items.length === 0) return "";
  if (items.length === 1) return jsonText(items[0]);
  return jsonText(items[0]) + "," + itemsJoin(items.slice(1));
}

/**
 * The canonical text of a model value — the exact algorithm the runtime
 * `canonicalJson` runs: leaf text as given, array order kept, object keys
 * spelled in the order the (sorted) entries arrive.
 */
export function jsonText(value: JsonModel): string {
  //@ verify
  //@ decreases modelSize(value)
  if (value.kind === "leaf") return value.text;
  if (value.kind === "array") return "[" + itemsJoin(value.items) + "]";
  return "{" + entriesJoin(value.entries) + "}";
}

/** Whether two arrays of models are equal item by item. */
export function itemsEqual(xs: JsonModel[], ys: JsonModel[]): boolean {
  //@ verify
  //@ decreases 1 + sizesTotal(xs)
  if (xs.length !== ys.length) return false;
  if (xs.length === 0) return true;
  return jsonEquals(xs[0], ys[0]) && itemsEqual(xs.slice(1), ys.slice(1));
}

/** Whether two objects' sorted entries are equal pair by pair. */
export function entriesEqual(xs: JsonEntry[], ys: JsonEntry[]): boolean {
  //@ verify
  //@ decreases 1 + entrySizesTotal(xs)
  if (xs.length !== ys.length) return false;
  if (xs.length === 0) return true;
  if (xs[0].key !== ys[0].key) return false;
  return jsonEquals(xs[0].value, ys[0].value) && entriesEqual(xs.slice(1), ys.slice(1));
}

/**
 * The request-identity equality on model values: leaf texts equal, array items
 * equal in order, object entries equal position-wise. With entries sorted (the
 * runtime boundary's guarantee) this is value equality with object key
 * insertion order ignored.
 */
export function jsonEquals(a: JsonModel, b: JsonModel): boolean {
  //@ verify
  //@ decreases modelSize(a)
  //@ ensures (jsonEquals(a, b) === true) === (jsonEquals(b, a) === true)
  if (a.kind === "leaf") {
    if (b.kind !== "leaf") return false;
    return a.text === b.text;
  }
  if (a.kind === "array") {
    if (b.kind !== "array") return false;
    return itemsEqual(a.items, b.items);
  }
  if (b.kind !== "object") return false;
  return entriesEqual(a.entries, b.entries);
}

/**
 * The invariant's faithfulness half: values equal as structures always spell
 * the same canonical text. Carried by a function so `lsc check` proves it.
 */
export function canonicalFaithful(a: JsonModel, b: JsonModel): boolean {
  //@ verify
  //@ ensures jsonEquals(a, b) === true ==> \result === true
  return jsonText(a) === jsonText(b);
}

/**
 * The invariant's canonical-form half: two sorted, unique-key orderings of the
 * same entries — permutations of one another — spell the same object text, so
 * the canonical form of an object depends only on its key set and values.
 */
export function entriesTextOrderInsensitive(entries: JsonEntry[], others: JsonEntry[]): boolean {
  //@ verify
  //@ requires isSortedUnique(entries) === true
  //@ requires isSortedUnique(others) === true
  //@ ensures perm(entries, others) === true ==> \result === true
  return entriesText(entries) === entriesText(others);
}
