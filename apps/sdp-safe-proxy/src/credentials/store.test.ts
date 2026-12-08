import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { describe, it, type TestContext } from "node:test";
import {
  CREDENTIAL_SECRET_VERSION_STATES,
  type CredentialSecretVersionChange,
  type CredentialSecretVersionState,
  credentialSecretVersionChange,
} from "@sdp/types/custody";
import { z } from "zod";
import {
  CREDENTIAL_ID,
  localFileStore,
  OTHER_CREDENTIAL_ID,
  STORE_LOCATION,
  storeAnswer,
  VERSION_1,
  VERSION_2,
} from "@/test/helpers/credential-store";
import { fakeSecretManager } from "@/test/helpers/secret-manager";
import { createSecretManagerStore } from "./secret-manager";
import type { CredentialStore, CredentialStoreFailure, CredentialVersion } from "./store";

interface Backend {
  store: CredentialStore;
  leaveWithoutVersion(credentialId: string): Promise<void>;
  goDown(): Promise<void>;
}

const BACKENDS = {
  "local file": async (t) => {
    const { path, store } = await localFileStore(t);
    const fileSchema = z.object({ secrets: z.record(z.string(), z.json()) });
    return {
      store,
      async leaveWithoutVersion(credentialId) {
        const file = fileSchema.parse(JSON.parse(await readFile(path, "utf8")));
        file.secrets[`${STORE_LOCATION.secretPrefix}-${credentialId}`] = {
          provider: "privy",
          versions: [],
        };
        await writeFile(path, JSON.stringify(file));
      },
      goDown: () => rm(path),
    };
  },
  "Secret Manager": async () => {
    const google = fakeSecretManager(STORE_LOCATION);
    const store = createSecretManagerStore({
      location: STORE_LOCATION,
      fetch: google.fetch,
      now: Date.now,
    });
    return {
      store,
      leaveWithoutVersion: async (credentialId) => google.leaveWithoutVersion(credentialId),
      goDown: async () => google.goDown(),
    };
  },
} as const satisfies Record<string, (t: TestContext) => Promise<Backend>>;

interface Step {
  to: CredentialSecretVersionState;
  answer: CredentialVersion | CredentialStoreFailure;
  read: string;
}

const FIRST = '{"appId":"cust_app_r8m","appSecret":"first"}';
const SECOND = '{"appId":"cust_app_r8m","appSecret":"second"}';

for (const [backend, open] of Object.entries(BACKENDS)) {
  describe(`${backend} credential store`, () => {
    it("creates a credential's first version and reads it by the ref it answers", async (t) => {
      const { store } = await open(t);
      const ref = await store.create(CREDENTIAL_ID, "privy", FIRST);
      assert.equal(ref, VERSION_1);
      assert.equal(await store.read(ref), FIRST);
    });

    it("completes a create whose secret holds no version, and refuses one holding a version", async (t) => {
      const { store, leaveWithoutVersion } = await open(t);
      await leaveWithoutVersion(CREDENTIAL_ID);
      assert.equal(await store.create(CREDENTIAL_ID, "privy", FIRST), VERSION_1);
      assert.equal(await storeAnswer(store.create(CREDENTIAL_ID, "privy", SECOND)), "exists");
      assert.equal(await store.read(VERSION_1), FIRST);
    });

    it("adds versions to a credential it holds and lists each with its state", async (t) => {
      const { store } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST);
      assert.equal(await store.addVersion(CREDENTIAL_ID, SECOND), VERSION_2);
      assert.equal(await store.read(VERSION_2), SECOND);
      const listed = await store.listVersions(CREDENTIAL_ID);
      assert.deepEqual(
        listed.sort((a, b) => a.version - b.version),
        [
          { ref: VERSION_1, version: 1, state: "enabled" },
          { ref: VERSION_2, version: 2, state: "enabled" },
        ]
      );
      assert.equal(await storeAnswer(store.addVersion(OTHER_CREDENTIAL_ID, SECOND)), "not_found");
      assert.equal(await storeAnswer(store.listVersions(OTHER_CREDENTIAL_ID)), "not_found");
    });

    it("moves a version only along the shared transitions and reads only an enabled one", async (t) => {
      const { store } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST);
      const version1 = (state: CredentialSecretVersionState) => ({
        ref: VERSION_1,
        version: 1,
        state,
      });
      const expected: Step[] = [
        { to: "disabled", answer: version1("disabled"), read: "not_found" },
        { to: "enabled", answer: "transition_refused", read: "not_found" },
        { to: "destroyed", answer: version1("destroyed"), read: "not_found" },
        { to: "disabled", answer: "transition_refused", read: "not_found" },
        { to: "destroyed", answer: version1("destroyed"), read: "not_found" },
      ];
      const steps: Step[] = [];
      for (const { to } of expected) {
        const answer = await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 1, to));
        steps.push({ to, answer, read: await storeAnswer(store.read(VERSION_1)) });
      }
      assert.deepEqual(steps, expected);
      assert.equal(
        await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 2, "disabled")),
        "not_found"
      );
    });

    it("refuses a ref outside its project, prefix or exact-version form", async (t) => {
      const { store } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST);
      const refs = [
        `projects/other-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/1`,
        `projects/sdp-test-project/secrets/other-prefix-${CREDENTIAL_ID}/versions/1`,
        `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/latest`,
        `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/01`,
        "projects/sdp-test-project/secrets/sdp-provider-credentials-cred_42/versions/1",
        `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}`,
      ];
      const outcomes = await Promise.all(refs.map((ref) => storeAnswer(store.read(ref))));
      assert.deepEqual(outcomes, Array(refs.length).fill("invalid_ref"));
    });

    it("answers unavailable while its backing store cannot be reached", async (t) => {
      const { store, goDown } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST);
      await goDown();
      assert.deepEqual(
        [
          await storeAnswer(store.read(VERSION_1)),
          await storeAnswer(store.create(OTHER_CREDENTIAL_ID, "privy", FIRST)),
        ],
        ["unavailable", "unavailable"]
      );
    });
  });
}

it("moves a version from enabled to disabled or destroyed, from disabled only to destroyed, and never out of destroyed", () => {
  assert.deepEqual([...CREDENTIAL_SECRET_VERSION_STATES].sort(), [
    "destroyed",
    "disabled",
    "enabled",
  ]);
  const table: [
    CredentialSecretVersionState,
    CredentialSecretVersionState,
    CredentialSecretVersionChange,
  ][] = [
    ["enabled", "enabled", "unchanged"],
    ["enabled", "disabled", "apply"],
    ["enabled", "destroyed", "apply"],
    ["disabled", "enabled", "refused"],
    ["disabled", "disabled", "unchanged"],
    ["disabled", "destroyed", "apply"],
    ["destroyed", "enabled", "refused"],
    ["destroyed", "disabled", "refused"],
    ["destroyed", "destroyed", "unchanged"],
  ];
  assert.deepEqual(
    table.map(([from, to]) => [from, to, credentialSecretVersionChange(from, to)]),
    table
  );
});
