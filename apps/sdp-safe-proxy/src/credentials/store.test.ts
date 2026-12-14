import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { describe, it, type TestContext } from "node:test";
import {
  CREDENTIAL_SECRET_VERSION_STATES,
  type CredentialSecretVersionChange,
  type CredentialSecretVersionState,
  type CredentialSecretVersionTarget,
  credentialSecretVersionChange,
} from "@sdp/types/custody";
import { z } from "zod";
import {
  CREDENTIAL_ID,
  localFileStore,
  NO_DEADLINE,
  OTHER_CREDENTIAL_ID,
  STORE_LOCATION,
  storeAnswer,
  VERSION_1,
  VERSION_2,
  VERSION_3,
} from "@/test/helpers/credential-store";
import { fakeSecretManager, secretManagerStore } from "@/test/helpers/secret-manager";
import { hostProjectNumber } from "./secret-manager";
import type {
  CredentialStore,
  CredentialStoreFailure,
  CredentialVersion,
  CredentialVersionTarget,
} from "./store";

const signal = NO_DEADLINE;

interface Backend {
  store: CredentialStore;
  destroyedAs: CredentialSecretVersionState;
  leaveWithoutVersion(credentialId: string): Promise<void>;
  goDown(): Promise<void>;
}

const BACKENDS = {
  "local file": async (t) => {
    const { path, store } = await localFileStore(t);
    const fileSchema = z.object({ secrets: z.record(z.string(), z.json()) });
    return {
      store,
      destroyedAs: "destroyed",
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
    const { google, store } = secretManagerStore();
    return {
      store,
      destroyedAs: "destroy_scheduled",
      leaveWithoutVersion: async (credentialId) => google.leaveWithoutVersion(credentialId),
      goDown: async () => google.goDown(),
    };
  },
} as const satisfies Record<string, (t: TestContext) => Promise<Backend>>;

interface Step {
  to: CredentialVersionTarget;
  answer: CredentialVersion | CredentialStoreFailure;
  read: string;
}

const FIRST = '{"appId":"cust_app_r8m","appSecret":"first"}';
const SECOND = '{"appId":"cust_app_r8m","appSecret":"second"}';

for (const [backend, open] of Object.entries(BACKENDS)) {
  describe(`${backend} credential store`, () => {
    it("creates a credential's first version and reads it by the ref it answers", async (t) => {
      const { store } = await open(t);
      const ref = await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      assert.equal(ref, VERSION_1);
      assert.equal(await store.read(ref, signal), FIRST);
    });

    it("completes a create whose secret holds no version, and refuses one holding a version", async (t) => {
      const { store, leaveWithoutVersion } = await open(t);
      await leaveWithoutVersion(CREDENTIAL_ID);
      assert.equal(await store.create(CREDENTIAL_ID, "privy", FIRST, signal), VERSION_1);
      assert.equal(
        await storeAnswer(store.create(CREDENTIAL_ID, "privy", SECOND, signal)),
        "exists"
      );
      assert.equal(await store.read(VERSION_1, signal), FIRST);
    });

    it("reads the first version by its number, absent until it exists and unreadable once disabled or destroyed", async (t) => {
      const { store, leaveWithoutVersion } = await open(t);
      await leaveWithoutVersion(OTHER_CREDENTIAL_ID);
      const answers = [
        await store.readFirst(CREDENTIAL_ID, signal),
        await store.readFirst(OTHER_CREDENTIAL_ID, signal),
      ];
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      await store.addVersion(CREDENTIAL_ID, SECOND, signal);
      answers.push(await store.readFirst(CREDENTIAL_ID, signal));
      for (const to of ["disabled", "destroyed"] as const) {
        await store.changeVersionState(CREDENTIAL_ID, 1, to, signal);
        answers.push(await store.readFirst(CREDENTIAL_ID, signal));
      }
      assert.deepEqual(answers, [
        { kind: "absent" },
        { kind: "absent" },
        { kind: "readable", ref: VERSION_1, payload: FIRST },
        { kind: "unreadable", ref: VERSION_1 },
        { kind: "unreadable", ref: VERSION_1 },
      ]);
    });

    it("adds versions to a credential it holds and lists each with its state, oldest first", async (t) => {
      const { store } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      assert.equal(await store.addVersion(CREDENTIAL_ID, SECOND, signal), VERSION_2);
      assert.equal(await store.read(VERSION_2, signal), SECOND);
      assert.deepEqual(await store.listVersions(CREDENTIAL_ID, "all", signal), [
        { ref: VERSION_1, version: 1, state: "enabled" },
        { ref: VERSION_2, version: 2, state: "enabled" },
      ]);
      assert.equal(
        await storeAnswer(store.addVersion(OTHER_CREDENTIAL_ID, SECOND, signal)),
        "not_found"
      );
      assert.equal(
        await storeAnswer(store.listVersions(OTHER_CREDENTIAL_ID, "all", signal)),
        "not_found"
      );
    });

    it("lists every version when asked for all, and only the versions not destroyed when asked for live ones", async (t) => {
      const { store, destroyedAs } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      await store.addVersion(CREDENTIAL_ID, SECOND, signal);
      await store.addVersion(CREDENTIAL_ID, SECOND, signal);
      await store.changeVersionState(CREDENTIAL_ID, 1, "destroyed", signal);
      await store.changeVersionState(CREDENTIAL_ID, 2, "disabled", signal);
      assert.deepEqual(await store.listVersions(CREDENTIAL_ID, "all", signal), [
        { ref: VERSION_1, version: 1, state: destroyedAs },
        { ref: VERSION_2, version: 2, state: "disabled" },
        { ref: VERSION_3, version: 3, state: "enabled" },
      ]);
      assert.deepEqual(await store.listVersions(CREDENTIAL_ID, "live", signal), [
        { ref: VERSION_2, version: 2, state: "disabled" },
        { ref: VERSION_3, version: 3, state: "enabled" },
      ]);
      assert.equal(
        await storeAnswer(store.listVersions(OTHER_CREDENTIAL_ID, "live", signal)),
        "not_found"
      );
    });

    it("disables a version, destroys it, refuses to move it out of destroyed, and reads only an enabled one", async (t) => {
      const { store, destroyedAs } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      const version1 = (state: CredentialSecretVersionState) => ({
        ref: VERSION_1,
        version: 1,
        state,
      });
      const expected: Step[] = [
        { to: "disabled", answer: version1("disabled"), read: "not_found" },
        { to: "disabled", answer: version1("disabled"), read: "not_found" },
        { to: "destroyed", answer: version1(destroyedAs), read: "not_found" },
        { to: "disabled", answer: "version_destroyed", read: "not_found" },
        { to: "destroyed", answer: version1(destroyedAs), read: "not_found" },
      ];
      const steps: Step[] = [];
      for (const { to } of expected) {
        const answer = await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 1, to, signal));
        steps.push({ to, answer, read: await storeAnswer(store.read(VERSION_1, signal)) });
      }
      assert.deepEqual(steps, expected);
      assert.equal(
        await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 2, "disabled", signal)),
        "not_found"
      );
    });

    it("refuses a ref outside its project, prefix or exact-version form", async (t) => {
      const { store } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      const refs = [
        `projects/other-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/1`,
        `projects/sdp-test-project/secrets/other-prefix-${CREDENTIAL_ID}/versions/1`,
        `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/latest`,
        `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/01`,
        "projects/sdp-test-project/secrets/sdp-provider-credentials-cred_42/versions/1",
        `projects/sdp-test-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}`,
      ];
      const outcomes = await Promise.all(refs.map((ref) => storeAnswer(store.read(ref, signal))));
      assert.deepEqual(outcomes, Array(refs.length).fill("invalid_ref"));
    });

    it("names the credential and version of a ref it issued, and nothing for a ref from another project", async (t) => {
      const { store } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      const issued = await store.addVersion(CREDENTIAL_ID, SECOND, signal);
      const elsewhere = `projects/other-project/secrets/sdp-provider-credentials-${CREDENTIAL_ID}/versions/2`;
      assert.deepEqual(
        [store.versionOf(issued), store.versionOf(elsewhere)],
        [{ credentialId: CREDENTIAL_ID, version: 2 }, null]
      );
    });

    it("answers unavailable while its backing store cannot be reached", async (t) => {
      const { store, goDown } = await open(t);
      await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
      await goDown();
      assert.deepEqual(
        [
          await storeAnswer(store.read(VERSION_1, signal)),
          await storeAnswer(store.create(OTHER_CREDENTIAL_ID, "privy", FIRST, signal)),
        ],
        ["unavailable", "unavailable"]
      );
    });
  });
}

