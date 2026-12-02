import type { CustodyProvider } from "@sdp/types/custody";
import type { TransactionSigner } from "@solana/kit";
import { keychainSigner } from "@/services/custody/signing/keychain-signer";
import { CUSTODY_SIGNING_TIMEOUT_MS } from "@/services/custody/signing/signing-timeout";

/**
 * `signer` as the custody signer waist hands out a keychain provider's signer: `admit` runs before
 * each signature, and the provider's policy refusal answers as `CUSTODY_POLICY_REFUSED`.
 */
export function keychainTestSigner(
  signer: TransactionSigner,
  provider: CustodyProvider,
  admit: () => Promise<void>
): Promise<TransactionSigner> {
  const adapter = { providerId: provider, getTransactionSigner: async () => signer };
  return keychainSigner(
    adapter,
    provider
  )({
    wallet: { walletId: "cwlt_keychain_test_signer", address: signer.address },
    admit,
    timeoutMs: CUSTODY_SIGNING_TIMEOUT_MS,
  });
}
