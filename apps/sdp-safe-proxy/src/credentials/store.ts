import type { CredentialSecretVersionState } from "@sdp/types/custody";
import type { SafeProxyProvider } from "@/endpoints/providers";

export interface CredentialVersion {
  ref: string;
  state: CredentialSecretVersionState;
}

/**
 * Customer credentials, one secret per credential id, named by the store. Payloads are opaque
 * validated JSON text. Every version is addressed exactly; nothing reads "the latest". Reads go to
 * the backing store on every call: nothing here caches a payload.
 */
export interface CredentialStore {
  /** Refuses with `exists` when the credential's secret already exists. Returns the first version's ref. */
  create(credentialId: string, provider: SafeProxyProvider, payload: string): Promise<string>;
  addVersion(credentialId: string, payload: string): Promise<string>;
  listVersions(credentialId: string): Promise<CredentialVersion[]>;
  /** The payload of an enabled exact version; a disabled or destroyed one is `not_found`. */
  read(ref: string): Promise<string>;
  /** Follows `CREDENTIAL_SECRET_VERSION_TRANSITIONS`; a repeated change answers the current state. */
  changeVersionState(
    credentialId: string,
    version: number,
    to: CredentialSecretVersionState
  ): Promise<CredentialVersion>;
}

export const CREDENTIAL_STORE_FAILURES = [
  "invalid_ref",
  "not_found",
  "exists",
  "transition_refused",
  "unavailable",
] as const;
export type CredentialStoreFailure = (typeof CREDENTIAL_STORE_FAILURES)[number];

export class CredentialStoreError extends Error {
  constructor(readonly failure: CredentialStoreFailure) {
    super(`credential store: ${failure}`);
    this.name = "CredentialStoreError";
  }
}
