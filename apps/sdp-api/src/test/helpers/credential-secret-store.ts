import { type MockInstance, vi } from "vitest";
import type {
  CredentialSecretStore,
  WriteCredentialSecretParams,
} from "@/services/credential-secret-store";
import * as credentialSecretStore from "@/services/credential-secret-store";
import { required } from "@/test/helpers/required";
import type { Env } from "@/types/env";

/**
 * Secret Manager for the API's credential writes, held in memory: each write is a new version of
 * its credential's secret, named under `env`'s Secret Manager project. The API never reads one
 * back; Safe Proxy does.
 */
export function stubCredentialSecretStore(env: Env) {
  const writes: WriteCredentialSecretParams[] = [];
  const secretRefOf = (params: WriteCredentialSecretParams) =>
    params.existingSecretRef ??
    credentialSecretStore.prepareGcpCredentialSecret(env, params.providerCredentialId).secretRef;
  const store: CredentialSecretStore = {
    storageBackend: "gcp_secret_manager",
    async write(params) {
      writes.push(params);
      const secretRef = required(secretRefOf(params));
      const version = writes.filter((written) => secretRefOf(written) === secretRef).length;
      return {
        storageBackend: "gcp_secret_manager",
        secretRef,
        secretVersionRef: `${secretRef}/versions/${version}`,
      };
    },
    async read() {
      throw new Error("The API never reads a stored credential");
    },
    async destroyVersion() {},
    predictFirstVersionRef: ({ providerCredentialId }) =>
      `${credentialSecretStore.prepareGcpCredentialSecret(env, providerCredentialId).secretRef}/versions/1`,
  };
  const factory: MockInstance<typeof credentialSecretStore.createCredentialSecretStore> = vi
    .spyOn(credentialSecretStore, "createCredentialSecretStore")
    .mockReturnValue(store);
  return { writes, factory };
}
