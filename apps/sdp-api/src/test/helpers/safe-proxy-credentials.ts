import { vi } from "vitest";
import {
  CredentialSecretStoreError,
  credentialSecretLocation,
} from "@/services/credential-secret-store";
import * as safeProxyCredentials from "@/services/custody/safe-proxy-credentials";
import { required } from "@/test/helpers/required";
import type { Env } from "@/types/env";

type StoredVersion =
  | { kind: "privy"; appId: string; appSecret: string }
  | { kind: "fireblocks_key" }
  | { kind: "fireblocks_joined"; keyVersionRef: string; apiKey: string };

interface HeldVersion {
  stored: StoredVersion;
  destroyed: boolean;
}

export type SafeProxyCredentialWrite =
  | { operation: "create" | "add"; ref: string; appId: string; appSecret: string }
  | { operation: "generate"; ref: string; csrPem: string }
  | { operation: "join"; ref: string; keyVersionRef: string; apiKey: string };

const VERSION_REF = /^(.+)\/versions\/([1-9][0-9]*)$/;

function refused(message: string, code: CredentialSecretStoreError["code"]) {
  return new CredentialSecretStoreError(message, code);
}

function heldSecret(env: Env, secretRef: string): string {
  const { projectId, secretPrefix } = credentialSecretLocation(env);
  if (!secretRef.startsWith(`projects/${projectId}/secrets/${secretPrefix}-`)) {
    throw refused("Credential secret ref is outside this deployment", "INVALID_SECRET_REF");
  }
  return secretRef;
}

function versionOf(env: Env, versionRef: string) {
  const match = VERSION_REF.exec(versionRef);
  if (!match) throw refused("Credential version ref names no version", "INVALID_SECRET_REF");
  return { secretRef: heldSecret(env, required(match[1])), index: Number(match[2]) - 1 };
}

export function stubbedCsrPem(secretRef: string): string {
  const body = Buffer.from(secretRef).toString("base64");
  return `-----BEGIN CERTIFICATE REQUEST-----\n${body}\n-----END CERTIFICATE REQUEST-----\n`;
}

export function stubSafeProxyCredentials() {
  const secrets = new Map<string, HeldVersion[]>();
  const writes: SafeProxyCredentialWrite[] = [];
  const destroyed: string[] = [];

  function append(secretRef: string, stored: StoredVersion): string {
    const versions = required(secrets.get(secretRef));
    versions.push({ stored, destroyed: false });
    return `${secretRef}/versions/${versions.length}`;
  }

  function held(env: Env, secretRef: string): HeldVersion[] {
    const versions = secrets.get(heldSecret(env, secretRef));
    if (versions === undefined) throw refused("Safe Proxy holds no such secret", "MISSING_SECRET");
    return versions;
  }

  function liveRefs(secretRef: string): string[] {
    const versions = secrets.get(secretRef);
    if (versions === undefined) return [];
    return versions.flatMap((version, index) =>
      version.destroyed ? [] : [`${secretRef}/versions/${index + 1}`]
    );
  }

  const spies = {
    create: vi
      .spyOn(safeProxyCredentials, "createCredential")
      .mockImplementation(async (env, secretRef, write) => {
        const existing = secrets.get(heldSecret(env, secretRef));
        if (existing !== undefined && existing.length > 0) {
          throw refused("Safe Proxy already holds this credential (409)", "SECRET_EXISTS");
        }
        secrets.set(secretRef, []);
        const ref = append(secretRef, { kind: "privy", ...write.payload });
        writes.push({ operation: "create", ref, ...write.payload });
        return ref;
      }),
    add: vi
      .spyOn(safeProxyCredentials, "addCredentialVersion")
      .mockImplementation(async (env, secretRef, write) => {
        held(env, secretRef);
        const ref = append(secretRef, { kind: "privy", ...write.payload });
        writes.push({ operation: "add", ref, ...write.payload });
        return ref;
      }),
    generate: vi
      .spyOn(safeProxyCredentials, "generateFireblocksKey")
      .mockImplementation(async (env, secretRef) => {
        const existing = secrets.get(heldSecret(env, secretRef));
        const csrPem = stubbedCsrPem(secretRef);
        if (existing !== undefined && existing.length > 0) {
          const [first] = existing;
          if (
            existing.length === 1 &&
            first?.stored.kind === "fireblocks_key" &&
            !first.destroyed
          ) {
            return { ref: `${secretRef}/versions/1`, csrPem };
          }
          throw refused("Safe Proxy already holds this credential (409)", "SECRET_EXISTS");
        }
        secrets.set(secretRef, []);
        const ref = append(secretRef, { kind: "fireblocks_key" });
        writes.push({ operation: "generate", ref, csrPem });
        return { ref, csrPem };
      }),
    join: vi
      .spyOn(safeProxyCredentials, "joinFireblocksApiKey")
      .mockImplementation(async (env, secretRef, keyVersionRef, apiKey) => {
        const key = versionOf(env, keyVersionRef);
        const keyVersion = held(env, secretRef)[key.index];
        if (
          key.secretRef !== secretRef ||
          keyVersion === undefined ||
          keyVersion.destroyed ||
          keyVersion.stored.kind !== "fireblocks_key"
        ) {
          throw refused("Safe Proxy holds no such key version", "MISSING_SECRET");
        }
        const ref = append(secretRef, { kind: "fireblocks_joined", keyVersionRef, apiKey });
        writes.push({ operation: "join", ref, keyVersionRef, apiKey });
        return ref;
      }),
    list: vi
      .spyOn(safeProxyCredentials, "listCredentialVersions")
      .mockImplementation(async (env, secretRef) =>
        liveRefs(heldSecret(env, secretRef)).map((ref) => ({ ref, state: "enabled" as const }))
      ),
    destroy: vi
      .spyOn(safeProxyCredentials, "destroyCredentialVersion")
      .mockImplementation(async (env, versionRef) => {
        const { secretRef, index } = versionOf(env, versionRef);
        const version = held(env, secretRef)[index];
        if (version === undefined) {
          throw refused("Safe Proxy holds no such version", "MISSING_SECRET");
        }
        version.destroyed = true;
        destroyed.push(versionRef);
      }),
  };

  return {
    writes,
    destroyed,
    spies,
    liveVersions: liveRefs,
    seedVersion(secretRef: string): string {
      if (!secrets.has(secretRef)) secrets.set(secretRef, []);
      return append(secretRef, { kind: "privy", appId: "seeded-app", appSecret: "seeded" });
    },
  };
}
