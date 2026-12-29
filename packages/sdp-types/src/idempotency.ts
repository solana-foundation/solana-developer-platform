/**
 * Idempotency-Key modes (HOO-1918). `required` refuses a request without a
 * key; `accepted` honors a key when one is sent. Shared so registries in
 * `@sdp/types` can name a route's mode as well as the route itself.
 */
export const IDEMPOTENCY_KEY_MODES = ["required", "accepted"] as const;

export type IdempotencyKeyMode = (typeof IDEMPOTENCY_KEY_MODES)[number];

/**
 * HTTP statuses an Idempotency-Key never stores: the request was refused
 * before it changed anything, so a retry with the same key runs again. Stripe
 * saves no result for validation failures or concurrent conflicts; refusals
 * of the caller (401, 403, 429) are re-evaluated on every attempt too.
 */
export const IDEMPOTENCY_UNSTORED_STATUSES = [400, 401, 403, 409, 429] as const;

export type IdempotencyUnstoredStatus = (typeof IDEMPOTENCY_UNSTORED_STATUSES)[number];

export function isIdempotencyUnstoredStatus(status: number): status is IdempotencyUnstoredStatus {
  return IDEMPOTENCY_UNSTORED_STATUSES.some((unstored) => unstored === status);
}

/** HTTP statuses whose responses carry no body, so a replay sends none. */
export const BODYLESS_HTTP_STATUSES = [204, 205, 304] as const;

export type BodylessHttpStatus = (typeof BODYLESS_HTTP_STATUSES)[number];

export function isBodylessHttpStatus(status: number): status is BodylessHttpStatus {
  return BODYLESS_HTTP_STATUSES.some((bodyless) => bodyless === status);
}

/**
 * The error codes sdp-api answers an Idempotency-Key refusal with (HOO-1918),
 * so clients read them from one list.
 */
export const IDEMPOTENCY_ERROR_CODES = [
  "IDEMPOTENCY_KEY_REQUIRED",
  "IDEMPOTENCY_KEY_REUSED",
  "IDEMPOTENCY_KEY_IN_FLIGHT",
  "IDEMPOTENCY_KEY_OUTCOME_UNKNOWN",
] as const;

export type IdempotencyErrorCode = (typeof IDEMPOTENCY_ERROR_CODES)[number];

/** Whether an error code is the Idempotency-Key's own refusal, not the route's. */
export function isIdempotencyErrorCode(code: string | null): code is IdempotencyErrorCode {
  return IDEMPOTENCY_ERROR_CODES.some((known) => known === code);
}

/**
 * Whether a refusal ends its key: a 409 `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`
 * means the original request never recorded its outcome, and every retry under
 * that key would get the same answer. The client checks with GET, then sends
 * under a new key. It carries no Retry-After.
 */
export function isIdempotencyKeyOutcomeUnknown(status: number, code: string | null): boolean {
  return status === 409 && code === "IDEMPOTENCY_KEY_OUTCOME_UNKNOWN";
}

/**
 * Whether `s[index]` is an ASCII digit (`"0"` to `"9"`); false past the end.
 * Index-based so the bounds are explicit, which keeps the function inside the
 * formally verified fragment (see VERIFICATION.md).
 */
//@ pure
function isAsciiDigitAt(s: string, index: number): boolean {
  //@ verify
  //@ requires 0 <= index
  //@ ensures \result === (index < s.length && s.charCodeAt(index) >= 48 && s.charCodeAt(index) <= 57)
  return index < s.length && s.charCodeAt(index) >= 48 && s.charCodeAt(index) <= 57;
}

/**
 * A decimal string's canonical spelling, without rounding or passing through a
 * float: no leading integer zeroes, no trailing fraction zeroes, no bare point.
 * `"1.0"`, `"01"` and `"1"` are one amount. The API's Idempotency-Key
 * fingerprints and the dashboard's browser keys both spell amounts with it, so
 * one intent gets one key on either side.
 *
 * Formally verified (see VERIFICATION.md): the function is a projection onto a
 * canonical form. Its output is always canonical
 * (`isCanonicalDecimalSpelling`), a canonical spelling is returned unchanged,
 * and so re-normalizing is the identity:
 * `normalizeDecimalString(normalizeDecimalString(s)) === normalizeDecimalString(s)`
 * for every string, whatever it holds.
 */
