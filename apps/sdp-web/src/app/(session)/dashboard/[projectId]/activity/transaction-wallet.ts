import type { UnifiedTransaction } from "@sdp/types/unified-transactions";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";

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
