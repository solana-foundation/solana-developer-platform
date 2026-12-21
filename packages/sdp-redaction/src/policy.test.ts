import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isCredentialKey,
  isNeverRedactedKey,
  isPiiKey,
  isSensitiveKey,
  NEVER_REDACTED_KEYS,
  normalizeKey,
} from "./policy";

describe("normalizeKey", () => {
  it("collapses separators and case so one rule covers every spelling", () => {
    for (const spelling of ["apiSecret", "api_secret", "API-SECRET", "Api Secret"]) {
      assert.equal(normalizeKey(spelling), "apisecret", spelling);
    }
  });
});

describe("isCredentialKey", () => {
  it("matches the credential shapes providers use", () => {
    for (const key of [
      "appSecret",
      "apiSecret",
      "api_key",
      "clientSecret",
      "privateKey",
      "turnkeyApiPrivateKey",
      "authorization",
      "password",
      "pem",
      "fireblocksApiSecretPem",
      "accessToken",
      "refresh_token",
      "cookie",
      "setCookie",
      "credentials",
      "secretPayload",
      // Key-material spellings no suffix rule catches: `secretKey` is the
      // literal field a Solana keypair JSON file uses for the 64-byte secret,
      // and `mnemonic`/`seedPhrase` are the standard recovery-secret names.
      "secretKey",
      "payerSecretKey",
      "mnemonic",
      "seedMnemonic",
      "seedPhrase",
      "seed_phrase",
      // A bare `seed` is the exact shape a signer helper logs a derivation
      // seed under, and `walletPassphrase` is a standard custodian spelling.
      "seed",
      "passphrase",
      "walletPassphrase",
      "signingKey",
      "__clerk_ticket",
      // Normalization strips the separators, so an exact `apikey` rule would
      // miss the header form. This is the shape that reaches Sentry as
      // `request.headers`.
      "x-api-key",
      "X-Api-Key",
    ]) {
      assert.equal(isCredentialKey(key), true, key);
    }
  });

  it("leaves public ids alone", () => {
    // `signingKeyId` is a persisted resource id (a Fireblocks signing key registration),
    // the join key for signing-path debugging — only the bare `signingKey`
    // key-material name is a credential.
    for (const key of ["tokenId", "walletId", "apiKeyId", "credentialId", "signingKeyId"]) {
      assert.equal(isCredentialKey(key), false, key);
    }
  });
});

describe("isPiiKey", () => {
  it("matches the counterparty identity, contact, and instrument fields", () => {
    for (const key of [
      "email",
      "counterpartyEmail",
      "emailAddress",
      "phone",
      "phoneNumber",
      "firstName",
      "lastName",
      "secondLastName",
      "displayName",
      "accountHolderName",
      "dateOfBirth",
      "dob",
      "line1",
      "line2",
      "city",
      "postalCode",
      "taxId",
      "ssn",
      "passportNumber",
      "accountNumber",
      "iban",
      "routingNumber",
      "identity",
      "providerData",
      "providerAccountData",
      "ipAddress",
      "x_forwarded_for",
    ]) {
      assert.equal(isPiiKey(key), true, key);
    }
  });

  it("does not match the keys the platform is diagnosed with", () => {
    // Every one of these is load-bearing: a Solana address is the handle for
    // tracing a payment, `details` carries validation output, `countryCode`
    // identifies a ramp corridor.
    for (const key of NEVER_REDACTED_KEYS) {
      assert.equal(isSensitiveKey(key), false, key);
    }
  });

  it("covers every provider spelling of a street line", () => {
    // The `address` container is excluded to protect Solana addresses, so the
    // street line is only defused if each provider's spelling is named. These
    // are the shapes actually submitted: a retired ramp provider's
    // `physicalAddress`, a retired provider's rule entity address, and
    // SDP's own `CounterpartyAddress`.
    for (const key of [
      "line1",
      "address1",
      "addressLine1",
      "physicalAddress",
      "residentialAddress",
    ]) {
      assert.equal(isPiiKey(key), true, key);
    }
  });

  it("treats the end-user owner address as PII and every other address as a handle", () => {
    // EARN-025 / EARN-028: `ownerAddress` names an end user on the embedded
    // surface. The treasury, destination and mint addresses are how a payment
    // is traced and must keep surviving.
    for (const key of ["ownerAddress", "owner_address", "OWNER-ADDRESS"]) {
      assert.equal(isPiiKey(key), true, key);
    }
    for (const key of [
      "address",
      "walletAddress",
      "destinationAddress",
      "mintAddress",
      "feePayer",
    ]) {
      assert.equal(isPiiKey(key), false, key);
    }
  });

  it("scrubs a raw provider body attached whole, under any of its usual names", () => {
    for (const key of [
      "providerBody",
      "provider_payload",
      "providerResponse",
      "responseBody",
      "rawBody",
      "rawResponse",
      "upstreamBody",
    ]) {
      assert.equal(isPiiKey(key), true, key);
    }
    // `providerStatus` and `provider` are this layer's own facts on
    // `SdpEarnError.details` and stay readable.
    for (const key of ["provider", "providerStatus", "providerReference"]) {
      assert.equal(isPiiKey(key), false, key);
    }
  });

  it("still exempts crypto addresses that read like postal keys", () => {
    // A retired provider's `beneficiaryAddress` carries a crypto
    // address. This is why there is no `*Address` suffix rule.
    for (const key of ["beneficiaryAddress", "cryptoAddress", "destinationAddress"]) {
      assert.equal(isPiiKey(key), false, key);
    }
  });

  it("keeps bank identifiers that name an institution rather than a person", () => {
    for (const key of ["swiftCode", "bic", "bankName", "currencyCode"]) {
      assert.equal(isPiiKey(key), false, key);
    }
  });
});

