import type { CustodyProvider } from "@sdp/types/custody";
import type { CustodyProviderDefinition } from "#/provider";
import { fireblocksProvider } from "#/providers/fireblocks/definition";
import { localProvider } from "#/providers/local/definition";
import { privyProvider } from "#/providers/privy/definition";

/**
 * Every custody provider SDP's own client serves, under its own id. A provider not listed here
 * still signs through its keychain adapter.
 */
export const CUSTODY_PROVIDER_DEFINITIONS = {
  fireblocks: fireblocksProvider,
  local: localProvider,
  privy: privyProvider,
} as const satisfies { [Id in CustodyProvider]?: CustodyProviderDefinition & { id: Id } };

/** A provider SDP's own client serves. */
export type DefinedCustodyProvider = keyof typeof CUSTODY_PROVIDER_DEFINITIONS;

/** A provider reached through its keychain adapter, not SDP's own client. */
export type KeychainCustodyProvider = Exclude<CustodyProvider, DefinedCustodyProvider>;

export function hasCustodyDefinition(
  provider: CustodyProvider
): provider is DefinedCustodyProvider {
  return Object.hasOwn(CUSTODY_PROVIDER_DEFINITIONS, provider);
}
