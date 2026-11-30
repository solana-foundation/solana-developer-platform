import type { Sender } from "@sdp/custody/provider";
import { createLocalSender } from "@sdp/custody/providers/local/sender";
import { createPrivySender } from "@sdp/custody/providers/privy/sender";

/** What reaching one provider takes: the provider and the credential its requests carry. */
export type CustodySenderCredential =
  | { provider: "local"; privateKeyBase58: string }
  | { provider: "privy"; appId: string; appSecret: string };

/**
 * The one place that chooses how a custody provider request leaves the API. Every provider is
 * reached from this process today, with the credential the API resolved.
 */
export async function createCustodySender(credential: CustodySenderCredential): Promise<Sender> {
  switch (credential.provider) {
    case "local":
      return createLocalSender(credential.privateKeyBase58);
    case "privy":
      return createPrivySender(credential);
    default: {
      const unhandled: never = credential;
      throw new Error(`Unhandled custody sender: ${JSON.stringify(unhandled)}`);
    }
  }
}
