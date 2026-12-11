import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createLocalFileStore, prepareLocalFileStore } from "@/credentials/local-file";
import type { SecretLocation } from "@/credentials/ref";
import { CredentialStoreError, type CredentialStoreFailure } from "@/credentials/store";

export const STORE_LOCATION = {
  projectId: "sdp-test-project",
  secretPrefix: "sdp-provider-credentials",
} as const satisfies SecretLocation;

export const CREDENTIAL_ID = "pcred_3f6b9c2e-8a41-4d7e-b5c0-1e2d3f4a5b6c";
export const OTHER_CREDENTIAL_ID = "pcred_9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const SECRET = `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}`;
export const VERSION_1 = `${SECRET}/versions/1`;
export const VERSION_2 = `${SECRET}/versions/2`;
export const VERSION_3 = `${SECRET}/versions/3`;

const customerKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

export const CUSTOMER_PRIVY = { appId: "cust_app_r8m", appSecret: "cust-secret-r8m" } as const;
export const CUSTOMER_FIREBLOCKS = {
  apiKey: "cust-fireblocks-r8m",
  apiSecretPem: customerKeys.privateKey,
} as const;
export const CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM = customerKeys.publicKey;

/** For a store call whose request deadline is not what the test is about. */
export const NO_DEADLINE: AbortSignal = new AbortController().signal;

/** A real local file store in a directory removed after the test. */
export async function localFileStore(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "sdp-safe-proxy-credentials-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "credentials.json");
  await prepareLocalFileStore(path);
  return { path, store: createLocalFileStore({ path, location: STORE_LOCATION }) };
}

/** What a store operation answers: its result, or the store failure it refused with. */
export async function storeAnswer<T>(operation: Promise<T>): Promise<T | CredentialStoreFailure> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof CredentialStoreError) return error.failure;
    throw error;
  }
}
