import type { HTTPException } from "hono/http-exception";
import {
  conflict,
  credentialNotFound,
  credentialStoreUnavailable,
  forbidden,
  notFound,
} from "@/errors";
import { CredentialStoreError, type CredentialStoreFailure } from "./store";

/** Where a store failure surfaces: on a forwarded provider call, or on Safe Proxy's own `/credentials`. */
export type CredentialStoreUse = "forward" | "credentials";

function answerFor(failure: CredentialStoreFailure, use: CredentialStoreUse): HTTPException {
  switch (failure) {
    case "invalid_ref":
      return forbidden("credential_ref_invalid");
    case "not_found":
      return use === "forward" ? credentialNotFound() : notFound();
    case "exists":
      return conflict("credential_exists");
    case "transition_refused":
      return conflict("credential_version_destroyed");
    case "unavailable":
      return credentialStoreUnavailable();
    default: {
      const unreachable: never = failure;
      return unreachable;
    }
  }
}

export async function fromStore<T>(use: CredentialStoreUse, operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof CredentialStoreError) throw answerFor(error.failure, use);
    throw error;
  }
}
