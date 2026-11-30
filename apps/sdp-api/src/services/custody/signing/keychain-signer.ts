import type { SigningPort } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import { conflict } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { admittedSigner } from "./admitted-signer";
import { boundSigningTime } from "./signing-timeout";
import type { MakeWalletSigner } from "./wallet-signer";

/** A provider's signer taken from its keychain adapter, for providers not yet on the custody client. */
export function keychainSigner(adapter: SigningPort, provider: CustodyProvider): MakeWalletSigner {
  return async ({ wallet, admit, timeoutMs }) => {
    // Bounded, so a hung custody provider fails the request instead of holding
    // its Idempotency-Key (HOO-1918).
    const signer = boundSigningTime(
      await adapter.getTransactionSigner(wallet.walletId, wallet.address),
      timeoutMs
    );
    if (signer.address !== wallet.address) {
      getLogger().error(
        { provider, walletId: wallet.walletId, reason: "signer_address_mismatch" },
        "custody_runtime_target_unexpected"
      );
      throw conflict("Custody signer does not match the selected wallet", {
        reason: "runtime_execution_unavailable",
      });
    }
    return admittedSigner(signer, admit, provider);
  };
}
