import type { CustodyProvider } from "@sdp/types/custody";
import type { CustodyProviderDefinition } from "#/provider";
import { anchorageProvider } from "#/providers/anchorage/definition";
import { fireblocksProvider } from "#/providers/fireblocks/definition";
import { localProvider } from "#/providers/local/definition";
import { privyProvider } from "#/providers/privy/definition";

/**
 * Every custody provider SDP's own client serves, under its own id. A provider not listed here
 * still signs through its keychain adapter.
 */
export const CUSTODY_PROVIDER_DEFINITIONS = {
  anchorage: anchorageProvider,
  fireblocks: fireblocksProvider,
  local: localProvider,
  privy: privyProvider,
} as const satisfies { [Id in CustodyProvider]?: CustodyProviderDefinition & { id: Id } };
