import type { Sender } from "@sdp/custody/provider";
import { createLocalSender } from "@sdp/custody/providers/local/sender";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { Env } from "@/types/env";
import {
  type CustodyCredential,
  createSafeProxySender,
  type FireblocksGeneratedKeyCredential,
} from "./safe-proxy-sender";

/**
 * What reaching one provider takes. Privy and Fireblocks requests name the credential Safe Proxy
 * authenticates them with; `local` signs in this process with the deployment's key.
 */
export type CustodyAccess =
  | { provider: SafeProxyProvider; credential: CustodyCredential; organizationId?: string }
  | { provider: "local"; privateKeyBase58: string };

export type FireblocksGeneratedKeyAccess = {
  provider: "fireblocks";
  credential: FireblocksGeneratedKeyCredential;
};

/**
 * The one place that chooses how a custody provider request leaves the API. Every Privy and
 * Fireblocks request goes through Safe Proxy, on the cluster it is for; there is no other path to
 * them.
 */
export async function createCustodySender(
  env: Env,
  access: CustodyAccess | FireblocksGeneratedKeyAccess
): Promise<Sender> {
  switch (access.provider) {
    case "fireblocks":
    case "privy":
      return createSafeProxySender(env, access);
    case "local":
      return createLocalSender(access.privateKeyBase58);
    default: {
      const unhandled: never = access;
      throw new Error(`Unhandled custody sender: ${String(unhandled)}`);
    }
  }
}
