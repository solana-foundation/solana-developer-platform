import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { it, type TestContext } from "node:test";
import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import { z } from "zod";
import {
  CREDENTIAL_ID,
  CUSTOMER_FIREBLOCKS,
  CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM,
  CUSTOMER_PRIVY,
  localFileStore,
  NO_DEADLINE,
  OTHER_CREDENTIAL_ID,
  storeAnswer,
  VERSION_1,
  VERSION_2,
  VERSION_3,
} from "@/test/helpers/credential-store";
import { createForwardApp, type ForwardRequest } from "@/test/helpers/forward-app";
import { offerOnlyManaged } from "@/test/helpers/release-channels";
import { secretManagerStore } from "@/test/helpers/secret-manager";
import type { CredentialStore } from "./store";

const CREDENTIAL = `/credentials/${CREDENTIAL_ID}`;
const PRIVY_WRITE = { provider: "privy", payload: CUSTOMER_PRIVY };
const FIREBLOCKS_WRITE = { provider: "fireblocks", payload: CUSTOMER_FIREBLOCKS };
const KEY_ONLY = JSON.stringify({ apiSecretPem: CUSTOMER_FIREBLOCKS.apiSecretPem });
const joinWrite = (secretRef: string) => ({
  provider: "fireblocks",
  secretRef,
  payload: { apiKey: CUSTOMER_FIREBLOCKS.apiKey },
});

const PEM = {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
} as const;
const rsaPem = (bits: number) =>
  generateKeyPairSync("rsa", { modulusLength: bits, ...PEM }).privateKey;
const EC_PEM = generateKeyPairSync("ec", { namedCurve: "P-256", ...PEM }).privateKey;

async function credentialsApp(t: TestContext, releaseChannel?: SdpReleaseChannel) {
  return appOver(t, (await localFileStore(t)).store, releaseChannel);
}

function appOver(t: TestContext, store: CredentialStore, releaseChannel?: SdpReleaseChannel) {
  const app = createForwardApp(t, { releaseChannel, credentialStore: store });
  const request = async (path: string, init: ForwardRequest) => {
    const response = await app.send(path, init);
    return { status: response.status, body: z.json().parse(await response.json()) };
  };
  const post = (path: string, body: Record<string, unknown>, token?: "cron") =>
    request(path, { method: "POST", body: JSON.stringify(body), token });
  const get = (path: string, token?: "cron") => request(path, { token });
  const postText = (path: string, body: string) => request(path, { method: "POST", body });
  return { store, post, postText, get, logged: app.logged };
}

const error = (name: string) => ({ error: `sdp_safe_proxy_${name}` });

it("admits the cron caller only to listing and destroying versions", async (t) => {
  const { store, post, get } = await credentialsApp(t);
  await store.create(CREDENTIAL_ID, "privy", JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  const refused = { status: 403, body: error("caller_not_allowed") };

  assert.deepEqual(
    [
      await post(CREDENTIAL, PRIVY_WRITE, "cron"),
      await post(`${CREDENTIAL}/versions`, PRIVY_WRITE, "cron"),
      await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" }, "cron"),
      await post(`${CREDENTIAL}/versions/1/disable`, {}, "cron"),
      await get(`${CREDENTIAL}/versions`, "cron"),
      await post(`${CREDENTIAL}/versions/1/destroy`, {}, "cron"),
    ],
    [
      refused,
      refused,
      refused,
      refused,
      { status: 200, body: { versions: [{ ref: VERSION_1, state: "enabled" }] } },
      { status: 200, body: { ref: VERSION_1, state: "destroyed" } },
    ]
  );
  assert.equal((await store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)).length, 1);
});

