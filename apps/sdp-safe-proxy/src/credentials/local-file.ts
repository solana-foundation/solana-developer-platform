import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type CredentialSecretVersionState,
  credentialSecretVersionChange,
} from "@sdp/types/custody";
import { z } from "zod";
import { providerSchema } from "@/endpoints/match";
import { parseVersionRef, type SecretLocation, secretId, versionName } from "./ref";
import { type CredentialStore, CredentialStoreError, type CredentialVersion } from "./store";

// A developer's machine only: plaintext credentials in one owner-only file per worktree.
// Never bundled into the deployed image (scripts/build-node.mjs refuses it).

const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

const storedVersionSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("enabled"), payload: z.string() }),
  z.strictObject({ state: z.literal("disabled"), payload: z.string() }),
  z.strictObject({ state: z.literal("destroyed") }),
]);
type StoredVersion = z.infer<typeof storedVersionSchema>;

const fileSchema = z.strictObject({
  secrets: z.record(
    z.string(),
    z.strictObject({ provider: providerSchema, versions: z.array(storedVersionSchema) })
  ),
});
type StoreFile = z.infer<typeof fileSchema>;

function withState(stored: StoredVersion, to: CredentialSecretVersionState): StoredVersion {
  switch (to) {
    case "destroyed":
      return { state: "destroyed" };
    case "enabled":
    case "disabled":
      if (stored.state === "destroyed") throw new CredentialStoreError("transition_refused");
      return { state: to, payload: stored.payload };
    default: {
      const unreachable: never = to;
      return unreachable;
    }
  }
}

/** Creates the file, owner-only, when this worktree has none yet. */
export async function prepareLocalFileStore(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: DIRECTORY_MODE });
  const empty: StoreFile = { secrets: {} };
  try {
    await writeFile(path, JSON.stringify(empty), { mode: FILE_MODE, flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  await chmod(path, FILE_MODE);
}

export function createLocalFileStore(options: {
  path: string;
  location: SecretLocation;
}): CredentialStore {
  const { path, location } = options;
  // One operation at a time, so a read-modify-write never loses a concurrent one.
  let queue: Promise<unknown> = Promise.resolve();

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = queue.then(operation);
    // The caller receives the failure through `run`; the queue only waits for it to settle.
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function load(): Promise<StoreFile> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      throw new CredentialStoreError("unavailable");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new CredentialStoreError("unavailable");
    }
    const parsed = fileSchema.safeParse(json);
    if (!parsed.success) throw new CredentialStoreError("unavailable");
    return parsed.data;
  }

  async function save(file: StoreFile): Promise<void> {
    const staged = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(staged, JSON.stringify(file, null, 2), { mode: FILE_MODE });
      await rename(staged, path);
    } catch {
      throw new CredentialStoreError("unavailable");
    }
  }

  function ref(credentialId: string, version: number): string {
    return versionName(location, { credentialId, version });
  }

  return {
    create(credentialId, provider, payload) {
      return exclusive(async () => {
        const file = await load();
        const id = secretId(location, credentialId);
        // Retry contract, as in Secret Manager: a secret with no version is completed.
        const existing = file.secrets[id];
        if (existing !== undefined && existing.versions.length > 0) {
          throw new CredentialStoreError("exists");
        }
        file.secrets[id] = { provider, versions: [{ state: "enabled", payload }] };
        await save(file);
        return ref(credentialId, 1);
      });
    },

    addVersion(credentialId, payload) {
      return exclusive(async () => {
        const file = await load();
        const secret = file.secrets[secretId(location, credentialId)];
        if (secret === undefined) throw new CredentialStoreError("not_found");
        secret.versions.push({ state: "enabled", payload });
        await save(file);
        return ref(credentialId, secret.versions.length);
      });
    },

    listVersions(credentialId) {
      return exclusive(async () => {
        const secret = (await load()).secrets[secretId(location, credentialId)];
        if (secret === undefined) throw new CredentialStoreError("not_found");
        return secret.versions.map(
          (version, index): CredentialVersion => ({
            ref: ref(credentialId, index + 1),
            version: index + 1,
            state: version.state,
          })
        );
      });
    },

    read(versionRef) {
      return exclusive(async () => {
        const id = parseVersionRef(versionRef, location, [location.projectId]);
        if (id === null) throw new CredentialStoreError("invalid_ref");
        const secret = (await load()).secrets[secretId(location, id.credentialId)];
        const version = secret?.versions[id.version - 1];
        if (version === undefined) throw new CredentialStoreError("not_found");
        switch (version.state) {
          case "enabled":
            return version.payload;
          case "disabled":
          case "destroyed":
            throw new CredentialStoreError("not_found");
          default: {
            const unreachable: never = version;
            return unreachable;
          }
        }
      });
    },

    changeVersionState(credentialId, version, to) {
      return exclusive(async () => {
        const file = await load();
        const secret = file.secrets[secretId(location, credentialId)];
        const stored = secret?.versions[version - 1];
        if (secret === undefined || stored === undefined) {
          throw new CredentialStoreError("not_found");
        }
        const change = credentialSecretVersionChange(stored.state, to);
        switch (change) {
          case "unchanged":
            return { ref: ref(credentialId, version), version, state: stored.state };
          case "refused":
            throw new CredentialStoreError("transition_refused");
          case "apply":
            secret.versions[version - 1] = withState(stored, to);
            await save(file);
            return { ref: ref(credentialId, version), version, state: to };
          default: {
            const unreachable: never = change;
            return unreachable;
          }
        }
      });
    },
  };
}
