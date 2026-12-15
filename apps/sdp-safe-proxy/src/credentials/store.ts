import type {
  CredentialSecretVersionState,
  CredentialSecretVersionTarget,
} from "@sdp/types/custody";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { CredentialVersionId } from "./ref";

export interface CredentialVersion {
  ref: string;
  version: number;
  state: CredentialSecretVersionState;
}

export type FirstVersion =
  | { kind: "absent" }
  | { kind: "unreadable"; ref: string }
  | { kind: "readable"; ref: string; payload: string };

export const CREDENTIAL_VERSION_LISTINGS = ["all", "live"] as const;
export type CredentialVersionListing = (typeof CREDENTIAL_VERSION_LISTINGS)[number];

export type CredentialVersionTarget = CredentialSecretVersionTarget;

/**
 * Customer credentials, one secret per credential id, named by the store. Payloads are opaque
 * validated JSON text. Every version is addressed exactly; nothing reads "the latest". Reads go to
 * the backing store on every call: nothing here caches a payload. Every call stops at `signal`,
 * the deadline of the request it serves.
 */
export interface CredentialStore {
  /**
   * Returns the first version's ref. Retry contract: a secret that exists with no version (a create
   * whose answer was lost) is completed; one holding a version refuses with `exists`.
   */
  create(
    credentialId: string,
    provider: SafeProxyProvider,
    payload: string,
    signal: AbortSignal
  ): Promise<string>;
  addVersion(credentialId: string, payload: string, signal: AbortSignal): Promise<string>;
  /** Oldest first: ascending by version number. */
  listVersions(
    credentialId: string,
    listing: CredentialVersionListing,
    signal: AbortSignal
  ): Promise<CredentialVersion[]>;
  /** The payload of an enabled exact version; one in any other state is `not_found`. */
  read(ref: string, signal: AbortSignal): Promise<string>;
  versionOf(ref: string): CredentialVersionId | null;
  readFirst(credentialId: string, signal: AbortSignal): Promise<FirstVersion>;
  /**
   * Follows `CREDENTIAL_SECRET_VERSION_TRANSITIONS`; a repeated change answers the current state.
   * A destroy answers `destroy_scheduled` where the store delays destruction.
   */
  changeVersionState(
    credentialId: string,
    version: number,
    to: CredentialVersionTarget,
    signal: AbortSignal
  ): Promise<CredentialVersion>;
}

export const CREDENTIAL_STORE_FAILURES = [
  "invalid_ref",
  "not_found",
  "exists",
  "version_destroyed",
  "unavailable",
] as const;
export type CredentialStoreFailure = (typeof CREDENTIAL_STORE_FAILURES)[number];

export class CredentialStoreError extends Error {
  /**
   * `storeCause` says why the store could not answer (an HTTP status and Google's status name, a
   * deadline, a file operation); null for a refusal. It never carries a response body or a payload.
   */
  constructor(
    readonly failure: CredentialStoreFailure,
    readonly storeCause: string | null
  ) {
    super(`credential store: ${failure}`);
    this.name = "CredentialStoreError";
  }
}

export function storeRefusal(
  failure: Exclude<CredentialStoreFailure, "unavailable">
): CredentialStoreError {
  return new CredentialStoreError(failure, null);
}

export function storeUnavailable(cause: string): CredentialStoreError {
  return new CredentialStoreError("unavailable", cause);
}