it("decides a disable again when a destroy lands first, and answers that the version is destroyed", async () => {
  const { google, store } = secretManagerStore();
  await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
  google.raceNextStateChange("DESTROYED");
  assert.deepEqual(
    [
      await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 1, "disabled", signal)),
      await store.listVersions(CREDENTIAL_ID, "all", signal),
    ],
    ["version_destroyed", [{ ref: VERSION_1, version: 1, state: "destroyed" }]]
  );
});

it("creates each credential secret in Secret Manager with a one-day destruction delay", async () => {
  const { google, store } = secretManagerStore();
  await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
  assert.equal(google.versionDestroyTtl(CREDENTIAL_ID), "86400s");
});

it("asks Secret Manager for no further change to a version scheduled for destruction", async () => {
  const { google, store } = secretManagerStore();
  await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
  await store.changeVersionState(CREDENTIAL_ID, 1, "destroyed", signal);
  assert.deepEqual(
    [
      await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 1, "destroyed", signal)),
      await storeAnswer(store.changeVersionState(CREDENTIAL_ID, 1, "disabled", signal)),
      google.stateChanges,
    ],
    [
      { ref: VERSION_1, version: 1, state: "destroy_scheduled" },
      "version_destroyed",
      [{ version: 1, action: "destroy" }],
    ]
  );
});

