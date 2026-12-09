/** Shared custody adapter types, startup guard, and provider re-exports. */

import { SigningError } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import { getDeploymentMode } from "@/lib/runtime-env";
import type { Env } from "@/types/env";

/** Supported signing/custody provider types. */
export type SigningProviderType = CustodyProvider;

export function assertSigningProviderAllowed(env: Env): void {
  if ((env.SIGNING_PROVIDER ?? "local") === "local") {
    assertLocalSigningAllowed(env);
  }
}

/** Platform-held signing keys exist only in local and self-hosted deployments. */
export function localSigningAllowed(env: Pick<Env, "SDP_DEPLOYMENT_MODE">): boolean {
  const mode = getDeploymentMode(env);
  switch (mode) {
    case "local":
    case "self_hosted":
      return true;
    case "managed":
      return false;
    default: {
      const unhandled: never = mode;
      throw new Error(`Unhandled deployment mode: ${String(unhandled)}`);
    }
  }
}

export function assertLocalSigningAllowed(env: Pick<Env, "SDP_DEPLOYMENT_MODE">): void {
  if (!localSigningAllowed(env)) {
    throw new SigningError(
      "Local signing is not available in a managed deployment; configure an external custody provider",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
}