it("refuses a write that is not exactly its provider's authentication, and stores nothing", async (t) => {
  const { store, post, postText } = await credentialsApp(t);
  const fireblocks = (apiSecretPem: string) => ({
    provider: "fireblocks",
    payload: { ...CUSTOMER_FIREBLOCKS, apiSecretPem },
  });
  const writes = [
    [CREDENTIAL, { provider: "coinbase_cdp", payload: CUSTOMER_PRIVY }, "invalid_request"],
    [CREDENTIAL, { provider: "privy", payload: { appId: "cust_app_r8m" } }, "invalid_request"],
    [
      CREDENTIAL,
      { ...PRIVY_WRITE, payload: { ...CUSTOMER_PRIVY, env: "devnet" } },
      "invalid_request",
    ],
    [CREDENTIAL, { ...PRIVY_WRITE, label: "treasury" }, "invalid_request"],
    [CREDENTIAL, fireblocks(rsaPem(1024)), "credential_payload_invalid"],
    [CREDENTIAL, fireblocks(EC_PEM), "credential_payload_invalid"],
    [CREDENTIAL, fireblocks("-----BEGIN PRIVATE KEY-----\nAAAA\n"), "credential_payload_invalid"],
    [`${CREDENTIAL}/versions`, fireblocks(rsaPem(1024)), "credential_payload_invalid"],
    [`${CREDENTIAL}/generate`, { provider: "privy" }, "invalid_request"],
  ] as const;

  for (const [path, body, refusal] of writes) {
    assert.deepEqual(await post(path, body), { status: 400, body: error(refusal) }, refusal);
  }
  assert.deepEqual(await postText(CREDENTIAL, '{"provider":"privy"'), {
    status: 400,
    body: error("invalid_request"),
  });
  assert.equal(
    await storeAnswer(store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)),
    "not_found"
  );
});

it("stores a Privy or Fireblocks credential as its first version, and refuses a second create", async (t) => {
  const { store, post } = await credentialsApp(t);
  const other = `/credentials/${OTHER_CREDENTIAL_ID}`;
  const otherRef = `projects/sdp-test-project/secrets/sdp-provider-credentials-${OTHER_CREDENTIAL_ID}/versions/1`;

  assert.deepEqual(
    [
      await post(CREDENTIAL, PRIVY_WRITE),
      await post(other, FIREBLOCKS_WRITE),
      await post(CREDENTIAL, { ...PRIVY_WRITE, payload: { appId: "a", appSecret: "b" } }),
    ],
    [
      { status: 201, body: { ref: VERSION_1 } },
      { status: 201, body: { ref: otherRef } },
      { status: 409, body: error("credential_exists") },
    ]
  );
  assert.deepEqual(JSON.parse(await store.read(VERSION_1, NO_DEADLINE)), CUSTOMER_PRIVY);
  assert.deepEqual(JSON.parse(await store.read(otherRef, NO_DEADLINE)), CUSTOMER_FIREBLOCKS);
});

