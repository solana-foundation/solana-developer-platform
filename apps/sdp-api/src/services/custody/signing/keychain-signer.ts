import { SigningError, type SigningPort } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import {
  assertIsTransactionSigner,
  isMessageModifyingSigner,
  isMessagePartialSigner,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  isTransactionSendingSigner,
  type TransactionSigner,
} from "@solana/kit";
import { conflict, custodyPolicyRefused } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import type { WalletSignerFactory } from "./admitted-signer";
import { boundSigningTime } from "./signing-timeout";

/** A provider's signer taken from its keychain adapter, for providers not yet on the custody client. */
export function keychainSigner(
  adapter: SigningPort,
  provider: CustodyProvider
): WalletSignerFactory {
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

/**
 * Rethrows a custody signing failure, as the API's `CUSTODY_POLICY_REFUSED` when the provider's
 * policy refused the signature and unchanged otherwise.
 *
 * @param error - What the custody signing call rejected with.
 * @param provider - The provider resolved for this custody wallet.
 * @returns Never; it always throws.
 */
function rethrowPolicyRefusal(error: unknown, provider: CustodyProvider): never {
  if (error instanceof SigningError && error.code === "POLICY_REFUSED") {
    throw custodyPolicyRefused(error, provider);
  }
  throw error;
}

/**
 * Runs `admit` before every signature of a signer a provider built. It offers exactly the signing kinds
 * the real signer does, so the kit guards classify it the same, and turns the provider's policy
 * refusal into the API's 422 `CUSTODY_POLICY_REFUSED` (HOO-2333), with the provider's
 * `SigningError` as its cause.
 */
function admittedSigner(
  signer: TransactionSigner,
  admit: () => Promise<void>,
  provider: CustodyProvider
): TransactionSigner {
  const rethrow = (error: unknown): never => rethrowPolicyRefusal(error, provider);
  const admitted = {
    address: signer.address,
    ...(isTransactionPartialSigner(signer)
      ? {
          signTransactions: async (...args: Parameters<typeof signer.signTransactions>) => {
            await admit();
            return signer.signTransactions(...args).catch(rethrow);
          },
        }
      : {}),
    ...(isTransactionModifyingSigner(signer)
      ? {
          modifyAndSignTransactions: async (
            ...args: Parameters<typeof signer.modifyAndSignTransactions>
          ) => {
            await admit();
            return signer.modifyAndSignTransactions(...args).catch(rethrow);
          },
        }
      : {}),
    ...(isTransactionSendingSigner(signer)
      ? {
          signAndSendTransactions: async (
            ...args: Parameters<typeof signer.signAndSendTransactions>
          ) => {
            await admit();
            return signer.signAndSendTransactions(...args).catch(rethrow);
          },
        }
      : {}),
    ...(isMessagePartialSigner(signer)
      ? {
          signMessages: async (...args: Parameters<typeof signer.signMessages>) => {
            await admit();
            return signer.signMessages(...args).catch(rethrow);
          },
        }
      : {}),
    ...(isMessageModifyingSigner(signer)
      ? {
          modifyAndSignMessages: async (
            ...args: Parameters<typeof signer.modifyAndSignMessages>
          ) => {
            await admit();
            return signer.modifyAndSignMessages(...args).catch(rethrow);
          },
        }
      : {}),
  };
  assertIsTransactionSigner(admitted);
  return admitted;
}
