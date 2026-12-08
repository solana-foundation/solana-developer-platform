import { canProviderCreateWallet } from "@sdp/custody/capabilities";
import { SigningError } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";

export function assertCustodyProviderCanCreateWallet(provider: CustodyProvider): void {
  if (!canProviderCreateWallet(provider)) {
    throw new SigningError(
      `Wallet provisioning not supported for provider: ${provider}`,
      "INVALID_REQUEST"
    );
  }
}