it("adds, lists, disables and destroys versions by their refs, and answers a credential it does not hold apart from an unknown path", async (t) => {
  const { store, post, get } = await credentialsApp(t);
  await store.create(CREDENTIAL_ID, "privy", JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  const second = { appId: "cust_app_r8m", appSecret: "rotated-r8m" };

  assert.deepEqual(
    [
      await post(`${CREDENTIAL}/versions`, { provider: "privy", payload: second }),
      await post(`${CREDENTIAL}/versions/1/disable`, {}),
      await get(`${CREDENTIAL}/versions`),
      await post(`${CREDENTIAL}/versions/1/destroy`, {}),
      await post(`${CREDENTIAL}/versions/1/disable`, {}),
      await post(`${CREDENTIAL}/versions/latest/disable`, {}),
      await post(`/credentials/${OTHER_CREDENTIAL_ID}/versions`, PRIVY_WRITE),
      await get(`/credentials/${OTHER_CREDENTIAL_ID}/versions`),
    ],
    [
      { status: 201, body: { ref: VERSION_2 } },
      { status: 200, body: { ref: VERSION_1, state: "disabled" } },
      {
        status: 200,
        body: {
          versions: [
            { ref: VERSION_1, state: "disabled" },
            { ref: VERSION_2, state: "enabled" },
          ],
        },
      },
      { status: 200, body: { ref: VERSION_1, state: "destroyed" } },
      { status: 409, body: error("credential_version_destroyed") },
      { status: 404, body: error("not_found") },
      { status: 404, body: error("credential_not_found") },
      { status: 404, body: error("credential_not_found") },
    ]
  );
  assert.deepEqual(JSON.parse(await store.read(VERSION_2, NO_DEADLINE)), second);
});

it("lists only the versions not destroyed when asked for live ones, and refuses any other listing query", async (t) => {
  const { store, get } = await credentialsApp(t);
  await store.create(CREDENTIAL_ID, "privy", JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  await store.addVersion(CREDENTIAL_ID, JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  await store.addVersion(CREDENTIAL_ID, JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  await store.changeVersionState(CREDENTIAL_ID, 1, "destroyed", NO_DEADLINE);
  await store.changeVersionState(CREDENTIAL_ID, 2, "disabled", NO_DEADLINE);

  assert.deepEqual(
    [
      await get(`${CREDENTIAL}/versions?live=true`, "cron"),
      await get(`${CREDENTIAL}/versions?live=false`),
      await get(`${CREDENTIAL}/versions?state=enabled`),
    ],
    [
      {
        status: 200,
        body: {
          versions: [
            { ref: VERSION_2, state: "disabled" },
            { ref: VERSION_3, state: "enabled" },
          ],
        },
      },
      { status: 400, body: error("invalid_request") },
      { status: 400, body: error("invalid_request") },
    ]
  );
});

function derElement(bytes: Buffer, at: number) {
  const first = bytes[at + 1];
  const lengthBytes = first & 0x80 ? first & 0x7f : 0;
  const length = lengthBytes === 0 ? first : bytes.readUIntBE(at + 2, lengthBytes);
  const start = at + 2 + lengthBytes;
  return {
    element: bytes.subarray(at, start + length),
    content: bytes.subarray(start, start + length),
  };
}

function derChildren(element: Buffer): Buffer[] {
  const { content } = derElement(element, 0);
  const children: Buffer[] = [];
  for (let at = 0; at < content.length; ) {
    const { element: child } = derElement(content, at);
    children.push(child);
    at += child.length;
  }
  return children;
}

function csrParts(csrPem: string) {
  const csr = Buffer.from(csrPem.replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
  const [info, , signature] = derChildren(csr);
  const [, subject, publicKeyInfo] = derChildren(info);
  return { info, signature, subject, publicKeyInfo };
}

const generated = z.strictObject({ ref: z.string(), csrPem: z.string() });

it("issues a CSR for a 4096-bit key it keeps as the first version, and answers a repeat with the same ref and CSR while the version listing lags", async (t) => {
  const { google, store } = secretManagerStore();
  const { post } = appOver(t, store);
  const issued = await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" });
  assert.equal(issued.status, 201);
  const { ref, csrPem } = generated.parse(issued.body);
  assert.equal(ref, VERSION_1);

  const { info, signature, subject, publicKeyInfo } = csrParts(csrPem);
  const publicKey = createPublicKey({ key: publicKeyInfo, format: "der", type: "spki" });
  assert.ok(verify("sha256", info, publicKey, derElement(signature, 0).content.subarray(1)));
  assert.deepEqual(publicKey.asymmetricKeyDetails, {
    modulusLength: 4096,
    publicExponent: 65537n,
  });
  assert.ok(subject.includes(`SDP Fireblocks ${CREDENTIAL_ID}`));

  const stored = z
    .strictObject({ apiSecretPem: z.string() })
    .parse(JSON.parse(await store.read(ref, NO_DEADLINE)));
  const storedPublicKey = createPublicKey(stored.apiSecretPem).export({
    type: "spki",
    format: "der",
  });
  assert.ok(storedPublicKey.equals(publicKeyInfo), "the CSR names the stored key");
  google.lagListing();
  assert.deepEqual(await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" }), issued);
  assert.equal(await storeAnswer(store.read(VERSION_2, NO_DEADLINE)), "not_found");
});

it("answers generate with version 1's ref and the CSR of version 1's key when its own key lands as a later version", async (t) => {
  const { store: files } = await localFileStore(t);
  const { store, post } = appOver(t, {
    ...files,
    async create(credentialId, provider, payload, signal) {
      await files.create(credentialId, provider, KEY_ONLY, signal);
      return files.addVersion(credentialId, payload, signal);
    },
  });
  const issued = await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" });
  const { ref, csrPem } = generated.parse(issued.body);

  assert.deepEqual([issued.status, ref], [201, VERSION_1]);
  const versionOneKey = createPublicKey(CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM).export({
    type: "spki",
    format: "der",
  });
  assert.ok(csrParts(csrPem).publicKeyInfo.equals(versionOneKey), "the CSR names version 1's key");
  assert.equal((await store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)).length, 2);
});

it("answers generate with the key an overlapping repeat stored while its own key was generated", async (t) => {
  const { store: files } = await localFileStore(t);
  const { store, post } = appOver(t, {
    ...files,
    async create(credentialId, provider, payload, signal) {
      await files.create(credentialId, provider, KEY_ONLY, signal);
      return files.create(credentialId, provider, payload, signal);
    },
  });
  const issued = await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" });
  const { ref, csrPem } = generated.parse(issued.body);

  assert.deepEqual([issued.status, ref], [201, VERSION_1]);
  const storedKey = createPublicKey(CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM).export({
    type: "spki",
    format: "der",
  });
  assert.ok(csrParts(csrPem).publicKeyInfo.equals(storedKey), "the CSR names the stored key");
  assert.equal((await store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)).length, 1);
});

it("answers 500 when version 1 is still absent after generate's create succeeds", async (t) => {
  const { store: files } = await localFileStore(t);
  const { post } = appOver(t, { ...files, readFirst: async () => ({ kind: "absent" }) });
  assert.deepEqual(await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" }), {
    status: 500,
    body: error("internal"),
  });
});

it("refuses to generate for a credential holding a whole credential or a first version no longer enabled", async (t) => {
  const { store, post } = await credentialsApp(t);
  await store.create(CREDENTIAL_ID, "fireblocks", JSON.stringify(CUSTOMER_FIREBLOCKS), NO_DEADLINE);
  await store.create(OTHER_CREDENTIAL_ID, "fireblocks", KEY_ONLY, NO_DEADLINE);
  await store.changeVersionState(OTHER_CREDENTIAL_ID, 1, "disabled", NO_DEADLINE);

  assert.deepEqual(
    [
      await post(`${CREDENTIAL}/generate`, { provider: "fireblocks" }),
      await post(`/credentials/${OTHER_CREDENTIAL_ID}/generate`, { provider: "fireblocks" }),
    ],
    Array(2).fill({ status: 409, body: error("credential_exists") })
  );
  assert.equal((await store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)).length, 1);
  assert.equal((await store.listVersions(OTHER_CREDENTIAL_ID, "all", NO_DEADLINE)).length, 1);
});

it("joins the customer's API key to a generated key in a new version, and leaves the key-only version enabled", async (t) => {
  const { store, post, get } = await credentialsApp(t);
  await store.create(CREDENTIAL_ID, "fireblocks", KEY_ONLY, NO_DEADLINE);

  assert.deepEqual(
    [
      await post(`${CREDENTIAL}/versions`, joinWrite(VERSION_1)),
      await get(`${CREDENTIAL}/versions`),
    ],
    [
      { status: 201, body: { ref: VERSION_2 } },
      {
        status: 200,
        body: {
          versions: [
            { ref: VERSION_1, state: "enabled" },
            { ref: VERSION_2, state: "enabled" },
          ],
        },
      },
    ]
  );
  // The credential customer-credentials.test.ts signs forwarded Fireblocks calls with.
  assert.deepEqual(JSON.parse(await store.read(VERSION_2, NO_DEADLINE)), CUSTOMER_FIREBLOCKS);
});

it("joins an API key only to an enabled key-only first version of the same credential, and stores nothing otherwise", async (t) => {
  const { store, post } = await credentialsApp(t);
  await store.create(CREDENTIAL_ID, "fireblocks", KEY_ONLY, NO_DEADLINE);
  await store.addVersion(CREDENTIAL_ID, KEY_ONLY, NO_DEADLINE);
  const other = `/credentials/${OTHER_CREDENTIAL_ID}/versions`;
  const otherRef = await store.create(
    OTHER_CREDENTIAL_ID,
    "fireblocks",
    JSON.stringify(CUSTOMER_FIREBLOCKS),
    NO_DEADLINE
  );
  const join = (secretRef: string) => post(`${CREDENTIAL}/versions`, joinWrite(secretRef));

  const answers = [
    await join(otherRef),
    await join(VERSION_2),
    await post(other, joinWrite(otherRef)),
  ];
  await store.changeVersionState(CREDENTIAL_ID, 1, "disabled", NO_DEADLINE);
  answers.push(await join(VERSION_1));
  assert.deepEqual(answers, [
    { status: 404, body: error("credential_not_found") },
    { status: 404, body: error("credential_not_found") },
    { status: 400, body: error("credential_payload_invalid") },
    { status: 404, body: error("credential_not_found") },
  ]);
  assert.equal((await store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)).length, 2);
  assert.equal((await store.listVersions(OTHER_CREDENTIAL_ID, "all", NO_DEADLINE)).length, 1);
});

it("stores only credentials of providers whose customer credentials are in the release channel", async (t) => {
  const { store, post } = await credentialsApp(t, offerOnlyManaged(t, "privy"));
  assert.deepEqual(await post(CREDENTIAL, PRIVY_WRITE), {
    status: 403,
    body: error("provider_not_in_release_channel"),
  });
  assert.equal(
    await storeAnswer(store.listVersions(CREDENTIAL_ID, "all", NO_DEADLINE)),
    "not_found"
  );
});

it("logs a credential call by its endpoint pattern, credential id, version and outcome with no custody mode, never its payload", async (t) => {
  const { store, post, logged } = await credentialsApp(t);
  const otherKey = await store.create(OTHER_CREDENTIAL_ID, "fireblocks", KEY_ONLY, NO_DEADLINE);
  const other = `/credentials/${OTHER_CREDENTIAL_ID}`;
  await post(CREDENTIAL, PRIVY_WRITE);
  await post(other, FIREBLOCKS_WRITE);
  await post(`${other}/versions`, joinWrite(otherKey));
  await post(`${other}/versions/2/disable`, {});

  // The mock parses every line strictly, so these are all the fields that could carry a value.
  const fields = logged.map((line) => [
    line.level,
    line.caller,
    line.provider,
    line.endpoint,
    line.custody_mode,
    line.resource,
    line.credential_id,
    line.credential_version,
    line.error,
    line.store_cause,
    line.status,
  ]);
  const create = "POST /credentials/{credentialId}";
  const [versions, disable] = [`${create}/versions`, `${create}/versions/{n}/disable`];
  const [id, otherId] = [CREDENTIAL_ID, OTHER_CREDENTIAL_ID];
  const exists = "sdp_safe_proxy_credential_exists";
  assert.deepEqual(fields, [
    ["info", "api", "privy", create, null, null, id, null, null, null, 201],
    ["warn", "api", "fireblocks", create, null, null, otherId, null, exists, null, 409],
    ["info", "api", "fireblocks", versions, null, null, otherId, null, null, null, 201],
    ["info", "api", null, disable, null, null, otherId, 2, null, null, 200],
  ]);
});
