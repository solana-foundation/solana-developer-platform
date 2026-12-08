import type { HTTPException } from "hono/http-exception";
import {
  conflict,
  credentialNotFound,
  credentialStoreUnavailable,
  forbidden,
  notFound,
} from "@/errors";
import type { RequestLogLine } from "@/logger";
import { CredentialStoreError, type CredentialStoreFailure } from "./store";

/** Where a store failure surfaces: on a forwarded provider call, or on Safe Proxy's own `/credentials`. */
export type CredentialStoreUse = "forward" | "credentials";

/** One deadline for every store call a request makes. */
export const CREDENTIAL_REQUEST_DEADLINE_MS = 20_000;

function answerFor(failure: CredentialStoreFailure, use: CredentialStoreUse): HTTPException {
  switch (failure) {
    case "invalid_ref":
      return forbidden("credential_ref_invalid");
    case "not_found":
      return use === "forward" ? credentialNotFound() : notFound();
    case "exists":
      return conflict("credential_exists");
    case "version_destroyed":
      return conflict("credential_version_destroyed");
    case "transition_refused":
      return conflict("credential_transition_refused");
    case "unavailable":
      return credentialStoreUnavailable();
    default: {
      const unreachable: never = failure;
      return unreachable;
    }
  }
}

export async function fromStore<T>(
  use: CredentialStoreUse,
  line: RequestLogLine,
  operation: Promise<T>
): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (!(error instanceof CredentialStoreError)) throw error;
    line.store_cause = error.storeCause;
    throw answerFor(error.failure, use);
  }
}