// ---------------------------------------------------------------------------
// Differential tests: the verified properties re-checked at runtime against
// independent models. The proof artifacts (`policy.dfy`) establish these for
// ALL inputs; these tests pin the TS implementation to the models it was
// refactored from, so a future edit that strays from the verified shape fails
// CI even before `lsc check` runs.
// ---------------------------------------------------------------------------

/** The original regex form `normalizeKey` replaced; the behavior anchor. */
const regexModel = (key: string): string => key.replace(/[^a-z0-9]/gi, "").toLowerCase();

/** The original single-set `PII_KEYS` rule `isPiiKey` replaced. */
const PII_KEYS_MODEL = new Set([
  "email",
  "emailaddress",
  "phone",
  "phonenumber",
  "mobile",
  "mobilenumber",
  "telephone",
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
  "dateofbirth",
  "dob",
  "birthdate",
  "birthday",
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
  "accountnumber",
  "bankaccountnumber",
  "iban",
  "routingnumber",
  "sortcode",
  "cardnumber",
  "pannumber",
  "cvv",
  "cvc",
  "identity",
  "identitydata",
  "providerdata",
  "provideraccountdata",
  "accountdata",
  "piidata",
  "personaldata",
  "personalinfo",
  "kycdata",
  "providerbody",
  "providerpayload",
  "providerresponse",
  "responsebody",
  "rawbody",
  "rawresponse",
  "upstreambody",
  "owneraddress",
  "ip",
  "ipaddress",
  "clientip",
  "remoteip",
  "remoteaddr",
  "xforwardedfor",
]);
const PII_KEY_SUFFIXES_MODEL = [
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
const isPiiKeyModel = (key: string): boolean => {
  const n = regexModel(key);
  return PII_KEYS_MODEL.has(n) || PII_KEY_SUFFIXES_MODEL.some((suffix) => n.endsWith(suffix));
};

describe("normalizeKey (differential)", () => {
  it("agrees with the regex model on every string over a small alphabet", () => {
    // Exhaustive: every string of length <= 3 over a mixed-case, digit,
    // separator, and non-ASCII alphabet, plus length 4-5 over a 4-letter
    // alphabet — the shapes where a scan/regex disagreement could hide.
    const alphabet = ["a", "z", "A", "Z", "5", "-", "_", " ", "é", "\u212A"];
    let count = 0;
    const check = (s: string) => {
      assert.equal(normalizeKey(s), regexModel(s), JSON.stringify(s));
      count++;
    };
    for (const a of alphabet) {
      check(a);
      for (const b of alphabet) {
        check(a + b);
        for (const c of alphabet) check(a + b + c);
      }
    }
    const small = ["a", "Z", "-", "9"];
    for (const a of small)
      for (const b of small)
        for (const c of small)
          for (const d of small) {
            check(a + b + c + d);
            for (const e of small) check(a + b + c + d + e);
          }
    assert.ok(count > 1300);
  });

  it("agrees with the regex model on seeded random strings", () => {
    // Deterministic LCG so a failure reproduces.
    let seed = 0x2f6e2b1;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pool = "azAZ09-_. \té\u0130\u212A\ud83d\ude00#$%"; // incl. surrogate pair
    for (let i = 0; i < 2000; i++) {
      const len = Math.floor(next() * 25);
      let s = "";
      for (let j = 0; j < len; j++) s += pool[Math.floor(next() * pool.length)];
      assert.equal(normalizeKey(s), regexModel(s), JSON.stringify(s));
    }
  });

  it("is idempotent and produces canonical output, per the verified contract", () => {
    let seed = 0x1d872b;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pool = "azAZ09-_. \té#";
    for (let i = 0; i < 500; i++) {
      const len = Math.floor(next() * 20);
      let s = "";
      for (let j = 0; j < len; j++) s += pool[Math.floor(next() * pool.length)];
      const once = normalizeKey(s);
      assert.match(once, /^[a-z0-9]*$/);
      assert.equal(normalizeKey(once), once, JSON.stringify(s));
    }
  });
});

describe("isPiiKey (differential)", () => {
  it("classifies exactly as the original single-set rule over all short keys", () => {
    // Every alphanumeric key of length <= 4 (the exact-match regime — the
    // longest exact entry is 21 chars, but new exact rules of this length are
    // where a shard edit would first disagree with the flat list).
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    const check = (s: string) => assert.equal(isPiiKey(s), isPiiKeyModel(s), JSON.stringify(s));
    for (const a of chars) {
      check(a);
      for (const b of chars)
        for (const c of chars) {
          check(a + b + c);
          for (const d of chars) check(a + b + c + d);
        }
    }
  });

  it("classifies every original flat-list entry as PII under any spelling", () => {
    for (const entry of PII_KEYS_MODEL) {
      assert.equal(isPiiKey(entry), true, entry);
      // Separator and case spellings of the same canonical entry must land on
      // the same rule — the spelling invariance the proof pins.
      for (const spelling of [
        entry.toUpperCase(),
        entry.replaceAll(/(.{4})/g, "$1-"),
        entry.replaceAll(/(.{5})/g, "$1_"),
        entry.slice(0, 1).toUpperCase() + entry.slice(1),
      ]) {
        assert.equal(isPiiKey(spelling), true, spelling);
      }
    }
  });
});

describe("isCredentialKey (differential)", () => {
  it("keeps every spelling of apiKey classified, exact or suffixed", () => {
    for (const spelling of [
      "apiKey",
      "API_KEY",
      "api-key",
      "api key",
      "APIKEY",
      "x-api-key",
      "proxy-api-key",
      "X-Api-Key",
      "apikey",
    ]) {
      assert.equal(isCredentialKey(spelling), true, spelling);
    }
    // ...but resource ids that merely contain it stay readable.
    assert.equal(isCredentialKey("apiKeyId"), false, "apiKeyId");
  });

  it("classifies the same under every separator spelling of each exact entry", () => {
    for (const entry of [
      "apikey",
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
      "signingkey",
      "token",
    ]) {
      for (const spelling of [
        entry,
        entry.toUpperCase(),
        entry.slice(0, 1).toUpperCase() + entry.slice(1),
      ]) {
        assert.equal(isCredentialKey(spelling), true, spelling);
      }
    }
  });
});

describe("NEVER_REDACTED_KEYS (differential)", () => {
  it("no spelling of any entry is ever classified sensitive", () => {
    for (const entry of NEVER_REDACTED_KEYS) {
      assert.equal(isNeverRedactedKey(entry), true, entry);
      for (const spelling of [
        entry.toLowerCase(),
        entry.toUpperCase(),
        entry.replaceAll(/([a-z])([A-Z])/g, "$1-$2"),
        entry.replaceAll(/([a-z])([A-Z])/g, "$1_$2"),
        entry.replaceAll(/([a-z])([A-Z])/g, "$1 $2"),
      ]) {
        assert.equal(isSensitiveKey(spelling), false, spelling);
        assert.equal(isCredentialKey(spelling), false, spelling);
        assert.equal(isPiiKey(spelling), false, spelling);
      }
    }
  });
});