it("refuses a repeated create while the version listing has not caught up with the first version", async () => {
  const { google, store } = secretManagerStore();
  await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
  google.lagListing();
  assert.deepEqual(
    [
      await storeAnswer(store.create(CREDENTIAL_ID, "privy", SECOND, signal)),
      await storeAnswer(store.read(VERSION_2, signal)),
    ],
    ["exists", "not_found"]
  );
});

it("answers unavailable when Secret Manager accesses another version than the one asked for", async () => {
  const { google, store } = secretManagerStore();
  await store.create(CREDENTIAL_ID, "privy", FIRST, signal);
  google.answerAccessAs(2);
  assert.deepEqual(
    [
      await storeAnswer(store.readFirst(CREDENTIAL_ID, signal)),
      await storeAnswer(store.read(VERSION_1, signal)),
    ],
    ["unavailable", "unavailable"]
  );
});

describe("Secret Manager host project", () => {
  it("answers the number of the project Safe Proxy runs in", async () => {
    const { fetch } = fakeSecretManager(STORE_LOCATION);
    assert.equal(await hostProjectNumber(STORE_LOCATION.projectId, fetch), "481516234");
  });

  it("refuses at start-up a configured project that is not the one Safe Proxy runs in", async () => {
    const { fetch } = fakeSecretManager(STORE_LOCATION);
    await assert.rejects(hostProjectNumber("other-project", fetch), {
      message: "invalid settings: GCP_SECRET_MANAGER_PROJECT_ID is not this project",
    });
  });

  it("refuses a malformed project number", async () => {
    const google = fakeSecretManager(STORE_LOCATION);
    const fetch: typeof globalThis.fetch = async (input, init) =>
      String(input).endsWith("/project/numeric-project-id")
        ? new Response("not-a-number")
        : google.fetch(input, init);
    await assert.rejects(hostProjectNumber(STORE_LOCATION.projectId, fetch), {
      message: "metadata project number malformed",
    });
  });
});

const CHANGES = {
  enabled: { disabled: "apply", destroyed: "apply" },
  disabled: { disabled: "unchanged", destroyed: "apply" },
  destroy_scheduled: { disabled: "refused", destroyed: "unchanged" },
  destroyed: { disabled: "refused", destroyed: "unchanged" },
} as const satisfies Record<
  CredentialSecretVersionState,
  Record<CredentialSecretVersionTarget, CredentialSecretVersionChange>
>;

it("moves a version from enabled to disabled or destroyed, from disabled only to destroyed, and never out of destroyed or scheduled for it", () => {
  const decided = CREDENTIAL_SECRET_VERSION_STATES.map((from) => [
    from,
    {
      disabled: credentialSecretVersionChange(from, "disabled"),
      destroyed: credentialSecretVersionChange(from, "destroyed"),
    } satisfies Record<CredentialSecretVersionTarget, CredentialSecretVersionChange>,
  ]);
  assert.deepEqual(Object.fromEntries(decided), CHANGES);
});