//@ pure
export function normalizeDecimalString(value: string): string {
  //@ verify
  //@ contract Projects a decimal spelling onto its canonical form: the result is a fixed point of this function, and for well-formed decimal strings it spells the same amount.
  //@ ensures isCanonicalDecimalSpelling(\result)
  const point = value.indexOf(".");
  // The parts `value.split(".")` yields: the run before the first dot, and the
  // run between the first and second dot (a third segment or an empty run cut
  // short by a second dot both drop out below, as split's second element does).
  const integer = point === -1 ? value : value.slice(0, point);
  const second = point === -1 ? -1 : value.indexOf(".", point + 1);
  const fraction =
    point === -1 ? "" : second === -1 ? value.slice(point + 1) : value.slice(point + 1, second);
  // Index scans, not regular expressions: linear in the input whatever it holds.
  let start = 0;
  // A leading zero goes only while a digit follows it, so "0" and "0x" keep theirs.
  while (start < integer.length && integer[start] === "0" && isAsciiDigitAt(integer, start + 1)) {
    //@ invariant 0 <= start && start <= integer.length
    //@ decreases integer.length - start
    start += 1;
  }
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") {
    //@ invariant 0 <= end && end <= fraction.length
    //@ decreases end
    end -= 1;
  }
  const normalizedInteger = integer.slice(start) || "0";
  const normalizedFraction = fraction.slice(0, end);
  return normalizedFraction === ""
    ? normalizedInteger
    : `${normalizedInteger}.${normalizedFraction}`;
}

/**
 * Whether {@link normalizeDecimalString} already holds `value` fixed: its
 * output is always canonical, and this is the test that decides it. The
 * verifier's two lemmas (in `idempotency.dfy`) connect the two directions:
 * canonical spellings are returned unchanged, so the predicate characterizes
 * the function's fixed points exactly. Exported for the property tests and for
 * callers that want to check a stored spelling without normalizing it.
 */
//@ pure
export function isCanonicalDecimalSpelling(value: string): boolean {
  //@ verify
  //@ contract Decides whether value is already a canonical decimal spelling, the form normalizeDecimalString leaves.
  const point = value.indexOf(".");
  if (point === -1) {
    // No dot: fixed exactly when the integer part stands on its own - nonempty
    // (the empty part would come back as "0") and its head is not a leading
    // zero followed by another digit.
    return value.length >= 1 && !(value.charCodeAt(0) === 48 && isAsciiDigitAt(value, 1));
  }
  const second = value.indexOf(".", point + 1);
  const integer = value.slice(0, point);
  const fraction = second === -1 ? value.slice(point + 1) : value.slice(point + 1, second);
  // The head may not be a strippable leading zero; the tail may not be a
  // strippable trailing zero; and the value must be exactly its own parts,
  // which rules out a third dot segment ("1.2.3" normalizes to "1.2") and a
  // bare point ("1." and ".5" normalize to "1" and "0.5").
  return (
    integer.length >= 1 &&
    !(integer.charCodeAt(0) === 48 && isAsciiDigitAt(integer, 1)) &&
    (fraction === "" || fraction.charCodeAt(fraction.length - 1) !== 48) &&
    value === (fraction === "" ? integer : `${integer}.${fraction}`)
  );
}

/** A JSON value as `JSON.parse` returns it. */
export type CanonicalJsonValue =
  | string
  | number
  | boolean
  | null
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

/**
 * Serializes a JSON value with object keys sorted by UTF-16 code unit and array
 * order kept (RFC 8785's ordering; numbers use ECMAScript's canonical form), so
 * equal values always produce equal text whatever the runtime's locale. The
 * API's Idempotency-Key fingerprints and the dashboard's browser keys both use
 * it, so a body that only reorders keys is one request on either side.
 */
export function canonicalJson(value: CanonicalJsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const members = Object.keys(value)
    // With no comparator, sort orders strings by UTF-16 code unit: RFC 8785's order.
    .sort()
    // SAFETY: every key comes from Object.keys(value), so the member is present.
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as CanonicalJsonValue)}`);
  return `{${members.join(",")}}`;
}
