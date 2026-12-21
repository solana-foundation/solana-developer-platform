/**
 * The denylist. One definition, consumed by every observability and audit
 * serialization boundary in the platform.
 *
 * Two rule families live here because they answer different questions:
 *
 * - Credential rules protect *us*: leaked provider secrets are an incident
 *   regardless of which sink they landed in, so these also apply to
 *   client-facing error bodies.
 * - PII rules protect *counterparties*: the identity, contact, and bank fields
 *   the platform stores encrypted (see the PII cipher in the API's
 *   `services/pii-cipher`). These apply only where data is serialized for our
 *   own consumption — logs, Sentry, audit metadata — never to the API response
 *   that returned the data to its own tenant in the first place.
 *
 * Matching is key-based and explicit rather than entropy- or shape-based. A
 * generic "this looks secret" heuristic cannot survive on a blockchain
 * platform: base58 public keys are high-entropy, ubiquitous, public, and the
 * single most useful field in any log line. See NEVER_REDACTED_KEYS below for
 * the list of things a future rule must not start matching.
 */

export const REDACTED = "[REDACTED]";
export const REDACTED_EMAIL = "[REDACTED_EMAIL]";

/**
 * Keys are compared with separators and case removed, so `api_secret`,
 * `apiSecret`, `API-SECRET`, and `Api Secret` are one rule.
 *
 * Written as an explicit code-unit scan rather than a regex so the function
 * stays inside the LemmaScript verification fragment (regex is outside the
 * supported subset). It keeps exactly what `key.replace(/[^a-z0-9]/gi, "")`
 * keeps — the ASCII alphanumerics, whose only case-insensitive look-alikes are
 * themselves — and lowers `A`-`Z` by the fixed 32 offset, which is what
 * `.toLowerCase()` does on that all-ASCII remainder. Behavior is unchanged;
 * the proof artifacts (`policy.dfy`) pin the properties every rule below
 * relies on: the result's characters are all ASCII lowercase letters or
 * digits, re-normalizing the result is the identity, and therefore two keys
 * that normalize the same always classify the same.
 */
export function normalizeKey(key: string): string {
  //@ verify
  //@ contract Canonical spelling every denylist rule is written against: ASCII letters lower-cased, digits kept, every other character dropped.
  //@ ensures \result.length <= key.length
  //@ ensures forall(i: nat, i < \result.length ==> ((\result.charCodeAt(i) >= 97 && \result.charCodeAt(i) <= 122) || (\result.charCodeAt(i) >= 48 && \result.charCodeAt(i) <= 57)))
  let normalized = "";
  for (let i = 0; i < key.length; i++) {
    //@ invariant 0 <= i && i <= key.length
    //@ invariant normalized.length <= i
    const code = key.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      normalized += key[i];
    } else if (code >= 65 && code <= 90) {
      normalized += String.fromCharCode(code + 32);
    }
  }
  return normalized;
}

const CREDENTIAL_KEYS = new Set([
  "apikey",
  // `__clerk_ticket`: a Clerk invitation ticket signs its holder in.
  "clerkticket",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "passphrase",
  "password",
  "pem",
  "seed",
  "secret",
  "setcookie",
  // `signingKey` names key material far more often than metadata, so the bare
  // form is a credential while `signingKeyId` stays readable as a resource id
  // (the DFNS provider config persists one).
  "signingkey",
  "token",
]);

// `apikey` is a suffix rule, not just an exact one: normalization strips the
// separators from the `x-api-key` header to `xapikey`, which an exact match
// would miss — and that header is exactly what lands in a Sentry
// `request.headers` payload. `passphrase` rides here rather than the exact set
// alone so `walletPassphrase` is covered too. `authorization`, `cookie` and
// `credential` are suffixes so a prefixed header (`proxy-authorization`,
// `x-session-cookie`) is caught in an object exactly as it is in a string.
const CREDENTIAL_KEY_SUFFIXES = [
  "secret",
  "password",
  "passphrase",
  "token",
  "pem",
  "apikey",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
];

// Key-material names that no suffix or exact rule above catches. `secretKey`
// is the literal field a Solana keypair JSON file uses for the full 64-byte
// secret — the single most damaging object a blockchain telemetry payload can
// carry — and `mnemonic`/`seedPhrase` are the two standard spellings of the
// wallet recovery secret. Fragments, so `payerSecretKey` and `seedMnemonic`
// are covered too; nothing in NEVER_REDACTED_KEYS contains any of them. The
// bare `seed` is exact-only (in CREDENTIAL_KEYS above), not a fragment: a PDA
// derivation logs public `seeds` arrays, and a fragment rule would redact
// those too.
const CREDENTIAL_KEY_FRAGMENTS = [
  "privatekey",
  "secretpayload",
  "secretkey",
  "mnemonic",
  "seedphrase",
];

