import type { UnifiedTransaction } from "@sdp/types/unified-transactions";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { IdentityTarget } from "@/components/dashboard-identity";

/** A customer address is never a custody wallet ID. Keep the old ID fallback for legacy rows. */
export function walletLabelOf(transaction: UnifiedTransaction): string | null {
  const wallet = transaction.activityWallet;
  const address = wallet?.address || transaction.custodyWalletId;
  return (
    transaction.custodyWalletLabel?.trim() ||
    wallet?.externalId?.trim() ||
    (address ? shortenAddress(address) : null)
  );
}

/** Custody takes precedence. Only Earn supplies an embedded owner on a non-custody movement. */
export function transactionWalletTarget(transaction: UnifiedTransaction): IdentityTarget | null {
  if (transaction.custodyWalletId) return { kind: "wallet", id: transaction.custodyWalletId };
  const address = transaction.activityWallet?.address;
  if (!address) return null;
  return transaction.module === "earn"
    ? { kind: "customer", address }
    : { kind: "address", address };
}
