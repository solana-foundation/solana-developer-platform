import {
  releasedTransactionVersion,
  type SdpTransactionVersion,
} from "@sdp/solana/transaction-message";
import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";

/**
 * The transaction version SDP builds for a custody provider's signer: its declared maximum, held
 * at 0 while v1 is unreleased. The custody waist, the batch estimate and Earn prepare all read it,
 * so what is priced, prepared and signed agree.
 *
 * @param provider - The wallet's custody provider.
 * @returns The version to declare for that provider's signer.
 */
export function custodyProviderTransactionVersion(
  provider: CustodyProvider
): SdpTransactionVersion {
  return releasedTransactionVersion(CUSTODY_PROVIDER_CAPABILITIES[provider].maxTransactionVersion);
}