/**
 * Exact-match PII keys, grouped by the category they belong to. The list is
 * sharded into three sets so each membership test stays small — which is also
 * what lets the verification artifacts (`policy.dfy`) decide each bucket's
 * ground facts in isolation; `isPiiKey` below checks the shards in order.
 */
const PII_KEYS_IDENTITY = new Set([
  // Contact
  "email",
  "emailaddress",
  "phone",
  "phonenumber",
  "mobile",
  "mobilenumber",
  "telephone",
  // Names. Bare `name` is deliberately absent — see NEVER_REDACTED_KEYS.
  "firstname",
  "middlename",
  "lastname",
  "secondlastname",
  "fullname",
  "givenname",
  "familyname",
  "surname",
  "maidenname",
  "legalname",
  "displayname",
  "holdername",
  "accountholdername",
  "beneficiaryname",
  // Date of birth
  "dateofbirth",
  "dob",
  "birthdate",
  "birthday",
]);

const PII_KEYS_POSTAL_AND_GOVERNMENT = new Set([
  // Postal address components. The container key `address` is NOT matched
  // (it collides with Solana addresses), so a postal address is defused one
  // component at a time instead — which means every spelling a provider uses
  // for the street line has to be here by name. `address1`/`physicalAddress`
  // and `addressLine1`/`addressLine2` came from retired ramp providers and
  // remain here so their logged history still scrubs. `line1`/`line2` are
  // SDP's own `CounterpartyAddress`.
  //
  // These are unambiguous postal keys, unlike the `*Address` suffix: a retired
  // provider's `beneficiaryAddress` held a crypto destination address,
  // which is exactly why no blanket suffix rule can exist here.
  "line1",
  "line2",
  "address1",
  "address2",
  "addressline1",
  "addressline2",
  "physicaladdress",
  "residentialaddress",
  "homeaddress",
  "street",
  "streetaddress",
  "mailingaddress",
  "city",
  "locality",
  "postalcode",
  "postcode",
  "zip",
  "zipcode",
  // Government identifiers
  "taxid",
  "taxidentificationnumber",
  "ssn",
  "socialsecuritynumber",
  "nationalid",
  "nationalidnumber",
  "idnumber",
  "passportnumber",
  "documentnumber",
  "licensenumber",
  "driverslicense",
]);

const PII_KEYS_INSTRUMENTS_AND_CONTAINERS = new Set([
  // Bank and card instruments. `swiftCode`/`bic` identify a bank, not a
  // person, and stay readable for corridor debugging.
  "accountnumber",
  "bankaccountnumber",
  "iban",
  "routingnumber",
  "sortcode",
  "cardnumber",
  "pannumber",
  "cvv",
  "cvc",
  // Whole-blob containers. Their contents are provider-shaped and unbounded,
  // so nothing inside can be vouched for by key.
  "identity",
  "identitydata",
  "providerdata",
  "provideraccountdata",
  "accountdata",
  "piidata",
  "personaldata",
  "personalinfo",
  "kycdata",
  // Raw provider payload containers (threat model EARN-025). Nothing inside a
  // provider's response body can be vouched for by key, so a body attached
  // whole is scrubbed whole. The earn fetch layer never attaches one: it lifts
  // named fields onto `SdpEarnError.details` and drops the rest
  // (`packages/sdp-earn/src/fetch.ts`). These keys are the backstop for a
  // caller that logs the body anyway.
  "providerbody",
  "providerpayload",
  "providerresponse",
  "responsebody",
  "rawbody",
  "rawresponse",
  "upstreambody",
  // End-user wallet identity (threat model EARN-025 / EARN-028). An owner
  // address is a Solana public key like any other, but it is the ONE address
  // key that names an END USER rather than SDP or a customer treasury: the
  // embedded surface reads positions per `ownerAddress`, any `earn:read` key
  // can enumerate every owner in its project, and a log line pairing an owner
  // with a partner is PII linkage. Exact spellings only. `walletAddress`,
  // `destinationAddress`, `mintAddress` and bare `address` stay readable (see
  // NEVER_REDACTED_KEYS); the ledger keeps the owner on the movement row, and
  // an audit row's `resourceId` resolves to it.
  "owneraddress",
  // Network identity. `userAgent` is deliberately absent: it is not
  // identifying on its own and it is how provider-specific client bugs get
  // diagnosed. The audit table stores it in a dedicated column by design.
  "ip",
  "ipaddress",
  "clientip",
  "remoteip",
  "remoteaddr",
  "xforwardedfor",
]);

