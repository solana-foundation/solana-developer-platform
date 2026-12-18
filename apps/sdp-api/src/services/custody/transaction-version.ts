import {
  releasedTransactionVersion,
  type SdpTransactionVersion,
} from "@sdp/solana/transaction-message";
import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";

/**
 * The transaction version SDP builds for a custody provider's signer: its declared maximum, held
 * at 0 while v1 is unreleased. The custody waist and the batch estimate read it, so what is priced,
 * prepared and signed agree. Earn reads {@link custodyProviderMaxTransactionVersion} instead.
 *
 * @param provider - The wallet's custody provider.
 * @returns The version to declare for that provider's signer.
 */
export function custodyProviderTransactionVersion(
  provider: CustodyProvider
): SdpTransactionVersion {
  return releasedTransactionVersion(CUSTODY_PROVIDER_CAPABILITIES[provider].maxTransactionVersion);
}

/**
 * The highest transaction version a custody provider's signer takes, whether or not v1 is
 * released. Earn reads it only to fall back to v1 when a strategy transaction can't fit v0
 * (`vaultTransactionVersion`); everything that fits v0 still builds v0.
 *
 * @param provider - The wallet's custody provider.
 * @returns The provider's declared maximum.
 */
export function custodyProviderMaxTransactionVersion(
  provider: CustodyProvider
): SdpTransactionVersion {
  return CUSTODY_PROVIDER_CAPABILITIES[provider].maxTransactionVersion;
}