/**
 * Suffix rules, so `counterpartyEmail` and `invitee_email_address` are covered
 * without enumerating every prefix a caller might invent. Deliberately narrow:
 * there is no `address` suffix rule, because `walletAddress`,
 * `destinationAddress`, and `mintAddress` must survive.
 */
const PII_KEY_SUFFIXES = [
  "email",
  "emailaddress",
  "phone",
  "phonenumber",
  "dateofbirth",
  "postalcode",
  "zipcode",
  "accountnumber",
  "routingnumber",
  "iban",
  "taxid",
  "firstname",
  "lastname",
  "fullname",
];

/**
 * Keys a rule must never start matching. Each one is load-bearing somewhere:
 * losing it would either blind an on-call engineer or break a test that proves
 * scrubbing did not overreach.
 *
 * - `name`: provider names, wallet labels, rule names, token names.
 * - `address` and every `*Address` bar one: Solana public keys. Public
 *   on-chain, pseudonymous, and the primary handle for tracing a payment. The
 *   exception is `ownerAddress`, the end-user key on the embedded Earn surface,
 *   which is PII linkage and matched exactly in the PII key shards above.
 * - `countryCode` / `subdivisionCode`: needed to debug ramp corridors, and not
 *   identifying once the name, phone, DOB, and street are gone.
 * - `details`: `AppError.details` carries validation output. Its PII-bearing
 *   children (`accountNumber`, `line1`, …) are matched individually.
 * - Any `*Id`: resource ids are the join key between a log line, an audit row,
 *   and a Sentry issue.
 */
export const NEVER_REDACTED_KEYS = [
  "name",
  "address",
  "walletAddress",
  "destinationAddress",
  "mintAddress",
  "countryCode",
  "subdivisionCode",
  "details",
  "userAgent",
  "counterpartyId",
  "organizationId",
  "projectId",
  "requestId",
  "traceId",
] as const;

/**
 * Whether a key is one of the never-redacted entries. The proof artifact
 * (`policy.dfy`) takes this predicate as its handle on the list: the verified
 * guarantee "no spelling of a never-redacted key is ever classified sensitive"
 * is stated over it, so the rule lists above cannot drift away from that
 * guarantee without failing `lsc check`. Rule authors can also call it to
 * assert a candidate rule does not collide with the never-redacted edge.
 */
export function isNeverRedactedKey(key: string): boolean {
  //@ verify
  //@ contract True exactly when the key is one of the NEVER_REDACTED_KEYS entries, spelled exactly so.
  return (NEVER_REDACTED_KEYS as readonly string[]).includes(key);
}

export function isCredentialKey(key: string): boolean {
  //@ verify
  //@ contract True when the key names credential material under any separator or case spelling.
  const normalized = normalizeKey(key);
  return (
    CREDENTIAL_KEYS.has(normalized) ||
    CREDENTIAL_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix)) ||
    CREDENTIAL_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment))
  );
}

// Credentials whose canonical value is whitespace-separated words — a BIP-39
// mnemonic, a passphrase — so an assignment in free text (`seed=word word`)
// redacts every word, not only the first. Bare `seed` is exact here too.
const FREE_TEXT_CREDENTIAL_FRAGMENTS = ["mnemonic", "passphrase", "password", "seedphrase"];

/** A credential key whose value may be several space-separated words. */
export function isFreeTextCredentialKey(key: string): boolean {
  //@ verify
  const normalized = normalizeKey(key);
  return (
    normalized === "seed" ||
    FREE_TEXT_CREDENTIAL_FRAGMENTS.some((fragment) => normalized.includes(fragment))
  );
}

export function isPiiKey(key: string): boolean {
  //@ verify
  //@ contract True when the key names a counterparty identity, contact, or instrument field under any spelling.
  const normalized = normalizeKey(key);
  return (
    PII_KEYS_IDENTITY.has(normalized) ||
    PII_KEYS_POSTAL_AND_GOVERNMENT.has(normalized) ||
    PII_KEYS_INSTRUMENTS_AND_CONTAINERS.has(normalized) ||
    PII_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
}

/** The full denylist: what must never be serialized to a telemetry sink. */
export function isSensitiveKey(key: string): boolean {
  //@ verify
  //@ contract The full denylist: what must never be serialized to a telemetry sink, under any spelling of the key.
  return isCredentialKey(key) || isPiiKey(key);
}
